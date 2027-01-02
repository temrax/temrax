// What `temrax observe` and `temrax ui` say when Git cannot read the project folder.
import { execFileSync } from 'node:child_process';
import { observerProgram } from '@temrax/observer';
import { CliRefusal } from './outcome.ts';

/** `git worktree list -z` came with 2.36. An older Git cannot be read here at all. */
const READS = [2, 36] as const;
/** The version Temrax asks for: a delivery needs it, so nobody has to update twice. */
const NEEDED = '2.38';

/** The version in an answer of `git --version` that is too old to read a project, else `null`. */
export function tooOldToRead(answer: string): string | null {
  const [, version, major, minor] = /^git version ((\d+)\.(\d+)\S*)/u.exec(answer) ?? [];
  if (version === undefined) return null;
  return (Number(major) - READS[0] || Number(minor) - READS[1]) < 0 ? version : null;
}

function olderGit(repository: string): string {
  const git = observerProgram(repository, 'git');
  if (git === undefined) return '';
  try {
    const version = tooOldToRead(
      execFileSync(git, ['--version'], {
        ...{ encoding: 'utf8', timeout: 15_000, windowsHide: true },
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    return version === null
      ? ''
      : ` Temrax needs Git ${NEEDED} or newer; this is ${version} (${git}).`;
  } catch {
    // It does not even name its version.
    return '';
  }
}

/** `what` is one of the fixed sentences of this command. */
export const unreadableProject = (
  repository: string,
  what = 'Git could not read the project folder.',
) => new CliRefusal('repository_unreadable', what + olderGit(repository));
