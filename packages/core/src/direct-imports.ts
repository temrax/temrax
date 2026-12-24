import { isBuiltin } from 'node:module';
import { posix } from 'node:path';

export interface DirectImportOptions {
  readonly foldCase?: boolean;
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
const dynamicPythonImport = /\b(?:importlib\s*\.\s*import_module|__import__)\s*\(/u;

const unclosedPythonImport = /\bimport\s*\([^)]*$/u;

// Resolve literal Python imports against common source roots and package-relative
// paths. Never load the module or follow its own imports.
function* pythonModules(path: string, text: string) {
  const directory = posix.dirname(path);
  const collapsed = text
    .replace(/\\\r?\n/gu, ' ')
    .replace(
      /\bimport\s*\(([^)]*)\)/gu,
      (_, body: string) => 'import ' + body.replace(/#[^\r\n]*/gu, '').replace(/\r?\n/gu, ' '),
    );
  for (const line of collapsed.split(/[;\r\n]/u)) {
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

/**
 * Resolve direct imports of `path` against `entries` and report whether every import syntax in
 * `path` was understood (`complete`). When `foldCase` is true, path matching folds ASCII case
 * and trailing Windows dots/spaces so case-insensitive hosts cannot hide a changed import target.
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
  let foldedEntries: Map<string, string[]> | undefined;
  let foldedFiles: Map<string, string> | undefined;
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
  }
  function addIfPresent(candidate: string) {
    if (entries.has(candidate)) paths.add(candidate);
    if (foldedEntries) {
      const matched = foldedEntries.get(foldedPath(candidate));
      if (matched) for (const entry of matched) paths.add(entry);
    }
  }
  function include(target: string) {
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
    for (const file of matches) addIfPresent(file);
    for (let dir = posix.dirname(name); dir !== '.' && dir !== '/'; dir = posix.dirname(dir))
      addIfPresent(dir + '/');
  }
  if (pythonExtension.test(path)) {
    for (const name of pythonModules(path, text)) {
      include(name + '.py');
      include(name + '/__init__.py');
    }
    return {
      paths,
      complete: !dynamicPythonImport.test(text) && !unclosedPythonImport.test(text),
    };
  }
  // Check both the original and comment-separated forms. A comment-like string
  // elsewhere in the file must not hide a literal import.
  const clean = text.replace(/\/\*[\s\S]*?\*\//gu, ' ');
  const source = clean === text ? text : text + '\n' + clean;
  const withoutLineComments = clean.replace(/\/\/[^\r\n]*/gu, ' ');
  let complete =
    scriptExtension.test(path) &&
    !/^\s*\/\/\/\s*<reference\b/mu.test(text) &&
    !dynamicScriptImport.test(withoutLineComments);
  for (const [, specifier] of source.matchAll(
    /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"`]([^'"`\r\n]+)['"`]/gu,
  )) {
    if (!specifier) continue;
    if (specifier.includes('${')) {
      complete = false;
      continue;
    }
    if (/^\.\.?\//u.test(specifier)) {
      include(posix.join(posix.dirname(path), specifier));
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
    if (typeof entry === 'string' && entry.startsWith('./')) include(posix.join(root, entry));
    else {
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
