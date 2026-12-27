// Use the same environment checks as verification before suggesting an alternative.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { programOnPath } from './commands/profile.ts';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { checkedPythonEnvironment, resolveOptionalPythonEnvironment } from './python-env.ts';
import { gitExecutable } from './settings.ts';
import { stepEnvironment } from './verify-plan.ts';

const PYTHON_TOOLS = new Set(['python', 'python3']);
const VENV_DIRS = ['.venv', 'venv'] as const;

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

export function pythonInProjectVenvNote(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  stack: string,
  commands: readonly TestCommandConfig[],
): string | null {
  const usesPlainPython =
    stack === 'python' || commands.some((command) => PYTHON_TOOLS.has(command.tool));
  if (!usesPlainPython) return null;

  const lexicalRoot = resolve(root);
  const realRoot = realOrResolved(root);
  const inside = (target: string) =>
    insideCheckout(lexicalRoot, resolve(target), host.platform) ??
    insideCheckout(realRoot, realOrResolved(target), host.platform);

  const { TEMRAX_PYTHON, VIRTUAL_ENV } = host.environment;
  if (TEMRAX_PYTHON) {
    try {
      checkedPythonEnvironment(root, TEMRAX_PYTHON, host.platform);
      return null;
    } catch (error) {
      if (!(error instanceof CliRefusal)) throw error;
      return 'Set TEMRAX_PYTHON to the absolute path of a regular Python executable or a virtual environment interpreter outside this checkout.';
    }
  }
  let inProject: string | null = null;

  if (VIRTUAL_ENV) {
    inProject = inside(VIRTUAL_ENV);
    if (inProject === null) return null;
  } else {
    const folders = new Set<string>(['.']);
    for (const command of commands) {
      if (PYTHON_TOOLS.has(command.tool) && command.cwd && command.cwd !== '.') {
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

  if (inProject === null) return null;
  let note: string;
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    const candidate = { repository: root, git };
    if (stack === 'python') {
      resolveOptionalPythonEnvironment(candidate, host.environment, host.platform);
    } else {
      for (const { tool, cwd } of commands) {
        if (tool !== 'python' && tool !== 'python3') continue;
        resolveOptionalPythonEnvironment(candidate, host.environment, host.platform, {
          allowConda: true,
          cwd: cwd ?? '.',
          toolName: tool,
        });
      }
    }
    return null;
  } catch (error) {
    if (error instanceof CliRefusal && error.code === 'python_env_ambiguous')
      return 'More than one Python environment was found. Activate the one to use before verification.';
    // A folder may become unreadable during setup. This note must not stop init.
    if (
      error instanceof CliRefusal &&
      (error.code === 'python_env_unignored' || error.code === 'python_env_tracked')
    )
      note = error.message;
    else note = `Check the Python environment in ${inProject}/ before verification.`;
  }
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
