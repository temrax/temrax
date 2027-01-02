// Check static import locations only. Never run a project, a .pth hook or a package manager here.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliRefusal } from './outcome.ts';
import { classifyManager, pytestPythonPath, uvWorkspace } from './presets/python.ts';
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
    uv: workspace(root).members.length ? 'uv sync --all-packages' : 'uv sync',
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

function workspace(root: string) {
  return uvWorkspace(text(join(root, 'pyproject.toml')) ?? '');
}

function projects(root: string, tracked: readonly string[]) {
  const { members, exclude } = workspace(root);
  const matches = (folder: string, pattern: string) =>
    matchesGlob(folder, pattern.replace(/^\.\//u, '').replace(/\/$/u, ''));
  const paths = tracked
    .filter((path) => path.endsWith('/pyproject.toml'))
    .map((path) => path.slice(0, -'/pyproject.toml'.length));
  return [
    '',
    ...paths.filter(
      (folder) =>
        members.some((p) => matches(folder, p)) && !exclude.some((p) => matches(folder, p)),
    ),
  ];
}

function localImports(root: string, override?: string) {
  if (/\b(?:sys|site|path|src)\b/u.test(text(join(root, 'conftest.py')) ?? '')) return;
  const paths =
    override === undefined
      ? pytestPythonPath((file) => text(join(root, file)))
      : override.split(/\s+/u).filter(Boolean);
  return paths.map((path) => resolve(root, path));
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

function changedFile(local: string, copy: string) {
  const a = lstatSync(local, { throwIfNoEntry: false });
  const b = lstatSync(copy, { throwIfNoEntry: false });
  if (!a || !b) return true;
  if (!a.isFile() || !b.isFile()) return false;
  if (a.size !== b.size && !local.endsWith('.py')) return true;
  const left = readFileSync(local),
    right = readFileSync(copy);
  return (
    !left.equals(right) &&
    (!local.endsWith('.py') ||
      left.toString().replaceAll('\r\n', '\n') !== right.toString().replaceAll('\r\n', '\n'))
  );
}

// A wheel can ship several packages, including namespace packages, and its
// import names need not resemble its distribution name. Only local module paths count.
function recordedModules(info: string) {
  const rows = text(join(info, 'RECORD'))?.split(/\r?\n/u) ?? [];
  return rows.flatMap((row) => {
    const path = /^((?:[a-z_]\w*\/)*[a-z_]\w*\.py),/iu.exec(row)?.[1];
    return path ? [path] : [];
  });
}

function mismatch(
  root: string,
  tracked: readonly string[],
  site: string,
  files: string[],
  imports: readonly string[],
) {
  const src = join(root, 'src');
  const paths = tracked.filter((path) => path.startsWith('src/')).map((path) => path.slice(4));
  const code = paths.filter((path) => path.endsWith('.py'));
  if (!code.length || imports.some((folder) => same(folder, src))) return;
  const tops = new Set(code.map((path) => path.split('/')[0]!));
  if ([...tops].some((top) => existsSync(join(root, top)))) return;
  const name = projectName(root);
  if (!name) return;
  const dist = files.find(
    (file) =>
      file.endsWith('.dist-info') &&
      canonical(file.slice(0, -'.dist-info'.length).split('-').slice(0, -1).join('-')) === name,
  );
  const info = dist && join(site, dist);
  const link = info ? location(info) : undefined;
  const folder = link?.editable ? link.folder : legacy(site, files, name);

  if (folder) {
    if (same(root, folder)) return;
    const copy = join(folder, 'src');
    if (
      paths.some((path) => changedFile(join(src, path), join(copy, path))) ||
      [...(modules(copy) ?? [])].some((path) => !existsSync(join(src, path)))
    )
      return { folder, editable: true };
    return;
  }
  if (!info) return;
  const recorded = recordedModules(info);
  // Old installers may only have written top_level.txt.
  const installed = recorded.length
    ? recorded
    : [...tops].flatMap((top) => {
        if (!existsSync(join(site, top))) return [];
        if (top.endsWith('.py')) return [top];
        return [...(modules(join(site, top)) ?? [])].map((path) => join(top, path));
      });
  if (
    installed.some(
      (path) => existsSync(join(site, path)) && changedFile(join(src, path), join(site, path)),
    )
  )
    return { folder: site, editable: false };
}

// Keep the venv launcher path: resolving its symlink would select the base installation.
export function checkPythonCheckout(
  root: string,
  executable: string,
  env: Environment,
  tracked: () => readonly string[],
  args: readonly string[] = ['-m', 'pytest'],
  tool = 'python',
): void {
  const at =
    tool === 'python'
      ? args.findIndex((arg) => arg === '-m' || arg === '-mpytest')
      : args.indexOf('pytest');
  if (env['PYTHONPATH'] || args.some((arg, i) => (at < 0 || i < at) && arg.endsWith('.py'))) return;
  const override = args
    .findLast((arg) => /^(?:-o|--override-ini=)?pythonpath=/u.test(arg))
    ?.split('pythonpath=')[1];
  let prefix: string | undefined;
  let cure: string;
  const win = process.platform === 'win32';
  const venv = win ? '.venv\\Scripts\\python.exe' : '.venv/bin/python';
  if (tool === 'uv' || tool === 'poetry' || tool === 'hatch') {
    if (args[0] !== 'run' || !args.includes('pytest')) return;
    if (tool === 'uv') {
      prefix = resolve(root, env['UV_PROJECT_ENVIRONMENT'] || '.venv');
      cure =
        'unset UV_PROJECT_ENVIRONMENT and run "' +
        (workspace(root).members.length ? 'uv sync --all-packages' : 'uv sync') +
        '" in this checkout';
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
        ? 'create a separate environment outside this checkout with "conda create -p <new-folder> python pytest pip", activate it and run "python -m pip install -e ."'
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
    const site = join(lib, 'site-packages');
    const files = readdirSync(site);
    const imports = localImports(root, override);
    if (!imports) return;
    const tree = tracked();
    for (const member of projects(root, tree)) {
      const own = member
        ? tree
            .filter((file) => file.startsWith(member + '/'))
            .map((file) => file.slice(member.length + 1))
        : tree;
      const folder = join(root, member);
      const extra = member ? localImports(folder) : [];
      if (!extra) continue;
      problem = mismatch(folder, own, site, files, [...imports, ...extra]);
      if (problem) break;
    }
  } catch {
    return;
  } // Unknown layouts retain their normal test command.
  if (!problem) return;
  if (!problem.editable && tool === 'python' && !env['CONDA_PREFIX'])
    cure =
      'activate a dedicated environment for this checkout and run "python -m pip install -e ." here';
  const place = JSON.stringify(basename(problem.folder));
  const what = problem.editable ? 'another folder ' + place : 'a different copy in ' + place;
  throw new CliRefusal(
    'python_checkout_mismatch',
    'Python would test this project from ' + what + ' instead of this checkout, so ' + cure + '.',
  );
}
