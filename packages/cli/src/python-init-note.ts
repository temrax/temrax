// Use the same environment checks as verification before suggesting an alternative.
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { programOnPath } from './commands/profile.ts';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import {
  resolveOptionalPythonEnvironment,
  runsPytest,
  usesConda,
  type CheckedPythonEnvironment,
} from './python-env.ts';
import { gitExecutable } from './settings.ts';
import { stepEnvironment } from './verify-plan.ts';

const VENV_DIRS = ['.venv', 'venv'] as const;
const IGNORED_VENV_SCAN_DIRS = new Set(['.git', 'node_modules']);

export type PythonToolName = 'python' | 'python3';

export type PythonLookupResult =
  | { readonly outcome: 'resolved'; readonly environment: CheckedPythonEnvironment | null }
  | { readonly outcome: 'refused'; readonly error: unknown };

export interface InitPythonLookup {
  readonly resolve: (
    toolName: PythonToolName,
    cwd: string,
    requiresPytest: boolean,
  ) => PythonLookupResult;
}

export function pythonToolKind(platform: NodeJS.Platform, tool: string): PythonToolName | null {
  if (tool === 'python') return 'python';
  if (tool === 'python3') return 'python3';
  if (platform === 'win32') {
    const lower = tool.toLowerCase();
    if (lower === 'python.exe') return 'python';
    if (lower === 'python3.exe') return 'python3';
  }
  return null;
}

function insideCheckout(root: string, candidate: string, platform: string): string | null {
  const norm = (value: string) =>
    platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value;
  const rel = relative(norm(root), norm(candidate));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return relative(root, candidate).split(sep).join('/');
}

function realOrResolved(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

function inspect(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Shares Python environment resolution (including refusals) across one `temrax init` call. */
export function createInitPythonLookup(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  resolveEnv: typeof resolveOptionalPythonEnvironment = resolveOptionalPythonEnvironment,
): InitPythonLookup {
  const cache = new Map<string, PythonLookupResult>();
  let git: string | null = null;
  return {
    resolve(toolName, cwd, requiresPytest) {
      const hasOverride = Boolean(host.environment['TEMRAX_PYTHON']);
      const key = hasOverride
        ? 'temrax_python'
        : `${toolName}\0${cwd}\0${requiresPytest ? '1' : '0'}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      let result: PythonLookupResult;
      try {
        const external = hasOverride || usesConda(host.environment);
        git ??= external ? '' : gitExecutable(host, parseOptions([], {}));
        result = {
          outcome: 'resolved',
          environment: resolveEnv({ repository: root, git }, host.environment, host.platform, {
            allowFlagHint: false,
            requiresPytest,
            cwd,
            toolName,
          }),
        };
      } catch (error) {
        result = { outcome: 'refused', error };
      }
      cache.set(key, result);
      return result;
    },
  };
}

/**
 * Checks whether the single in-project virtual environment for `cwd` holds a usable interpreter.
 * Used by `setupHint` on `python_env_unignored` (for example after `init` edits `.gitignore`)
 * without parsing refusal text or re-running Git.
 */
export function hasProjectVenvInterpreter(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  cwd: string,
  toolName: PythonToolName,
): boolean {
  const venvDir = findSingleProjectVenvDir(
    root,
    cwd,
    host.environment['VIRTUAL_ENV'],
    host.platform,
  );
  if (venvDir === null || !inspect(join(venvDir, 'pyvenv.cfg'))?.isFile()) return false;
  const binDir = join(venvDir, host.platform === 'win32' ? 'Scripts' : 'bin');
  const binStat = inspect(binDir);
  if (!binStat || binStat.isSymbolicLink() || !binStat.isDirectory()) return false;
  const names =
    host.platform === 'win32'
      ? [...new Set([`${toolName}.exe`, 'python.exe', 'python3.exe'])]
      : [...new Set([toolName, 'python', 'python3'])];
  return names.some((name) => {
    const file = join(binDir, name);
    try {
      if (!statSync(file).isFile()) return false;
      if (host.platform !== 'win32') accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function findSingleProjectVenvDir(
  root: string,
  cwd: string,
  virtualEnv: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (virtualEnv) {
    if (!isAbsolute(virtualEnv)) return null;
    const lexicalRoot = resolve(root);
    const realRoot = realOrResolved(root);
    const inProject =
      insideCheckout(lexicalRoot, resolve(virtualEnv), platform) ??
      insideCheckout(realRoot, realOrResolved(virtualEnv), platform);
    if (inProject === null) return null;
    const candidate = resolve(virtualEnv);
    const stat = inspect(candidate);
    return stat && !stat.isSymbolicLink() && stat.isDirectory() ? candidate : null;
  }
  const searchDirs = [root];
  if (cwd !== '.') {
    let cursor = root;
    for (const part of cwd.split('/').filter(Boolean)) {
      cursor = join(cursor, part);
      searchDirs.push(cursor);
    }
  }
  const found = new Set<string>();
  for (const dir of searchDirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (IGNORED_VENV_SCAN_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const candidate = join(dir, entry.name);
      if (inspect(join(candidate, 'pyvenv.cfg')) !== undefined) found.add(candidate);
    }
  }
  return found.size === 1 ? [...found][0]! : null;
}

export function pythonInProjectVenvNote(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  stack: string,
  commands: readonly TestCommandConfig[],
  pythonLookup: InitPythonLookup = createInitPythonLookup(host, root),
): string | null {
  const usesPlainPython =
    stack === 'python' ||
    commands.some((command) => pythonToolKind(host.platform, command.tool) !== null);
  if (!usesPlainPython) return null;

  const lexicalRoot = resolve(root);
  const realRoot = realOrResolved(root);
  const inside = (target: string) =>
    insideCheckout(lexicalRoot, resolve(target), host.platform) ??
    insideCheckout(realRoot, realOrResolved(target), host.platform);

  const { TEMRAX_PYTHON, VIRTUAL_ENV, CONDA_PREFIX } = host.environment;
  if (TEMRAX_PYTHON) {
    const checked = pythonLookup.resolve('python', '.', true);
    if (checked.outcome === 'resolved') return null;
    if (!(checked.error instanceof CliRefusal)) throw checked.error;
    return 'Set TEMRAX_PYTHON to the absolute path of a regular Python executable or a virtual environment interpreter outside this checkout.';
  }
  let inProject: string | null = null;

  if (VIRTUAL_ENV) {
    inProject = inside(VIRTUAL_ENV);
    if (inProject === null) return null;
  } else if (!CONDA_PREFIX) {
    const folders = new Set<string>(['.']);
    for (const command of commands) {
      if (
        pythonToolKind(host.platform, command.tool) !== null &&
        command.cwd &&
        command.cwd !== '.'
      ) {
        folders.add(command.cwd);
      }
    }
    for (const folder of folders) {
      const base = folder === '.' ? root : join(root, ...folder.split('/'));
      for (const name of VENV_DIRS) {
        const candidate = join(base, name);
        if (inspect(candidate)?.isDirectory() && inspect(join(candidate, 'pyvenv.cfg'))?.isFile()) {
          inProject = folder === '.' ? name : `${folder}/${name}`;
          break;
        }
      }
      if (inProject !== null) break;
    }
  }

  if (inProject === null && !CONDA_PREFIX) return null;
  let refusal: unknown = null;
  if (stack === 'python') {
    const checked = pythonLookup.resolve('python', '.', true);
    if (checked.outcome === 'refused') refusal = checked.error;
  } else {
    for (const { tool, cwd, args } of commands) {
      const pythonTool = pythonToolKind(host.platform, tool);
      if (pythonTool === null) continue;
      const checked = pythonLookup.resolve(pythonTool, cwd ?? '.', runsPytest(args));
      if (checked.outcome === 'refused') {
        refusal = checked.error;
        break;
      }
    }
  }
  if (refusal === null) return null;
  if (inProject === null) {
    if (refusal instanceof CliRefusal) return refusal.message;
    throw refusal;
  }
  let note: string;
  if (refusal instanceof CliRefusal && refusal.code === 'python_env_ambiguous')
    return 'More than one Python environment was found. Activate the one to use before verification.';
  // A folder may become unreadable during setup. This note must not stop init.
  if (
    refusal instanceof CliRefusal &&
    (refusal.code === 'python_env_unignored' || refusal.code === 'python_env_tracked')
  )
    note = refusal.message;
  else note = `Check the Python environment in ${inProject}/ before verification.`;
  let instruction = 'Use';
  if (host.platform === 'win32') {
    const environment = stepEnvironment(host.platform, host.environment);
    const path = environment?.['PATH'];
    if (environment && path === undefined) instruction = 'Once python is on PATH, use';
    else if (!programOnPath(host.platform, path, 'python', root)) {
      if (programOnPath(host.platform, path, 'py.exe', root))
        return `${note} To use an external environment, run "py -m venv ..\\venv".`;
      return `${note} You can also activate a Python environment outside this checkout.`;
    }
  }
  const [python, destination, activate] =
    host.platform === 'win32'
      ? ['python', '..\\venv', '..\\venv\\Scripts\\activate']
      : ['python3', '../venv', 'source ../venv/bin/activate'];
  return (
    `${note} ${instruction} "${python} -m venv ${destination}" and "${activate}" ` +
    'for an external environment, then install the project dependencies and pytest.'
  );
}
