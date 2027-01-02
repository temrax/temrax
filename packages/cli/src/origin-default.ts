import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnvironment, gitSettings, resolveCommit } from '@temrax/verify';
import { windowsGitStartDenied } from './mac-advice.ts';
import { shellWord } from './shell-word.ts';

const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export type MissingOriginKind =
  'no_commits' | 'no_origin' | 'unfetched_origin' | 'unknown_default_branch';

export interface MissingOriginDiagnosis {
  readonly kind: MissingOriginKind;
  readonly hasConfig: boolean;
  readonly hasOrigin: boolean;
  readonly branch: string | null;
}

function gitReader(repository: string, git: string, onDenied?: () => void) {
  return (...args: string[]): string => {
    const { status, stdout, error } = spawnSync(git, [...gitSettings, ...args], {
      cwd: repository,
      env: gitEnvironment(),
      windowsHide: true,
    });
    if (status === null && windowsGitStartDenied(process.platform, error)) onDenied?.();
    return status === 0 && isUtf8(stdout) ? stdout.toString('utf8').replace(/\r?\n$/u, '') : '';
  };
}

/** Resolve the exact local target of origin/HEAD without guessing a branch or fetching. */
export async function originDefault(repository: string, git: string, onDenied?: () => void) {
  const readGit = gitReader(repository, git, onDenied);
  const ref = readGit('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
  if (!ref.startsWith('refs/remotes/origin/') || /[\0\r\n]/u.test(ref)) return null;
  // A missing remote ref must not resolve to a local branch with the same spelling.
  const object = readGit('show-ref', '--verify', '--hash', ref);
  if (!COMMIT_HASH.test(object)) return null;
  const commit = await resolveCommit({ repository, git }, object);
  return commit === null ? null : { ref, commit };
}

/** Classify why a checkout has no resolvable origin default branch, using read-only Git plumbing. */
export function diagnoseMissingOrigin(
  repository: string,
  git: string,
  onDenied?: () => void,
): MissingOriginDiagnosis {
  const readGit = gitReader(repository, git, onDenied);
  const hasConfig =
    lstatSync(join(repository, 'temrax.config.json'), { throwIfNoEntry: false })?.isFile() ?? false;
  if (readGit('rev-parse', '--is-inside-work-tree') !== 'true')
    return { kind: 'unknown_default_branch', hasConfig, hasOrigin: true, branch: null };
  const rawBranch = readGit('symbolic-ref', '--quiet', '--short', 'HEAD');
  const branch = rawBranch && shellWord(rawBranch) !== null ? rawBranch : null;
  const originUrl = readGit('config', '--no-includes', '--get-all', 'remote.origin.url').trim();
  const hasOrigin = originUrl.length > 0;
  const head = readGit('rev-parse', '--verify', '--quiet', 'HEAD');
  if (!COMMIT_HASH.test(head)) return { kind: 'no_commits', hasConfig, hasOrigin, branch };
  const originRefs = readGit('for-each-ref', '--count=1', 'refs/remotes/origin').trim();
  if (!hasOrigin && originRefs.length === 0)
    return { kind: 'no_origin', hasConfig, hasOrigin: false, branch };
  if (hasOrigin && originRefs.length === 0)
    return { kind: 'unfetched_origin', hasConfig, hasOrigin: true, branch };
  return { kind: 'unknown_default_branch', hasConfig, hasOrigin, branch };
}

/** One place-specific cause and copyable next step when origin's default branch cannot be resolved. */
export function missingOriginNextStep(
  diagnosis: MissingOriginDiagnosis,
  initCommand = 'temrax init',
): { readonly cause: string; readonly next: string } {
  const quotedBranch = diagnosis.branch ? shellWord(diagnosis.branch) : null;
  const pushMain =
    quotedBranch === null
      ? 'push your branch to "origin"'
      : quotedBranch.includes('"')
        ? `push the main branch (git push -u origin ${quotedBranch})`
        : `push the main branch with "git push -u origin ${quotedBranch}"`;
  const pushDefault =
    quotedBranch === null
      ? 'push your branch to "origin"'
      : quotedBranch.includes('"')
        ? `push the default branch (git push -u origin ${quotedBranch})`
        : `push the default branch with "git push -u origin ${quotedBranch}"`;
  switch (diagnosis.kind) {
    case 'no_commits': {
      const remoteStep = diagnosis.hasOrigin
        ? `${pushMain} and run "git remote set-head origin --auto"`
        : `connect "origin" with "git remote add origin <repository-url>", ${pushMain}, and run "git remote set-head origin --auto"`;
      const initStep = diagnosis.hasConfig ? '' : `, then run "${initCommand}"`;
      return {
        cause: 'This repository has no commits yet.',
        next: `Add your project files, review "git status", make the first commit, ${remoteStep}${initStep}.`,
      };
    }
    case 'no_origin':
      return {
        cause: 'This repository has no "origin" remote.',
        next: `Connect it with "git remote add origin <repository-url>", ${pushDefault}, and run "git remote set-head origin --auto".`,
      };
    case 'unfetched_origin':
      return {
        cause: 'Git has not fetched "origin" yet.',
        next: 'Run "git fetch origin" first, then "git remote set-head origin --auto" if the default branch is still unknown.',
      };
    case 'unknown_default_branch':
      return {
        cause: 'Git has no record of the main branch of origin.',
        next: 'Run "git remote set-head origin --auto".',
      };
  }
}
