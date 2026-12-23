// What a user hears when a call of Git failed. Temrax works with an older Git until a project needs a
// command that it does not have, so a version alone refuses nothing here. `temrax doctor` says the
// same sentence before that.
import { execFileSync } from 'node:child_process';
import { gitEnvironment, VerifyRefusal } from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

/** `git --attr-source` came with it. A checkout with other line ends than its commit needs it. */
const NEEDED = [2, 41] as const;
/** `git merge-tree --write-tree` came with it. No delivery lands without it. */
const NEEDED_TO_DELIVER = [2, 38] as const;

/** The version in an answer of `git --version` that is older than `needed`, else `null`. */
export function tooOld(answer: string, needed: readonly [number, number] = NEEDED): string | null {
  const [, version, major, minor] = /^git version ((\d+)\.(\d+)\S*)/u.exec(answer) ?? [];
  if (version === undefined) return null;
  const difference = Number(major) - needed[0] || Number(minor) - needed[1];
  return difference < 0 ? version : null;
}

/** It names the file as well: a second Git beside it changes nothing. */
const newerGit = (version: string, git: string) =>
  `Temrax needs Git ${NEEDED.join('.')} or newer; this is ${version} (${git}).`;

/** What `temrax doctor` says of the version that Git answered, and whether it blocks. */
export function gitAdvice(answer: string, git: string) {
  const version = tooOld(answer);
  if (version === null) return null;
  const blocks = tooOld(answer, NEEDED_TO_DELIVER) !== null;
  const only = ' Only a project with other line ends in its checkout than in its commits needs it.';
  return { blocks, text: newerGit(version, git) + (blocks ? '' : only) };
}

/** The sentence about `git` when it is too old, else `null`. */
export function olderGit(git: string): string | null {
  try {
    const version = tooOld(
      execFileSync(git, ['--version'], {
        ...{ encoding: 'utf8', timeout: 5000, windowsHide: true, env: gitEnvironment() },
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    return version === null ? null : newerGit(version, git);
  } catch {
    // It does not even name its version.
    return null;
  }
}

/** The sentence for a call of `git` that failed. */
export const gitCure = (git: string): string =>
  olderGit(git) ?? 'Git ended with an error. Run "git fsck" in this repository to see why.';

/** The refusal of a merge that Git did not compute; `cause` is one of the fixed texts of that call. */
export const mergeRefused = ({ message }: Error, git: string) =>
  new CliRefusal(
    'git_failed',
    [`The merge of main and this branch could not be computed: ${message}.`, olderGit(git)]
      .filter((part) => part !== null)
      .join(' '),
  );

/** The refusal of the command line for one of verification; `what` stands before its code. */
export const refusedBy = ({ code }: { readonly code: string }, git: string, what: string) =>
  code === 'git_failed'
    ? new CliRefusal(code, gitCure(git))
    : new CliRefusal('verify_refused', `${what}: ${code}`);

export const isGitFailure = (error: unknown) =>
  error instanceof VerifyRefusal && error.code === 'git_failed';
