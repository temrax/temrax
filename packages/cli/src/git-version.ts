// What a user hears when a call of Git failed. Temrax works with an older Git until a project needs a
// command that it does not have, so a version alone refuses nothing here. `temrax doctor` says the
// same sentence before that.
import { execFileSync } from 'node:child_process';
import type { ConfigIssue } from '@temrax/schema/config';
import { gitEnvironment, VerifyRefusal } from '@temrax/verify';
import { lockedFileCure } from './locked-file.ts';
import { clientAdvice, type ClientHost } from './mac-advice.ts';
import { CliRefusal } from './outcome.ts';
import { projectOwnerAdvice } from './project-owner.ts';

/** `git --attr-source` came with it. A checkout with other line ends than its commit needs it. */
const TO_VERIFY = [2, 41] as const;
/** `git merge-tree --write-tree` came with it. No delivery lands without it. */
const TO_DELIVER = [2, 38] as const;
type Needed = readonly [number, number];

/** The version in an answer of `git --version` that is older than the needed one, else `null`. */
export function tooOld(answer: string, needed: Needed): string | null {
  const [, version, major, minor] = /^git version ((\d+)\.(\d+)\S*)/u.exec(answer) ?? [];
  if (version === undefined) return null;
  const difference = Number(major) - needed[0] || Number(minor) - needed[1];
  return difference < 0 ? version : null;
}

/**
 * The sentence about `git` when its answer names a version that is too old, else `null`. It names the
 * file as well: a second Git beside it changes nothing.
 */
function older(answer: string, git: string, needed: Needed): string | null {
  const version = tooOld(answer, needed);
  if (version === null) return null;
  const way = process.platform === 'linux' ? ' Ubuntu gets one from ppa:git-core/ppa.' : '';
  return `Temrax needs Git ${needed.join('.')} or newer; this is ${version} (${git}).${way}`;
}

/** What `temrax doctor` says of the version that Git answered, and whether it blocks. */
export function gitAdvice(answer: string, git: string) {
  const text = older(answer, git, TO_DELIVER);
  if (text !== null) return { blocks: true, text };
  const some = older(answer, git, TO_VERIFY);
  if (some === null) return null;
  const only = ' Only a project with other line ends in its checkout than in its commits needs it.';
  return { blocks: false, text: some + only };
}

function answerOf(git: string): string {
  try {
    return execFileSync(git, ['--version'], {
      ...{ encoding: 'utf8', timeout: 5000, windowsHide: true, env: gitEnvironment() },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    // It does not even name its version.
    return '';
  }
}

/** The sentence for a call of `git` that failed. */
export const gitCure = (git: string, repository?: string): string =>
  older(answerOf(git), git, TO_VERIFY) ??
  (repository
    ? (projectOwnerAdvice({ git, repository }) ?? lockedFileCure(repository, { git }))
    : null) ??
  'Git ended with an error. Run "git fsck" in this repository to see why.';

/** The refusal of a merge that Git did not compute. Its message is one of the fixed texts of that call. */
export const mergeRefused = (
  { message }: Error,
  git: string,
  host: ClientHost = { platform: process.platform, environment: process.env },
) => {
  if (message === 'Git could not merge base and head') {
    const advice = clientAdvice(host);
    if (advice) return new CliRefusal('git_failed', advice);
  }
  return new CliRefusal(
    'git_failed',
    [
      `The merge of main and this branch could not be computed: ${message}.`,
      older(answerOf(git), git, TO_DELIVER),
    ]
      .filter((part) => part !== null)
      .join(' '),
  );
};

/** The refusal of the command line for one of verification; `what` stands before its code. */
export const refusedBy = (
  { code, issue }: { readonly code: string; readonly issue?: ConfigIssue },
  git: string,
  what: string,
  repository?: string,
) =>
  code === 'git_failed'
    ? new CliRefusal(code, gitCure(git, repository))
    : new CliRefusal('verify_refused', `${what}: ${code}`, issue);

export const isGitFailure = (error: unknown) =>
  error instanceof VerifyRefusal && error.code === 'git_failed';
