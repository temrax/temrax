// What a user hears when a call of Git failed. Temrax works with an older Git until a project needs a
// command that it does not have, so a version alone refuses nothing here. `temrax doctor` says the
// same sentence before that.
import { execFileSync } from 'node:child_process';
import { gitEnvironment, VerifyRefusal } from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

/** `git --attr-source` came with it. A checkout with other line ends than its commit needs it. */
const NEEDED = [2, 41] as const;

/** The version in an answer of `git --version` that is older than the needed one, else `null`. */
export function tooOld(answer: string): string | null {
  const [, version, major, minor] = /^git version ((\d+)\.(\d+)\S*)/u.exec(answer) ?? [];
  if (version === undefined) return null;
  const difference = Number(major) - NEEDED[0] || Number(minor) - NEEDED[1];
  return difference < 0 ? version : null;
}

export const newerGit = (version: string) =>
  `Temrax needs Git ${NEEDED.join('.')} or newer; this is ${version}.`;

/** The sentence for a call of `git` that failed. */
export function gitCure(git: string): string {
  try {
    const old = tooOld(
      execFileSync(git, ['--version'], {
        ...{ encoding: 'utf8', timeout: 5000, windowsHide: true, env: gitEnvironment() },
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    if (old !== null) return newerGit(old);
  } catch {
    // It does not even name its version.
  }
  return 'Git ended with an error. Run "git fsck" in this repository to see why.';
}

/** The refusal of the command line for one of verification; `what` stands before its code. */
export const refusedBy = ({ code }: { readonly code: string }, git: string, what: string) =>
  code === 'git_failed'
    ? new CliRefusal(code, gitCure(git))
    : new CliRefusal('verify_refused', `${what}: ${code}`);

export const isGitFailure = (error: unknown) =>
  error instanceof VerifyRefusal && error.code === 'git_failed';
