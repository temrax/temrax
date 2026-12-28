import { posix } from 'node:path';

// Comments and strings can widen the view. Scanning all text keeps regex literals from hiding imports.
export function* importedPackages(path: string, text: string): Iterable<string> {
  for (const [, name] of text.matchAll(/@temrax\/([a-z0-9-]+)/gu)) yield name!;

  const directory = posix.dirname(path);
  for (const match of text.matchAll(/(['"`])\.\.?\//gu)) {
    const start = match.index + 1;
    const end = text.indexOf(match[1]!, start);
    if (end === -1) continue;
    const [root, name] = posix.join(directory, text.slice(start, end)).split('/');
    if (root === 'packages' && name) yield name;
  }
}

export interface GoModuleRoot {
  readonly prefix: string;
  readonly dir: string;
}

export interface PathIndex {
  readonly paths: ReadonlySet<string>;
  readonly byDir: ReadonlyMap<string, readonly string[]>;
  readonly byJvmFileSuffix: ReadonlyMap<string, readonly string[]>;
  readonly byPackageSuffix: ReadonlyMap<string, readonly string[]>;
}

const JVM_SOURCE_ROOT = /(?:^|\/)src\/(?:main|test)\/(?:java|kotlin)\//u;
const SOURCE_ROOT_MARKER = /(?:^|\/)(?:java|kotlin|src)\//u;
const TS_JS_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
const TS_JS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'];

function dirOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

// A withheld tree has one retained entry in place of its descendants.
// Try the candidate itself, then its nearest retained directory, including
// the directory of an implicit index file. Never return a guessed path.
export function retainedImport(
  candidate: string,
  entries: { has(path: string): boolean },
): string | undefined {
  if (entries.has(candidate)) return candidate;
  for (let dir = dirOf(candidate); dir; dir = dirOf(dir)) {
    if (entries.has(dir + '/')) return dir + '/';
  }
  return undefined;
}

function addToMap(map: Map<string, string[]>, key: string, value: string): void {
  let list = map.get(key);
  if (list === undefined) map.set(key, (list = []));
  list.push(value);
}

function canonicalSourceSuffix(path: string): string {
  const match = JVM_SOURCE_ROOT.exec(path) ?? SOURCE_ROOT_MARKER.exec(path);
  return match ? path.slice(match.index + match[0].length) : path;
}

/**
 * Builds O(1) lookup tables over a repository's releasable paths so lightweight lexical import
 * resolution stays fast even on 50k+ file monorepos.
 */
export function buildPathIndex(allPaths: Iterable<string>): PathIndex {
  const paths = new Set<string>();
  const byDir = new Map<string, string[]>();
  const byJvmFileSuffix = new Map<string, string[]>();
  const byPackageSuffix = new Map<string, string[]>();
  const seenPackageDir = new Set<string>();

  for (const path of allPaths) {
    paths.add(path);
    if (path.endsWith('/')) {
      // Keep the complete package name. A namespace suffix on its own
      // is only a hint for filling, never an approval dependency.
      const suffix = canonicalSourceSuffix(path);
      if (suffix) {
        addToMap(byPackageSuffix, 'tree:jvm:' + suffix, path);
        addToMap(byPackageSuffix, 'tree:cs:' + suffix.toLowerCase(), path);
      }
    }
    const dir = dirOf(path);
    addToMap(byDir, dir, path);
    if (path.endsWith('.java') || path.endsWith('.kt') || path.endsWith('.kts')) {
      const suffix = canonicalSourceSuffix(path);
      addToMap(byJvmFileSuffix, suffix, path);
      if (suffix !== path) addToMap(byJvmFileSuffix, path, path);
      const pkgDir = dirOf(suffix);
      if (pkgDir && !seenPackageDir.has(`${pkgDir}\0${dir}`)) {
        seenPackageDir.add(`${pkgDir}\0${dir}`);
        addToMap(byPackageSuffix, pkgDir, dir);
      }
    } else if (path.endsWith('.cs')) {
      const parts = dir ? dir.split('/') : [];
      for (let start = 0; start < parts.length; start += 1) {
        const suffix = parts.slice(start).join('/').toLowerCase();
        const key = `cs:${suffix}`;
        if (!seenPackageDir.has(`${key}\0${dir}`)) {
          seenPackageDir.add(`${key}\0${dir}`);
          addToMap(byPackageSuffix, key, dir);
        }
      }
    }
  }
  return { paths, byDir, byJvmFileSuffix, byPackageSuffix };
}

/** Extracts `module <path>` declarations from loaded `go.mod` files, longest prefix first. */
export function parseGoModules(manifests: ReadonlyMap<string, string>): readonly GoModuleRoot[] {
  const modules: GoModuleRoot[] = [];
  for (const [path, text] of manifests) {
    if (path !== 'go.mod' && !path.endsWith('/go.mod')) continue;
    const match = /^\s*module\s+(\S+)/mu.exec(text);
    if (!match) continue;
    const prefix = match[1]!.replace(/^["`]|["`]$/gu, '').replace(/\/+$/u, '');
    if (prefix) modules.push({ prefix, dir: dirOf(path) });
  }
  return modules.sort((a, b) => b.prefix.length - a.prefix.length || (a.dir < b.dir ? -1 : 1));
}

function* pythonModules(path: string, text: string): Iterable<string> {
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

function* goImportPaths(text: string): Iterable<string> {
  let inBlock = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/\/\/.*$/u, '').trim();
    if (!line) continue;
    if (!inBlock) {
      const single = /^import\s+(?:[A-Za-z_.]\w*\s+)?["`]([^"`]+)["`]/u.exec(line);
      if (single) {
        yield single[1]!;
        continue;
      }
      if (/^import\s*\(/u.test(line)) {
        const inline = /^import\s*\(\s*(?:[A-Za-z_.]\w*\s+)?["`]([^"`]+)["`]\s*\)/u.exec(line);
        if (inline) yield inline[1]!;
        else inBlock = true;
      }
      continue;
    }
    if (line.startsWith(')')) {
      inBlock = false;
      continue;
    }
    const entry = /^(?:[A-Za-z_.]\w*\s+)?["`]([^"`]+)["`]/u.exec(line);
    if (entry) yield entry[1]!;
  }
}

function* rustModuleStems(text: string, srcRoot: string, owner: string): Iterable<string> {
  const groups: string[] = [];
  let stem = srcRoot;
  for (const line of text.split(/\r?\n/u)) {
    const item = line.replace(/^\s*(?:#\s*\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?/u, '');
    const declaration = /^mod\s+([A-Za-z_]\w*)\s*;/u.exec(item);
    if (declaration) {
      yield posix.join(owner, declaration[1]!);
      continue;
    }
    const use = /^use\s+crate\s*::/u.exec(item);
    if (use) {
      groups.length = 0;
      stem = srcRoot;
    } else if (!groups.length) continue;

    // A comma starts a sibling at the nearest enclosing use group, even across lines.
    const branch = item.slice(use?.[0].length ?? 0).replace(/\/\/.*$/u, '');
    for (const part of branch.split(/([{},;])/u)) {
      if (part === ';') break;
      if (part === '{') groups.push(stem);
      else if (part === '}') groups.pop();
      else if (part === ',') stem = groups.at(-1) ?? srcRoot;
      else {
        const path = /^\s*([A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)/u.exec(part);
        if (!path) continue;
        for (const name of path[1]!.split(/\s*::\s*/u)) {
          if (name === 'self') continue;
          stem = posix.join(stem, name);
          yield stem;
        }
      }
    }
  }
}

function findRustSrcRoot(path: string, index: PathIndex): string {
  for (let dir = dirOf(path); ; dir = dirOf(dir)) {
    const candidate = dir ? `${dir}/Cargo.toml` : 'Cargo.toml';
    if (index.paths.has(candidate)) return dir ? `${dir}/src` : 'src';
    if (!dir) break;
  }
  const srcPos = path.indexOf('/src/');
  if (srcPos !== -1) return path.slice(0, srcPos + 4);
  return path.startsWith('src/') ? 'src' : dirOf(path);
}

export interface DirectImportContext {
  readonly manifests?: ReadonlyMap<string, string>;
  readonly goModules?: readonly GoModuleRoot[];
}

/**
 * Lightweight, line-level direct import resolver (no parser). Covers TS/JS, Python, Go, Java,
 * Kotlin, C#, and Rust `mod`/`use crate::` where a line directly names a file or package in the
 * repository. Returns only paths present in `index.paths`.
 */
export function directImportTargets(
  path: string,
  text: string,
  index: PathIndex,
  context: DirectImportContext = {},
): ReadonlySet<string> {
  const results = new Set<string>();
  const addExact = (candidate: string) => {
    const normalized = posix.normalize(candidate).replace(/^\.\//u, '');
    const hit = retainedImport(normalized, index.paths);
    if (hit && hit !== path) results.add(hit);
  };
  const addPackageTree = (candidate: string) => {
    const hit = retainedImport(candidate, index.byPackageSuffix);
    if (hit) for (const tree of index.byPackageSuffix.get(hit) ?? []) results.add(tree);
  };
  const addRelativeTs = (target: string) => {
    const name = posix.normalize(target).replace(/^\.\//u, '');
    const candidates = [
      name,
      ...TS_JS_EXTENSIONS.flatMap((ext) => [name + ext, `${name}/index${ext}`]),
    ];
    if (name.endsWith('.js'))
      candidates.push(`${name.slice(0, -3)}.ts`, `${name.slice(0, -3)}.tsx`);
    if (name.endsWith('.mjs') || name.endsWith('.cjs')) candidates.push(`${name.slice(0, -2)}ts`);
    for (const candidate of candidates) addExact(candidate);
  };

  if (TS_JS_EXT.test(path)) {
    const clean = text.replace(/\/\*[\s\S]*?\*\//gu, ' ');
    const source = clean === text ? text : `${text}\n${clean}`;
    const manifests = context.manifests ?? new Map<string, string>();
    for (const [, specifier] of source.matchAll(
      /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"`]([^'"`\r\n]+)['"`]/gu,
    )) {
      if (!specifier) continue;
      if (/^\.\.?\//u.test(specifier)) {
        addRelativeTs(posix.join(posix.dirname(path), specifier));
        continue;
      }
      const workspace = /^@temrax\/([a-z0-9-]+)(\/.*)?$/u.exec(specifier);
      if (!workspace) continue;
      const root = `packages/${workspace[1]}/`;
      const manifest = `${root}package.json`;
      addExact(manifest);
      const json = manifests.get(manifest);
      let entry: unknown;
      if (json) {
        try {
          const pkg = JSON.parse(json) as { exports?: unknown };
          entry =
            typeof pkg.exports === 'string' && !workspace[2]
              ? pkg.exports
              : pkg.exports && typeof pkg.exports === 'object'
                ? (pkg.exports as Record<string, unknown>)[`.${workspace[2] ?? ''}`]
                : undefined;
        } catch {
          // Unreadable manifest falls back to package src below.
        }
      }
      if (typeof entry === 'string' && entry.startsWith('./')) {
        addRelativeTs(posix.join(root, entry));
      } else {
        for (const candidate of index.paths)
          if (candidate.startsWith(`${root}src/`)) results.add(candidate);
      }
    }
    return results;
  }

  if (path.endsWith('.py')) {
    for (const name of pythonModules(path, text)) {
      addExact(`${name}.py`);
      addExact(`${name}/__init__.py`);
    }
    return results;
  }

  if (path.endsWith('.go')) {
    const modules = context.goModules ?? [];
    for (const pkg of goImportPaths(text)) {
      for (const mod of modules) {
        if (pkg !== mod.prefix && !pkg.startsWith(`${mod.prefix}/`)) continue;
        const rel = pkg === mod.prefix ? '' : pkg.slice(mod.prefix.length + 1);
        const dir = mod.dir ? (rel ? `${mod.dir}/${rel}` : mod.dir) : rel;
        if (dir) addExact(dir + '/');
        for (const file of index.byDir.get(dir) ?? [])
          if (file.endsWith('.go') && !file.endsWith('_test.go') && file !== path)
            results.add(file);
        break;
      }
    }
    return results;
  }

  if (path.endsWith('.java') || path.endsWith('.kt') || path.endsWith('.kts')) {
    for (const line of text.split(/\r?\n/u)) {
      const match =
        /^\s*import\s+(static\s+)?([A-Za-z_][\w.]*(?:\.\*)?)(?:\s+as\s+[A-Za-z_]\w*)?\s*;?\s*(?:\/\/.*)?$/u.exec(
          line,
        );
      if (!match) continue;
      const isStatic = Boolean(match[1]);
      const spec = match[2]!;
      if (!isStatic && spec.endsWith('.*')) {
        const pkgDir = spec.slice(0, -2).replaceAll('.', '/');
        addPackageTree('tree:jvm:' + pkgDir + '/');
        for (const dir of index.byPackageSuffix.get(pkgDir) ?? []) {
          for (const file of index.byDir.get(dir) ?? [])
            if ((file.endsWith('.java') || file.endsWith('.kt')) && file !== path)
              results.add(file);
        }
        continue;
      }
      const asPath = spec.replaceAll('.', '/');
      const candidates = [asPath];
      if (isStatic) {
        const lastSlash = asPath.lastIndexOf('/');
        if (lastSlash !== -1) candidates.push(asPath.slice(0, lastSlash));
      }
      for (const stem of candidates) {
        addPackageTree('tree:jvm:' + stem);
        for (const ext of ['.java', '.kt']) {
          for (const hit of index.byJvmFileSuffix.get(`${stem}${ext}`) ?? [])
            if (hit !== path) results.add(hit);
        }
      }
    }
    return results;
  }

  if (path.endsWith('.cs')) {
    for (const line of text.split(/\r?\n/u)) {
      const match =
        /^\s*(?:global\s+)?using\s+(?:static\s+)?(?:[A-Za-z_]\w*\s*=\s*)?([A-Za-z_][\w.]*)\s*;/u.exec(
          line,
        );
      if (!match) continue;
      const ns = match[1]!;
      const parts = ns.split('.');
      addPackageTree('tree:cs:' + parts.join('/').toLowerCase() + '/');
      for (let start = 0; start < parts.length; start += 1) {
        const key = `cs:${parts.slice(start).join('/').toLowerCase()}`;
        const dirs = index.byPackageSuffix.get(key);
        if (!dirs) continue;
        for (const dir of dirs)
          for (const file of index.byDir.get(dir) ?? [])
            if (file.endsWith('.cs') && file !== path) results.add(file);
        break;
      }
    }
    return results;
  }

  if (path.endsWith('.csproj')) {
    const dir = dirOf(path);
    for (const [, raw] of text.matchAll(/<ProjectReference\b[^>]*\bInclude="([^"]+)"/gu)) {
      if (!raw) continue;
      const rel = raw.replaceAll('\\', '/');
      addExact(dir ? posix.join(dir, rel) : rel);
    }
    return results;
  }

  if (path.endsWith('.rs')) {
    const dir = dirOf(path);
    const base = posix.basename(path, '.rs');
    const isRootModule = base === 'mod' || base === 'lib' || base === 'main';
    const srcRoot = findRustSrcRoot(path, index);
    const owner = isRootModule ? dir : posix.join(dir, base);
    for (const stem of rustModuleStems(text, srcRoot, owner)) {
      addExact(stem + '.rs');
      addExact(stem + '/mod.rs');
    }
    return results;
  }

  return results;
}
