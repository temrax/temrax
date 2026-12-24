import { isBuiltin } from 'node:module';
import { posix } from 'node:path';

export interface DirectImportOptions {
  readonly foldCase?: boolean;
  /** Tracked repository paths on the inspected side, used to detect unresolved local imports. */
  readonly tree?: ReadonlySet<string>;
}

export interface DirectImportResolution {
  readonly paths: Set<string>;
  readonly complete: boolean;
}

function foldedPath(path: string): string {
  return path
    .split('/')
    .map((segment) => segment.replace(/[. ]+$/u, '').toLowerCase())
    .join('/');
}

const scriptExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/iu;
const pythonExtension = /\.py$/iu;
const dynamicScriptImport = /\b(?:import|require)\s*\(\s*(?!['"`][^'"`\r\n${}]+['"`]\s*[,)])/u;
const indirectScriptLoad =
  /\b(?:createRequire|require\s*\.\s*(?:resolve|context)|import\s*\.\s*meta\s*\.\s*(?:glob|url|resolve)|(?:vi|jest)\s*\.\s*(?:mock|doMock|importActual|importMock|requireActual|requireMock)|mock\s*\.\s*module)\b/u;
const dynamicPythonImport = /\b(?:import_module|__import__|runpy|importorskip)\b/u;
const unclosedPythonImport = /\bimport\s*\([^)]*$/u;

interface PythonImportItem {
  readonly relative: boolean;
  readonly firstName: string;
  readonly modulePrefixes: readonly string[];
  readonly memberPrefixes: readonly string[];
}

// Parse literal Python imports against common source roots and package-relative
// paths. Never load the module or follow its own imports.
function parsePythonImports(
  path: string,
  text: string,
): { readonly items: PythonImportItem[]; readonly unhandled: boolean } {
  const directory = posix.dirname(path);
  const collapsed = text
    .replace(/\\\r?\n/gu, ' ')
    .replace(
      /\bimport\s*\(([^)]*)\)/gu,
      (_, body: string) => 'import ' + body.replace(/#[^\r\n]*/gu, '').replace(/\r?\n/gu, ' '),
    );
  const items: PythonImportItem[] = [];
  let unhandled = false;
  for (const line of collapsed.split(/[;\r\n]/u)) {
    if (/^\s*#/u.test(line)) continue;
    const statement = /^\s*(?:from\s+([.\w]+)\s+)?import\s+(.+)/u.exec(line);
    if (!statement) {
      if (/\bimport\b/u.test(line)) unhandled = true;
      continue;
    }
    const parent = statement[1] ?? '';
    const dots = /^\.*/u.exec(parent)![0].length;
    const module = parent.slice(dots).replaceAll('.', '/');
    const roots = dots ? [posix.join(directory, '../'.repeat(dots - 1))] : ['.', 'src', directory];
    const modulePrefixes = module ? roots.map((root) => posix.join(root, module)) : [];
    const body = statement[2]!.replace(/#[^\r\n]*/gu, '');
    let anyName = false;
    for (const rawPart of body.split(',')) {
      const trimmed = rawPart.trim();
      if (!trimmed) continue;
      if (trimmed === '*') {
        unhandled = true;
        continue;
      }
      const name = /^\(?\s*([\w.]+)/u.exec(trimmed)?.[1];
      if (!name) {
        unhandled = true;
        continue;
      }
      anyName = true;
      const firstName = (module || name).split(/[./]/u)[0]!;
      const memberPrefixes = roots.map((root) =>
        posix.join(root, module, name.replaceAll('.', '/')),
      );
      items.push({
        relative: dots > 0,
        firstName,
        modulePrefixes,
        memberPrefixes,
      });
    }
    if (!anyName && !module) unhandled = true;
  }
  return { items, unhandled };
}

/**
 * Resolve direct imports of `path` against `entries` and report whether every import syntax in
 * `path` was understood (`complete`). When `foldCase` is true, path matching folds ASCII case
 * and trailing Windows dots/spaces so case-insensitive hosts cannot hide a changed import target.
 * When `tree` is provided, local imports whose targets exist nowhere in `tree` or `entries` mark
 * the file incomplete so callers fall back safely.
 */
export function resolveDirectImports(
  path: string,
  text: string,
  entries: Pick<ReadonlySet<string>, 'has' | 'keys'>,
  files: ReadonlyMap<string, string>,
  options: DirectImportOptions = {},
): DirectImportResolution {
  const paths = new Set<string>();
  const fold = options.foldCase === true;
  const tree = options.tree;
  let foldedEntries: Map<string, string[]> | undefined;
  let foldedFiles: Map<string, string> | undefined;
  let foldedTree: Set<string> | undefined;
  if (fold) {
    foldedEntries = new Map();
    for (const entry of entries.keys()) {
      const key = foldedPath(entry);
      const list = foldedEntries.get(key);
      if (list) list.push(entry);
      else foldedEntries.set(key, [entry]);
    }
    foldedFiles = new Map();
    for (const [name, content] of files.entries()) foldedFiles.set(foldedPath(name), content);
    if (tree) {
      foldedTree = new Set();
      for (const entry of tree.keys()) foldedTree.add(foldedPath(entry));
    }
  }
  function addIfPresent(candidate: string) {
    if (entries.has(candidate)) paths.add(candidate);
    if (foldedEntries) {
      const matched = foldedEntries.get(foldedPath(candidate));
      if (matched) for (const entry of matched) paths.add(entry);
    }
  }
  function isKnown(candidate: string): boolean {
    if (entries.has(candidate) || tree?.has(candidate)) return true;
    if (!fold) return false;
    const key = foldedPath(candidate);
    return Boolean(foldedEntries?.has(key) || foldedTree?.has(key));
  }
  function addDirectoryLinks(target: string) {
    for (let dir = posix.dirname(target); dir !== '.' && dir !== '/'; dir = posix.dirname(dir))
      addIfPresent(dir + '/');
  }
  function include(target: string): boolean {
    const name = posix.normalize(target);
    const matches = [
      name,
      ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'].flatMap((ext) => [
        name + ext,
        name + '/index' + ext,
      ]),
    ];
    const lower = fold ? name.toLowerCase() : name;
    if (lower.endsWith('.js')) matches.push(name.slice(0, -3) + '.ts', name.slice(0, -3) + '.tsx');
    if (lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
      const prefix = lower.endsWith('.mjs') ? '.mts' : '.cts';
      matches.push(name.slice(0, -4) + prefix);
    }
    let found = false;
    for (const file of matches) {
      addIfPresent(file);
      if (isKnown(file)) found = true;
    }
    addDirectoryLinks(name);
    // A folder with its own package.json may redirect imports via main/exports.
    if (isKnown(name + '/package.json')) return false;
    return found;
  }
  if (pythonExtension.test(path)) {
    const { items, unhandled } = parsePythonImports(path, text);
    let complete =
      !unhandled && !dynamicPythonImport.test(text) && !unclosedPythonImport.test(text);
    const treeNames = new Set<string>();
    const nonPyStems = new Set<string>();
    const sources = tree ? [entries.keys(), tree.keys()] : [entries.keys()];
    for (const iter of sources) {
      for (const entry of iter) {
        const normalized = fold ? foldedPath(entry) : entry;
        const parts = normalized.split('/');
        for (let i = 0; i < parts.length - 1; i++) treeNames.add(parts[i]!);
        const base = parts.at(-1)!;
        treeNames.add(base);
        const dot = base.indexOf('.');
        if (dot > 0) {
          const stem = base.slice(0, dot);
          treeNames.add(stem);
          if (!base.endsWith('.py')) {
            const dir = parts.slice(0, -1).join('/');
            nonPyStems.add(dir ? `${dir}/${stem}` : stem);
          }
        }
      }
    }
    function includePython(prefix: string): boolean {
      const normalized = posix.normalize(prefix);
      let found = false;
      for (const candidate of [normalized + '.py', normalized + '/__init__.py']) {
        addIfPresent(candidate);
        if (isKnown(candidate)) found = true;
        addDirectoryLinks(candidate);
      }
      return found;
    }
    for (const item of items) {
      let foundModule = false;
      for (const prefix of item.modulePrefixes) {
        if (includePython(prefix)) foundModule = true;
      }
      let foundMember = false;
      for (const prefix of item.memberPrefixes) {
        if (includePython(prefix)) foundMember = true;
        else {
          const normalized = posix.normalize(prefix);
          if (nonPyStems.has(fold ? foldedPath(normalized) : normalized)) complete = false;
        }
      }
      if (!foundModule && !foundMember) {
        const key = fold ? foldedPath(item.firstName) : item.firstName;
        if (item.relative || treeNames.has(key)) complete = false;
      }
    }
    return { paths, complete };
  }
  // Check both the original and comment-separated forms. A comment-like string
  // elsewhere in the file (such as `https://` before `import(name)`) must not hide
  // either a literal or a dynamic import.
  const clean = text.replace(/\/\*[\s\S]*?\*\//gu, ' ');
  const source = clean === text ? text : text + '\n' + clean;
  let complete =
    scriptExtension.test(path) &&
    !/^\s*\/\/\/\s*<reference\b/mu.test(text) &&
    !dynamicScriptImport.test(source) &&
    !indirectScriptLoad.test(source);
  for (const [, specifier] of source.matchAll(
    /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"`]([^'"`\r\n${}]+)['"`]/gu,
  )) {
    if (!specifier) continue;
    if (/^\.\.?\//u.test(specifier)) {
      if (!include(posix.join(posix.dirname(path), specifier))) complete = false;
      continue;
    }
    if (isBuiltin(specifier)) continue;
    const workspace = /^@temrax\/([a-z0-9-]+)(\/.*)?$/u.exec(specifier);
    if (!workspace) {
      complete = false;
      continue;
    }
    const root = 'packages/' + workspace[1] + '/';
    const manifest = root + 'package.json';
    include(manifest);
    const json = files.get(manifest) ?? foldedFiles?.get(foldedPath(manifest));
    let entry;
    if (json === undefined) {
      complete = false;
    } else {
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
    if (typeof entry === 'string' && entry.startsWith('./')) {
      if (!include(posix.join(root, entry))) complete = false;
    } else {
      const srcPrefix = fold ? foldedPath(root + 'src/') : root + 'src/';
      for (const name of entries.keys())
        if ((fold ? foldedPath(name) : name).startsWith(srcPrefix)) paths.add(name);
    }
  }
  return { paths, complete };
}

// A workspace import without a file entry point selects the imported package's source.
// Resolve explicit relative paths at file granularity, without following transitive imports.
export function directImports(
  path: string,
  text: string,
  entries: Pick<ReadonlySet<string>, 'has' | 'keys'>,
  files: ReadonlyMap<string, string>,
) {
  return resolveDirectImports(path, text, entries, files).paths;
}
