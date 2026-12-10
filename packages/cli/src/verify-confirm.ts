// `temrax verify confirm`: the architect's confirmation of the merge predicted for a pull request
// (stage 1b, REQ-VERIFY-024). It forms the merge of `--head` into `--base` in `--repository`,
// refuses a conflict and any changed path outside the contract's scope before anything runs, then
// plans, counts and stores a version-2 plan approval in a detached worktree of that merge, which
// it removes afterwards. The command runs in the architect's session, never the implementer's: the
// launcher only checks and publishes what it stored.
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContractHead } from '@temrax/schema/verify';
import {
  pathsOutsideScope,
  predictedMerge,
  VerifyRefusal,
  type PredictedMerge,
} from '@temrax/verify';
import type { Host } from './host.ts';
import { CliRefusal, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';

/** What a confirmation needs of its request. */
export interface ConfirmRequest {
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly head: string | null;
  readonly contract: ContractHead;
}

// A hooks folder that never exists (below this module's own file): the worktree checkout starts no
// hook of the repository.
const noHooks = join(fileURLToPath(import.meta.url), 'no-hooks');

/** At most this many paths outside the scope are named in the refusal. */
const NAMED_PATHS = 20;

/** Git in `repository` with its configuration and hooks isolated; the exit code and output. */
function git(
  executable: string,
  repository: string,
  args: readonly string[],
): Promise<{ code: number; stdout: string }> {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) environment[name] = value;
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  environment.GIT_TERMINAL_PROMPT = '0';
  return new Promise((resolve) => {
    execFile(
      executable,
      ['-C', repository, '-c', `core.hooksPath=${noHooks}`, ...args],
      { env: environment, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) =>
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1,
          stdout,
        }),
    );
  });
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
      throw new CliRefusal('verify_refused', `the predicted merge was not formed: ${error.code}`);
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
  const folder = mkdtempSync(join(parent, 'merge-'));
  rmSync(folder, { recursive: true, force: true });
  const added = await git(request.git, request.repository, [
    'worktree',
    'add',
    '--detach',
    '--quiet',
    folder,
    merge.commit,
  ]);
  if (added.code !== 0)
    throw new CliRefusal('git_failed', 'the worktree of the predicted merge was not made');
  try {
    return await run(host, { ...request, repository: folder }, merge);
  } finally {
    const removed = await git(request.git, request.repository, [
      'worktree',
      'remove',
      '--force',
      folder,
    ]);
    if (removed.code !== 0) {
      rmSync(folder, { recursive: true, force: true });
      await git(request.git, request.repository, ['worktree', 'prune']);
    }
  }
}
