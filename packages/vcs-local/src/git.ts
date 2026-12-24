import { execFile } from 'node:child_process';
import { installedGit } from './git-program.ts';

type GitResult = Readonly<{ code: number; output: string; diagnostic: string }>;

export function git(directory: string, args: string[], input?: string): Promise<GitResult> {
  return gitProcess.run(directory, args, input);
}

/** Process seam for the bare repository. */
export const gitProcess = { run: runGit };

const MAX_BUFFER = 64 * 1024 * 1024;

/** Seam for the place of the installed Git. */
export const gitInstallation = { find: () => installedGit() };

/**
 * The program to start: the installed Git by its full path, which is never looked up anywhere. A
 * Git at another place, such as one the user names with `--git` elsewhere, is found by its name on
 * the search path. Windows would look in the current folder first, so there this process switches
 * that lookup off before it starts a program by name. The variable has to stand in the environment
 * of this process; in the child's alone it comes too late.
 */
function gitProgram(): string {
  const installed = gitInstallation.find();
  if (installed !== null) return installed;
  if (process.platform === 'win32') process.env['NoDefaultCurrentDirectoryInExePath'] = '1';
  return 'git';
}

function runGit(directory: string, args: string[], input?: string): Promise<GitResult> {
  const program = gitProgram();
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
