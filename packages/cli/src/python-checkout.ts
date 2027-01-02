// Check static import locations only. Never run a project, a .pth hook or a package manager here.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliRefusal } from './outcome.ts';
import { classifyManager, pytestPythonPath } from './presets/python.ts';
import { declarations } from './presets/rust.ts';

type Environment = Readonly<Record<string, string | undefined>>;
const canonical = (name: string) => name.toLowerCase().replace(/[-_.]+/gu, '_');
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}
const same = (a: string, b: string) => relative(real(a), real(b)) === '';

function text(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= 1024 * 1024) return readFileSync(path, 'utf8');
  } catch {
    /* Absent or unreadable metadata gives no evidence. */
  }
  return undefined;
}

function setting(file: string, sections: readonly string[], key: string): string | undefined {
  const raw = text(file);
  if (raw === undefined) return;
  const lines = file.endsWith('.toml') ? declarations(raw) : raw.split(/\r?\n/u);
  let active = false;
  for (const line of lines ?? []) {
    const section = /^\s*\[([^\]]+)\]/u.exec(line);
    if (section) active = sections.includes(section[1]!.trim());
    const pair = /^\s*([\w-]+)\s*=\s*(.*)$/u.exec(line);
    if (active && pair?.[1] === key) return pair[2]!.trim();
  }
  return undefined;
}

function projectName(root: string): string | undefined {
  const declared = setting(join(root, 'pyproject.toml'), ['project', 'tool.poetry'], 'name');
  const name =
    declared?.match(/^["']([\w.-]+)["']$/u)?.[1] ??
    setting(join(root, 'setup.cfg'), ['metadata'], 'name');
  return name && /^[a-z0-9][\w.-]*$/iu.test(name) ? canonical(name) : undefined;
}

/** A fresh linked worktree needs the project and its test dependencies as well as Python. */
export function installationHint(root: string): string {
  if (!projectName(root)) return '';
  const locks = new Set(['uv.lock', 'poetry.lock'].filter((file) => existsSync(join(root, file))));
  const found = classifyManager(locks, text(join(root, 'pyproject.toml')) ?? null);
  if (found.outcome !== 'found')
    return ' Install this checkout and its test dependencies in that environment.';
  const command = {
    uv: 'uv sync',
    poetry: 'poetry install',
    hatch: 'hatch env create',
    pip: 'python -m pip install -e . pytest',
  }[found.manager];
  return (
    ' Install this checkout and its test dependencies in its own environment with "' +
    command +
    '".'
  );
}

function sourceFirst(root: string, args: readonly string[]): boolean {
  if (!args.includes('pytest') && !args.includes('-mpytest')) return false;
  const at = args.indexOf('-c');
  const override = args.findLast(
    (arg, i) =>
      arg.startsWith('pythonpath=') && ['-o', '--override-ini'].includes(args[i - 1] ?? ''),
  );
  const paths = override
    ? override.slice('pythonpath='.length).split(/\s+/u)
    : pytestPythonPath((file) => text(join(root, file)), at < 0 ? undefined : args[at + 1]);
  return paths.some((path) => same(resolve(root, path), join(root, 'src')));
}

function location(info: string): { folder: string; editable: boolean } | undefined {
  const json = text(join(info, 'direct_url.json'));
  if (!json) return;
  try {
    const entry = JSON.parse(json);
    if (typeof entry?.url === 'string' && entry.url.startsWith('file:///'))
      return { folder: fileURLToPath(entry.url), editable: entry.dir_info?.editable === true };
  } catch {
    /* Other formats cannot name a local installation. */
  }
  return undefined;
}

// Plain path rows are relative to site-packages. Never interpret executable rows.
function legacy(site: string, files: string[], name: string): string | undefined {
  for (const file of files) {
    const egg = file.endsWith('.egg-link');
    if (!egg && !file.endsWith('.pth')) continue;
    const named = canonical(file.slice(0, egg ? -9 : -4)) === name;
    if (egg && !named) continue;
    const lines = text(join(site, file))?.split(/\r?\n/u) ?? [];
    for (const row of egg ? lines.slice(0, 1) : lines) {
      if (!row.trim() || /^(?:#|import\s|[\\/]{2})/u.test(row)) continue;
      const path = resolve(site, row.trimEnd());
      const folder = basename(path) === 'src' && projectName(path) !== name ? dirname(path) : path;
      if ((projectName(folder) ?? (named ? name : undefined)) === name) return folder;
    }
  }
  return undefined;
}

// A regular installation can outlive a change to a module, even in the same checkout.
function modules(folder: string): Set<string> | undefined {
  const files = new Set<string>();
  const pending = [''];
  let left = 2000;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(join(folder, dir), { withFileTypes: true })) {
      if (--left < 0 || entry.isSymbolicLink()) return undefined;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '__pycache__') pending.push(path);
      if (entry.isFile() && entry.name.endsWith('.py')) files.add(path);
    }
  }
  return files;
}

function changedFile(source: string, installed: string): boolean {
  const a = text(source);
  const b = text(installed);
  return (
    a !== undefined && b !== undefined && a.replaceAll('\r\n', '\n') !== b.replaceAll('\r\n', '\n')
  );
}

function differs(source: string, installed: string): boolean {
  const local = modules(source);
  const copy = modules(installed);
  if (!local || !copy) return false;
  // A distribution can omit development modules. Only installed files can mask a change.
  for (const path of copy) {
    if (!local.has(path) || changedFile(join(source, path), join(installed, path))) return true;
  }
  return false;
}

function packageAt(root: string, name: string): boolean {
  return (
    lstatSync(join(root, name, '__init__.py'), { throwIfNoEntry: false })?.isFile() === true ||
    lstatSync(join(root, name + '.py'), { throwIfNoEntry: false })?.isFile() === true
  );
}

function mismatch(root: string, site: string, args: readonly string[]) {
  const name = projectName(root);
  if (!name) return;
  const files = readdirSync(site);
  const dist = files.find(
    (file) =>
      file.endsWith('.dist-info') &&
      canonical(file.slice(0, -'.dist-info'.length).split('-').slice(0, -1).join('-')) === name,
  );
  const info = dist && join(site, dist);
  const top = info ? text(join(info, 'top_level.txt'))?.trim() : undefined;
  const pkg = top && /^\w+$/u.test(top) ? top : name;
  if (packageAt(root, pkg) && !args.includes('-I') && !args.includes('-P')) return;
  const src = join(root, 'src');
  if (packageAt(src, pkg) && sourceFirst(root, args)) return;
  const link = info ? location(info) : undefined;
  const folder = link?.editable ? link.folder : legacy(site, files, name);
  if (folder) return same(root, folder) ? undefined : { folder, editable: true };
  if (!info || !packageAt(src, pkg) || !packageAt(site, pkg)) return;
  const module = pkg + '.py';
  const changed = existsSync(join(src, module))
    ? changedFile(join(src, module), join(site, module))
    : differs(join(src, pkg), join(site, pkg));
  if (changed) return { folder: site, editable: false };
}

// Keep the venv launcher path: resolving its symlink would select the base installation.
export function checkPythonCheckout(
  root: string,
  executable: string,
  env: Environment,
  args: readonly string[] = ['-m', 'pytest'],
  tool = 'python',
): void {
  let prefix: string | undefined;
  let cure: string;
  const win = process.platform === 'win32';
  const venv = win ? '.venv\\Scripts\\python.exe' : '.venv/bin/python';
  if (tool === 'uv' || tool === 'poetry' || tool === 'hatch') {
    const at = args.findIndex((arg) => arg === 'python' || arg === 'python3');
    if (args[0] !== 'run' || at < 1) return;
    args = args.slice(at + 1);
    if (tool === 'uv') {
      prefix = resolve(root, env['UV_PROJECT_ENVIRONMENT'] || '.venv');
      cure = 'unset UV_PROJECT_ENVIRONMENT and run "uv sync" in this checkout';
    } else if (tool === 'poetry') {
      prefix = env['VIRTUAL_ENV'] || join(root, '.venv');
      cure = 'deactivate the shared environment and run "poetry install" in this checkout';
    } else {
      prefix = env['HATCH_ENV_TYPE_VIRTUAL_PATH'];
      cure = 'unset HATCH_ENV_TYPE_VIRTUAL_PATH and run "hatch env create" in this checkout';
    }
  } else {
    const bin = dirname(executable);
    prefix = /^(?:scripts|bin)$/iu.test(basename(bin)) ? dirname(bin) : bin;
    cure =
      env['CONDA_PREFIX'] && same(env['CONDA_PREFIX'], prefix)
        ? 'create a separate environment with "conda create -p .venv python pytest pip", activate it and run "python -m pip install -e ."'
        : 'run "' +
          (win ? 'python' : 'python3') +
          ' -m venv .venv", then "' +
          venv +
          ' -m pip install -e . pytest" and activate it in this checkout';
  }
  if (!prefix || !isAbsolute(prefix)) return;
  let problem;
  try {
    let lib = join(prefix, 'Lib');
    if (!win) {
      const parent = join(prefix, 'lib');
      const versions = readdirSync(parent).filter((item) => /^python3\.\d+t?$/u.test(item));
      if (versions.length !== 1) return;
      lib = join(parent, versions[0]!);
    }
    problem = mismatch(root, join(lib, 'site-packages'), args);
  } catch {
    return;
  } // Unknown layouts retain their normal test command.
  if (!problem) return;
  if (!problem.editable && tool === 'python')
    cure =
      'activate a dedicated environment for this checkout and run "python -m pip install -e ." here';
  const place = JSON.stringify(basename(problem.folder));
  const what = problem.editable ? 'another folder ' + place : 'a different copy in ' + place;
  throw new CliRefusal(
    'python_checkout_mismatch',
    'Python would test this project from ' + what + ' instead of this checkout, so ' + cure + '.',
  );
}
