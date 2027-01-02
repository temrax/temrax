// `temrax verify confirm`: the architect's confirmation of the merge predicted for a pull request
// (stage 1b, REQ-VERIFY-024). It forms the merge of `--head` into `--base` in `--repository`,
// refuses a conflict and any changed path outside the contract's scope before anything runs, then
// plans, counts and stores a bound plan approval in a detached worktree of that merge, which
// it removes afterwards. The command runs in the architect's session, never the implementer's: the
// launcher only checks and publishes what it stored.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { whileChanging } from '@temrax/core';
import type { ContractHead } from '@temrax/schema/verify';
import {
  checkSubmodules,
  gitEnvironment,
  gitSettings,
  pathsOutsideScope,
  predictedMerge,
  withBusyRead,
  symlinkSetting,
  VerifyRefusal,
  type GitRepository,
  type PredictedMerge,
} from '@temrax/verify';
import { recoverCheckouts } from '@temrax/vcs-github';
import { forgetMaker, newCheckout } from './gate-checkouts.ts';
import { refusedBy } from './git-version.ts';
import type { Host } from './host.ts';
import { CliRefusal, lockedProjectFileAdvice, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';

/** What a confirmation needs of its request. */
export interface ConfirmRequest {
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly head: string | null;
  readonly contract: ContractHead;
}

/** At most this many paths outside the scope are named in the refusal. */
const NAMED_PATHS = 20;

/**
 * Git in `repository` as verification runs it (no user or system configuration, hooks, replace
 * objects, grafts or transport; `@temrax/verify`'s environment and settings); the exit code and
 * output. It only adds, writes and removes worktrees here.
 */
function git(
  executable: string,
  repository: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string }> {
  const start = (resolve: (answer: { code: number; stdout: string }) => void) =>
    execFile(
      executable,
      ['-C', repository, ...gitSettings, ...args],
      { env: gitEnvironment(), windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) =>
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1,
          stdout,
        }),
    );
  return whileChanging(() => new Promise(start));
}

/**
 * Confirms the merge predicted for the request's head: forms it, checks the contract's scope, and
 * runs `run` for a checkout of it. The worktree is removed whatever `run` answers.
 */
export async function confirm<R extends ConfirmRequest>(
  host: Host,
  request: R,
  run: (host: Host, request: R, merge: PredictedMerge) => Promise<ExitCode>,
): Promise<ExitCode> {
  const target = { repository: request.repository, git: request.git };
  let merge: PredictedMerge | null;
  let outside: string[];
  try {
    merge = await predictedMerge(target, request.base, request.head!);
    outside = merge === null ? [] : await pathsOutsideScope(target, merge, request.contract);
  } catch (error) {
    if (error instanceof VerifyRefusal)
      throw refusedBy(error, target.git, 'the predicted merge was not formed');
    throw error;
  }
  if (merge === null)
    throw new CliRefusal('merge_conflict', 'the head does not merge cleanly into the base');
  if (outside.length > 0)
    throw new CliRefusal(
      'contract_scope',
      `changed paths outside the contract's scope: ${outside.slice(0, NAMED_PATHS).join(', ')}`,
    );
  const parent = join(placesOf(host.home).state, 'verify', 'confirm');
  mkdirSync(parent, { recursive: true });
  const folder = newCheckout(parent, 'merge');
  try {
    await recoverCheckouts(target, parent);
    rmSync(folder, { recursive: true, force: true });
    if (!(await addWorktree(target, folder, merge.commit))) {
      await removeWorktree(request.git, request.repository, folder, adminFolder(folder));
      throw new CliRefusal('git_failed', 'the worktree of the predicted merge was not made');
    }
    const admin = adminFolder(folder);
    try {
      const {
        value: { issue },
        busy,
      } = await withBusyRead(() =>
        checkSubmodules(target, merge.commit, request.base, {
          output: folder,
        }),
      );
      if (issue) {
        const locked = busy.submodule ?? busy.tree;
        throw new CliRefusal(
          'unsupported_submodule',
          locked === undefined ? issue.hint : lockedProjectFileAdvice(locked, 'verify confirm'),
        );
      }
      return await run(
        host,
        { ...request, repository: folder, moduleSource: target.repository },
        merge,
      );
    } finally {
      if (!(await removeWorktree(request.git, request.repository, folder, admin)))
        // eslint-disable-next-line no-unsafe-finally
        throw new CliRefusal('git_failed', 'the worktree of the predicted merge was not removed');
    }
  } finally {
    if (!existsSync(folder)) forgetMaker(folder);
  }
}

/** Adds a detached worktree whose links are what a check of this very folder expects. */
async function addWorktree(
  target: GitRepository,
  folder: string,
  commit: string,
): Promise<boolean> {
  const args = ['worktree', 'add', '--detach', '--no-checkout', '--quiet', folder, commit];
  if ((await git(target.git, target.repository, args)).code !== 0) return false;
  const links = await symlinkSetting({ repository: folder, git: target.git }).catch(() => null);
  if (links === null) return false;
  const write = [...links, 'reset', '--hard', '--no-recurse-submodules', '--quiet'];
  return (await git(target.git, folder, write)).code === 0;
}

/** The worktree's administrative folder in the repository, as its `.git` file names it. */
function adminFolder(folder: string): string | null {
  try {
    const named = /^gitdir: (.+?)\r?\n?$/u.exec(readFileSync(join(folder, '.git'), 'utf8'));
    return named !== null && isAbsolute(named[1]!) ? named[1]! : null;
  } catch {
    return null;
  }
}

/**
 * Ask Git to remove this worktree even if locked. On failure retry for this path alone
 * after removing the folder. Return true only when both the checkout and its registration
 * are gone.
 */
async function removeWorktree(
  executable: string,
  repository: string,
  folder: string,
  admin: string | null,
): Promise<boolean> {
  const remove = ['worktree', 'remove', '--force', '--force', folder];
  const removed = await git(executable, repository, remove);
  if (removed.code !== 0 || existsSync(folder) || (admin !== null && existsSync(admin))) {
    rmSync(folder, { recursive: true, force: true });
    await git(executable, repository, remove);
  }
  return admin !== null && !existsSync(folder) && !existsSync(admin);
}
