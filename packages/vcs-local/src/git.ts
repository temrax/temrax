import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { whileChanging } from '@temrax/core';
import { checkoutOf, programOnPath } from '@temrax/core/project-files';
import { installedGit } from './git-program.ts';

type GitResult = Readonly<{ code: number; output: string; diagnostic: string }>;

export function git(directory: string, args: string[], input?: string): Promise<GitResult> {
  const start = () => gitProcess.run(directory, args, input);
  return args[0] === 'update-ref' ? whileChanging(start) : start();
}

/** Process seam for the bare repository. */
export const gitProcess = { run: runGit };

const MAX_BUFFER = 64 * 1024 * 1024;
// A graft file that can never exist: `info/grafts` of the repository gives no commit other parents.
const noGrafts = join(import.meta.filename, 'no-grafts');

/** Seam for the place of the installed Git. */
export const gitInstallation = { find: () => installedGit() };

/** A bare record store can be outside the checkout from which the command was run. */
function gitProgram(directory: string): string {
  const installed = gitInstallation.find();
  if (installed !== null) return installed;
  const current = process.cwd();
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const program = programOnPath(
    [checkoutOf(current) ?? current, directory],
    [name],
    process.env.PATH,
  );
  if (!program) throw new Error('Git was not found outside the project.');
  return program.found;
}

async function runGit(directory: string, args: string[], input?: string): Promise<GitResult> {
  const program = gitProgram(directory);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGrafts,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    LC_ALL: 'C',
  });
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      ['--git-dir', directory, ...args],
      { env, windowsHide: true, encoding: 'utf8', maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(error);
          return;
        }
        resolve({
          code: typeof error?.code === 'number' ? error.code : 0,
          output: stdout,
          diagnostic: stderr,
        });
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin?.end(input);
  });
}

export function checked(result: GitResult): string {
  if (result.code !== 0) throw new Error(result.diagnostic.trim() || 'Git command failed');
  return result.output;
}

export async function refValue(directory: string, ref: string): Promise<string | undefined> {
  const result = await git(directory, ['rev-parse', '--verify', '--quiet', ref]);
  if (result.code === 1) return undefined;
  return checked(result).trim();
}
