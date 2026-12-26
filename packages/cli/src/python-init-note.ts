// Setup note when a plain Python project (`stack: "python"` or `tool: "python"` / `"python3"`)
// has its active `VIRTUAL_ENV` inside the checkout or an in-project `.venv/` / `venv/` without
// an external environment active. Neither the adapter nor `commandProfile` runs an in-checkout
// interpreter today, so setup tells the user up front with the two commands that work today.
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { Host } from './host.ts';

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

function isFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * Returns a one-sentence setup note with the two commands that work today when a plain Python
 * checkout has an in-project virtual environment, or `null` when an external environment is
 * active or no in-project environment is found.
 */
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

  const activeEnv = host.environment['VIRTUAL_ENV']?.trim();
  const temraxPython = host.environment['TEMRAX_PYTHON']?.trim();
  let inProject: string | null = null;

  if (activeEnv) {
    inProject = inside(activeEnv);
    if (inProject === null) return null;
  } else if (temraxPython && inside(temraxPython) === null) {
    return null;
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
        if (
          lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory() &&
          isFile(join(candidate, 'pyvenv.cfg'))
        ) {
          inProject = folder === '.' ? name : `${folder}/${name}`;
          break;
        }
      }
      if (inProject !== null) break;
    }
  }

  if (inProject === null) return null;
  const twoLines =
    host.platform === 'win32'
      ? '"python -m venv ..\\venv" and "..\\venv\\Scripts\\activate"'
      : '"python3 -m venv ../venv" and "source ../venv/bin/activate"';
  return `Python verification does not run a virtual environment inside this checkout (${inProject}/). Create and activate one outside the checkout before running Temrax: ${twoLines} (then install the project dependencies and pytest).`;
}
