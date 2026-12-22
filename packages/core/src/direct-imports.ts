import { posix } from 'node:path';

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
export function directImports(
  path: string,
  text: string,
  entries: Pick<ReadonlySet<string>, 'has' | 'keys'>,
  files: ReadonlyMap<string, string>,
) {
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
    for (const file of matches) if (entries.has(file)) paths.add(file);
    for (let dir = posix.dirname(name); dir !== '.' && dir !== '/'; dir = posix.dirname(dir))
      if (entries.has(dir + '/')) paths.add(dir + '/');
  }
  if (path.endsWith('.py')) {
    for (const name of pythonModules(path, text)) {
      include(name + '.py');
      include(name + '/__init__.py');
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
