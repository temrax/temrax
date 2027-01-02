import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkoutOf, isInside } from '@temrax/core/project-files';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import { hasSetupProjectName, pythonPackageSection, pythonProjectName } from './presets/python.ts';

type Environment = Readonly<Record<string, string | undefined>>;
const inside = (root: string, folder: string) =>
  relative(root, folder) === '' || isInside(root, folder);

function text(path: string) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= 1024 * 1024) return readFileSync(path, 'utf8');
  } catch {
    // Missing or unreadable metadata is not an import location.
  }
  return '';
}

function describesProject(folder: string): boolean {
  return (
    existsSync(join(folder, 'setup.py')) ||
    pythonPackageSection.test(text(join(folder, 'pyproject.toml'))) ||
    hasSetupProjectName(text(join(folder, 'setup.cfg')))
  );
}

function sitePackages(cwd: string, executable: string, env: Environment, tool: string) {
  const bin = dirname(executable);
  const prefix =
    tool === 'uv'
      ? resolve(cwd, env['UV_PROJECT_ENVIRONMENT'] || '.venv')
      : tool === 'poetry'
        ? env['VIRTUAL_ENV'] || join(cwd, '.venv')
        : tool === 'hatch'
          ? env['HATCH_ENV_TYPE_VIRTUAL_PATH']
          : /^(scripts|bin)$/iu.test(basename(bin))
            ? dirname(bin)
            : bin;
  if (!prefix || !isAbsolute(prefix)) return;
  if (process.platform === 'win32') return join(prefix, 'Lib', 'site-packages');
  const lib = join(prefix, 'lib');
  const versions = readdirSync(lib).filter((name) => /^python3\.\d+t?$/u.test(name));
  if (!versions.length) return;
  // Conda can link python3.1 to the same library as python3.10 or later.
  const folders = new Set(versions.map((name) => realpathSync.native(join(lib, name))));
  if (folders.size === 1) return join(lib, versions[0]!, 'site-packages');
  // A launcher such as pytest has no Python version in its own filename.
  const python =
    tool === 'python'
      ? executable
      : ['python', 'python3'].map((name) => join(prefix, 'bin', name)).find(existsSync);
  if (!python) return;
  const version = basename(realpathSync.native(python));
  if (versions.includes(version)) return join(lib, version, 'site-packages');
}

// Read only plain path rows. Never execute a hook to find an editable project.
function sources(site: string) {
  const rows = new Set<string>(),
    editable = new Map<string, { name: string; topLevel: string }>();
  for (const file of readdirSync(site)) {
    if (file.endsWith('.pth')) {
      for (const row of text(join(site, file)).split(/\r?\n/u)) {
        if (!row.trim() || /^(?:#|import[ \t]|[\\/]{2})/u.test(row)) continue;
        const path = resolve(site, row.trimEnd());
        if (existsSync(path)) rows.add(realpathSync.native(path));
      }
    } else if (file.endsWith('.dist-info')) {
      const raw = text(join(site, file, 'direct_url.json'));
      if (!raw) continue;
      try {
        const data = JSON.parse(raw);
        if (data?.dir_info?.editable !== true || !data.url.startsWith('file:///')) continue;
        const path = fileURLToPath(data.url);
        editable.set(existsSync(path) ? realpathSync.native(path) : resolve(path), {
          topLevel: join(site, file, 'top_level.txt'),
          name: file
            .replace(/(?:-[^-]+)?\.dist-info$/u, '')
            .toLowerCase()
            .replace(/[-_.]+/gu, '-'),
        });
      } catch {
        // Not a local editable.
      }
    }
  }
  return { rows, editable };
}

function gitList(git: string, cwd: string, ...args: string[]) {
  const options = { cwd, env: gitEnvironment(), windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  return execFileSync(git, [...gitSettings, ...args, '-z'], { ...options, stdio: 'pipe' })
    .toString()
    .split('\0')
    .filter(Boolean);
}

const directory = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const content = (path: string) => readFileSync(path, 'latin1').replaceAll('\r\n', '\n');
function missingPythonFile(here: string, there: string): boolean {
  return readdirSync(there, { withFileTypes: true }).some((entry) => {
    const local = join(here, entry.name);
    if (entry.isDirectory())
      return entry.name !== '__pycache__' && missingPythonFile(local, join(there, entry.name));
    return entry.isFile() && entry.name.endsWith('.py') && !existsSync(local);
  });
}

function containsImport(root: string, name: string) {
  return (
    directory(join(root, name)) ||
    lstatSync(join(root, name + '.py'), { throwIfNoEntry: false })?.isFile()
  );
}

function differs(git: string, here: string, there: string) {
  if (!directory(there)) return true;
  for (const file of gitList(git, here, 'ls-files')) {
    const a = join(here, file),
      b = join(there, file);
    if (!lstatSync(a, { throwIfNoEntry: false })?.isFile()) continue;
    if (!lstatSync(b, { throwIfNoEntry: false })?.isFile() || content(a) !== content(b))
      return true;
  }
  if (!checkoutOf(there)) return missingPythonFile(here, there);
  return gitList(git, there, 'ls-files').some(
    (file) =>
      !existsSync(join(here, file)) &&
      lstatSync(join(there, file), { throwIfNoEntry: false })?.isFile(),
  );
}

const nameAt = (path: string) => pythonProjectName(text(join(path, 'pyproject.toml')));

function nearestProjects(root: string, tracked: readonly string[]) {
  const projects = new Map<string, { depth: number; folder?: string }>();
  for (const file of tracked) {
    if (basename(file) !== 'pyproject.toml') continue;
    const folder = dirname(join(root, file));
    const name = nameAt(folder);
    if (!name) continue;
    const depth = file.split('/').length;
    const nearest = projects.get(name);
    if (!nearest || depth < nearest.depth) projects.set(name, { depth, folder });
    else if (depth === nearest.depth) projects.set(name, { depth });
  }
  return projects;
}

export function pythonFolders(
  { repository, git }: GitRepository,
  executable: string,
  env: Environment,
  tool = 'python',
  cwd = '.',
): string[] {
  const local = new Set<string>();
  try {
    const root = realpathSync.native(repository),
      start = join(root, cwd);
    const site = sitePackages(start, executable, env, tool);
    if (!site) return [];
    const { rows, editable } = sources(site);
    if (!rows.size && !editable.size) return [];
    const trees = gitList(git, root, 'worktree', 'list', '--porcelain')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice(9))
      .filter(existsSync)
      .map((path) => realpathSync.native(path))
      .sort((a, b) => b.length - a.length);
    const tracked = gitList(git, root, 'ls-files');
    const projects = nearestProjects(root, tracked);
    function mapped(path: string) {
      const tree = trees.find((folder) => inside(folder, path));
      if (tree) return join(root, relative(tree, path));
      for (let dir = path; dir !== dirname(dir); dir = dirname(dir)) {
        const name = nameAt(dir) || editable.get(dir)?.name;
        if (name) {
          const project = projects.get(name)?.folder;
          return project && join(project, relative(dir, path));
        }
      }
      return;
    }
    // Bind a path from the step's cwd, stable across temporary merge checkouts.
    function add(here: string, there: string) {
      if (!isInside(root, here) || describesProject(here)) return;
      const folder = relative(start, here) || '.';
      if (!folder.includes(delimiter) && relative(here, there) !== '' && differs(git, here, there))
        local.add(folder);
    }
    const mappedRows: string[] = [];
    for (const row of rows) {
      const here = mapped(row);
      if (!here || !directory(here)) continue;
      // An untracked editable build must not hide the import names in top_level.txt.
      const folder = relative(root, here).split(sep).join('/');
      if (folder && !tracked.some((file) => file.startsWith(folder + '/'))) continue;
      mappedRows.push(row);
      add(here, row);
    }
    for (const [path, { topLevel }] of editable) {
      if (mappedRows.some((row) => inside(path, row))) continue;
      const here = mapped(path);
      if (!here || !directory(here)) continue;
      const source = join(here, 'src');
      const other = join(path, 'src');
      if (!directory(source)) continue;
      const imports = text(topLevel).split(/\r?\n/u);
      const found = imports.some(
        (name) =>
          /^[\p{ID_Start}_]\p{ID_Continue}*$/u.test(name) &&
          (containsImport(source, name) || (directory(other) && containsImport(other, name))),
      );
      if (found) add(source, other);
    }
  } catch {
    // An unknown checkout or layout must not prevent the tests from running.
  }
  return [...local];
}

export function pythonPath(env: Environment, folders: readonly string[]) {
  if (!folders.length) return {};
  const key =
    process.platform === 'win32'
      ? (Object.keys(env).find((k) => k.toUpperCase() === 'PYTHONPATH') ?? 'PYTHONPATH')
      : 'PYTHONPATH';
  return { [key]: [env[key], ...folders].filter(Boolean).join(delimiter) };
}
