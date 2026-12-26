// Verification needs a regular interpreter outside the checkout, even for a virtual environment.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { programOnPath } from './commands/profile.ts';
import type { Host } from './host.ts';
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
  if (TEMRAX_PYTHON !== undefined) {
    if (
      !isAbsolute(TEMRAX_PYTHON) ||
      inside(TEMRAX_PYTHON) !== null ||
      inspect(TEMRAX_PYTHON)?.isSymbolicLink()
    )
      return 'Set TEMRAX_PYTHON to the absolute path of a regular Python executable outside this checkout.';
    return null;
  }
  let inProject: string | null = null;

  if (VIRTUAL_ENV) {
    inProject = inside(VIRTUAL_ENV);
    if (inProject === null) {
      const python = join(
        VIRTUAL_ENV,
        host.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
      );
      if (!inspect(python)?.isSymbolicLink()) return null;
      return 'Activate an external environment made with venv --copies because verification cannot use the current interpreter link.';
    }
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
  let instruction = 'Use';
  if (host.platform === 'win32') {
    const environment = stepEnvironment(host.platform, host.environment);
    const path = environment?.['PATH'];
    if (environment && path === undefined) instruction = 'Once python is on PATH, use';
    else if (!programOnPath(host.platform, path, 'python', root)) {
      if (programOnPath(host.platform, path, 'py.exe', root))
        return `Create a Python environment outside this checkout with "py -m venv --copies ..\\venv" because verification cannot use ${inProject}/.`;
      return `Activate a Python environment outside this checkout because verification cannot use ${inProject}/.`;
    }
  }
  const [python, destination, activate] =
    host.platform === 'win32'
      ? ['python', '..\\venv', '..\\venv\\Scripts\\activate']
      : ['python3', '../venv', 'source ../venv/bin/activate'];
  return (
    `Python verification does not run a virtual environment inside this checkout (${inProject}/). ` +
    `${instruction} "${python} -m venv --copies ${destination}" in place of the first command in the usual pair ` +
    `"${python} -m venv ${destination}" and "${activate}" to avoid interpreter links, then install the project dependencies and pytest.`
  );
}
