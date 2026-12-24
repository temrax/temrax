import { execFile } from 'node:child_process';
import { installedGit, usualGitPlaces } from './git-program.ts';

type GitResult = Readonly<{ code: number; output: string; diagnostic: string }>;

export function git(directory: string, args: string[], input?: string): Promise<GitResult> {
  return gitProcess.run(directory, args, input);
}

/** Process seam for the bare repository. */
export const gitProcess = { run: runGit };

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The program to start. A full path is never looked up anywhere. Windows looks a bare name up in
 * the current folder before the search path, so there Git has to be at a usual place; elsewhere a
 * Git that is installed in another place is still found by its name.
 */
function gitProgram(): string {
  const installed = installedGit();
  if (installed !== null) return installed;
  if (process.platform === 'win32')
    throw new Error(
      `Git is not at its usual place (${usualGitPlaces(process.platform).join(', ')})`,
    );
  return 'git';
}

function runGit(directory: string, args: string[], input?: string): Promise<GitResult> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    LC_ALL: 'C',
  });
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitProgram(),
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
