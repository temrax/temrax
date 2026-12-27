// Keep Git identity separate from the released view. In particular, neither a withheld blob's
// object ID nor a new field enters the manifest, checkout or prompt.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { MODES } from './git-objects.ts';
import {
  buildPathIndex,
  directImportTargets,
  parseGoModules,
  retainedImport,
  type GoModuleRoot,
  type PathIndex,
} from './imports.ts';
import type { ReviewView, Side } from './view.ts';

export interface RetainedEntry {
  readonly state: string;
  readonly text: string | null;
  readonly id: string;
  readonly mode: string;
}

type Index = ReadonlyMap<string, string>;
interface RetainedSide {
  readonly entries: Index;
  readonly manifests: ReadonlyMap<string, string>;
  readonly goModules: readonly GoModuleRoot[];
  pathIndex?: PathIndex;
}
const retained = new WeakMap<
  ReviewView,
  Record<Side, RetainedSide> & { links: ReadonlySet<string> }
>();

const MULTI_LANG_EXT = /\.(?:go|java|kt|kts|rs)$/u;

function retainedSide(entries: Index, manifests: Index): RetainedSide {
  return { entries, manifests, goModules: parseGoModules(manifests) };
}

// The existing digest binds the path, mode and object, even for withheld entries.
export function isLinkEntry(view: ReviewView, digest: string | null): boolean {
  const found = retained.get(view);
  if (!found) throw new Error('Unknown review view');
  return digest !== null && found.links.has(digest);
}

export function retainEntries(
  view: ReviewView,
  sides: Record<Side, ReadonlyMap<string, RetainedEntry>>,
) {
  const links = new Set<string>();
  const index = (entries: ReadonlyMap<string, RetainedEntry>): RetainedSide => {
    const result = new Map<string, string>();
    const manifests = new Map<string, string>();
    for (const [path, entry] of entries) {
      const digest = createHash('sha256')
        .update(JSON.stringify([path, entry.mode, entry.id]))
        .digest('hex');
      result.set(path, digest);
      if (entry.mode === MODES.link) links.add(digest);
      if (entry.state === 'released' && entry.text !== null) {
        if (
          /^packages\/[^/]+\/package\.json$/u.test(path) ||
          path === 'go.mod' ||
          path.endsWith('/go.mod')
        )
          manifests.set(path, entry.text);
      }
    }
    return retainedSide(result, manifests);
  };
  retained.set(view, { base: index(sides.base), candidate: index(sides.candidate), links });
}

// Resolve literal Python imports against common source roots and package-relative
// paths. Never load the module or follow its own imports.
function* pythonModules(path: string, text: string) {
  const directory = posix.dirname(path);
  for (const line of text.replace(/\\\r?\n/gu, ' ').split(/[;\r\n]/u)) {
    const statement = /^\s*(?:from\s+([.\w]+)\s+)?import\s+(.+)/u.exec(line);
    if (!statement) continue;
    const parent = statement[1] ?? '';
    const dots = /^\.*/u.exec(parent)![0].length;
    const module = parent.slice(dots).replaceAll('.', '/');
    const roots = dots ? [posix.join(directory, '../'.repeat(dots - 1))] : ['.', 'src', directory];
    for (const root of roots) {
      const prefix = posix.join(root, module);
      if (module) yield prefix;
      for (const part of statement[2]!.split(',')) {
        const name = /^\s*\(?\s*([\w.]+)/u.exec(part)?.[1];
        if (name) yield posix.join(prefix, name.replaceAll('.', '/'));
      }
    }
  }
}

// A workspace import without a file entry point selects the imported package's source.
// Resolve explicit relative paths at file granularity, without following transitive imports.
function targets(path: string, text: string, side: RetainedSide) {
  const { entries, manifests: files } = side;
  const paths = new Set<string>();
  function include(target: string) {
    const name = posix.normalize(target);
    const matches = [
      name,
      ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'].flatMap((ext) => [
        name + ext,
        name + '/index' + ext,
      ]),
    ];
    if (name.endsWith('.js')) matches.push(name.slice(0, -3) + '.ts', name.slice(0, -3) + '.tsx');
    if (name.endsWith('.mjs') || name.endsWith('.cjs')) matches.push(name.slice(0, -2) + 'ts');
    for (const file of matches) {
      const hit = retainedImport(file, entries);
      if (hit) paths.add(hit);
    }
  }
  if (path.endsWith('.py')) {
    for (const name of pythonModules(path, text)) {
      include(name + '.py');
      include(name + '/__init__.py');
    }
    return paths;
  }
  const csharp = path.endsWith('.cs') || path.endsWith('.csproj');
  if (MULTI_LANG_EXT.test(path) || csharp) {
    const pathIndex = (side.pathIndex ??= buildPathIndex(entries.keys()));
    for (const dependency of directImportTargets(path, text, pathIndex, {
      manifests: files,
      goModules: side.goModules,
    })) {
      // Visible C# project references and namespace suffixes guide filling only.
      if (!csharp || dependency.endsWith('/')) paths.add(dependency);
    }
    return paths;
  }
  // Check both the original and comment-separated forms. A comment-like string
  // elsewhere in the file must not hide a literal import.
  const clean = text.replace(/\/\*[\s\S]*?\*\//gu, ' ');
  const source = clean === text ? text : text + '\n' + clean;
  for (const [, specifier] of source.matchAll(
    /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"`]([^'"`\r\n]+)['"`]/gu,
  )) {
    if (!specifier) continue;
    if (/^\.\.?\//u.test(specifier)) {
      include(posix.join(posix.dirname(path), specifier));
      continue;
    }
    const workspace = /^@temrax\/([a-z0-9-]+)(\/.*)?$/u.exec(specifier);
    if (!workspace) continue;
    const root = 'packages/' + workspace[1] + '/';
    const manifest = root + 'package.json';
    include(manifest);
    const json = files.get(manifest);
    let entry;
    if (json) {
      try {
        const pkg = JSON.parse(json);
        entry =
          typeof pkg.exports === 'string' && !workspace[2]
            ? pkg.exports
            : pkg.exports?.['.' + (workspace[2] ?? '')];
      } catch {
        /* Without a usable export map bind the package source conservatively. */
      }
    }
    if (typeof entry === 'string' && entry.startsWith('./')) include(posix.join(root, entry));
    else for (const name of entries.keys()) if (name.startsWith(root + 'src/')) paths.add(name);
  }
  return paths;
}

/** Overlay only the authored change on the incoming protected tree. */
export function overlay<T>(
  base: ReadonlyMap<string, T>,
  candidate: ReadonlyMap<string, T>,
  changes: ReadonlySet<string>,
) {
  const merged = new Map(base);
  for (const path of changes) {
    const value = candidate.get(path);
    if (value === undefined) merged.delete(path);
    else merged.set(path, value);
  }
  return merged;
}

/** Fingerprint the judged files and their direct context on both sides of the change.
 * A disjoint base refresh shows the branch before integration. Its untouched files
 * come from the base at merge time, including imports changed only by that refresh. */
export function viewUnits(
  view: ReviewView,
  judged: readonly string[],
  authored: readonly string[],
) {
  const found = retained.get(view);
  if (!found) throw new Error('Unknown review view');
  const changes = new Set(authored);
  // Resolve imports in the same tree whose entries we fingerprint. On a
  // disjoint refresh the branch still has the previous workspace manifests.
  const { base, candidate } = found;
  const proposed = view.changes.every(({ path }) => changes.has(path))
    ? candidate
    : retainedSide(
        overlay(base.entries, candidate.entries, changes),
        overlay(base.manifests, candidate.manifests, changes),
      );
  const sides = { base, candidate: proposed };
  const selected = new Set(judged);
  const imports = new Set<string>();
  for (const side of ['base', 'candidate'] as const) {
    const files = new Map(view.files[side].map((file) => [file.path, file.text]));
    for (const path of selected) {
      const text = files.get(path);
      if (text === undefined) continue;
      for (const dependency of targets(path, text, sides[side]))
        if (!selected.has(dependency)) imports.add(dependency);
    }
  }
  function units(paths: Set<string>) {
    return [...paths]
      .sort()
      .map((path) => ({
        path,
        base: base.entries.get(path) ?? null,
        candidate: proposed.entries.get(path) ?? null,
      }))
      .filter((unit) => unit.base !== null || unit.candidate !== null);
  }
  return { judged: units(selected), imports: units(imports) };
}
