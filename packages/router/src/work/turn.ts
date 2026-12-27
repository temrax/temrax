import { relative, isAbsolute, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import type { ProviderRelease } from '@temrax/schema/config';
import { HelperFailure, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { withFolderChecks } from '@temrax/supervisor/host';
import { coversSubscription, type PersonalHostAllowance } from '../host.ts';
import { THREAD } from '../launchers/evidence.ts';
import { slugFor } from '../providers/agy-cli.ts';
import { CODEX_EFFORTS } from '../providers/codex-cli.ts';
import { RouterRefusal } from '../refusal.ts';
import { providerDataOf, releaseFor } from '../release.ts';
import { MODEL_PATTERN, type ExecutionCapabilities } from '../types.ts';
import { parseReportState } from '../verdict.ts';
import { readProfiles, type ReadProfileInput } from '../view/read-profile.ts';
import { releaseRules } from '../view/release-rules.ts';
import { carriesRawDiff } from '../view/request.ts';
import { openWorkJob, writePrivate, type Progress, type Stage } from './files.ts';
import { checkBeforeLaunch, workStop } from './stop.ts';
import { stopped, type WorkAttempt } from './stream.ts';
import { workGit, workGitExecutable, type WorkTree } from './tree.ts';

export interface WorkerInput {
  readonly tree: string;
  readonly directory: string;
  readonly scratch: string;
  readonly sessionDirectory?: string;
  readonly model: string;
  readonly effort: string;
  readonly brief: string;
  readonly conversation: string | null;
  readonly deadline: number;
  readonly signal?: AbortSignal;
  readonly profile: { readonly deny: readonly string[]; readonly denyNames: readonly string[] };
  readonly progress: (value: Progress) => void;
  readonly starting: (stage: 'login' | 'client') => void;
}

export interface WorkAdapter {
  readonly client: readonly string[];
  readonly provider: string;
  readonly execution: ExecutionCapabilities;
  run(input: WorkerInput): Promise<WorkAttempt>;
}

export interface WorkRequest extends WorkTree {
  readonly state: string;
  readonly job: string;
  readonly delivery: string;
  readonly model: string;
  readonly effort: string;
  readonly brief: string;
  readonly conversation: string | null;
  readonly personalHost: PersonalHostAllowance | null;
  readonly adapter: WorkAdapter;
  readonly maxConcurrentTurns: number;
  readonly onStart?: () => void;
  readonly security: {
    readonly providerData?: readonly ProviderRelease[];
    readonly secretPatterns: readonly string[];
    readonly exclude: readonly string[];
    readonly readProfile: ReadProfileInput;
  };
}

function admission(request: WorkRequest) {
  const { adapter, security, model, effort, conversation } = request;
  const permission = releaseFor(providerDataOf(security), adapter.provider, 'work');
  if (!permission.released)
    throw new RouterRefusal(permission.refusal, 'the project has not released work');
  const release = permission.release;
  if (release.provider !== adapter.provider || !release.sides.includes('candidate'))
    throw new RouterRefusal('provider_data_unreleased', 'the project has not released this tree');
  if (!coversSubscription(request.personalHost, adapter.provider))
    throw new RouterRefusal('subscription_not_personal', 'work needs a personal subscription');
  const execution = adapter.execution;
  if (
    (adapter.provider !== 'openai' && adapter.provider !== 'google') ||
    execution?.write !== true ||
    execution.workLocation?.kind !== 'native' ||
    execution.confirmedEnd !== true
  )
    throw new RouterRefusal('route_unsupported', 'work requires a supervised native writer');
  const rules = releaseRules(security);
  if (
    !MODEL_PATTERN.test(model) ||
    !(adapter.provider === 'google' ? slugFor(model, effort) : CODEX_EFFORTS.includes(effort)) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(request.delivery) ||
    (conversation !== null && !THREAD.test(conversation)) ||
    [model, effort, request.delivery].some(rules.secret)
  )
    throw new RouterRefusal('invalid_request', 'invalid worker identifiers');
  if (rules.secret(request.brief) || carriesRawDiff(request.brief))
    throw new RouterRefusal('request_refused', 'the brief contains withheld material');
  const profiles = readProfiles(security.readProfile, []);
  const profile = profiles.codex;
  // A live checkout cannot be filtered like a review snapshot. Never silently
  // turn a project-specific exclusion into a weaker client glob.
  if (
    !profile ||
    security.exclude.length ||
    release.exclude?.length ||
    security.secretPatterns.length
  )
    throw new RouterRefusal('route_unsupported', 'the writer cannot enforce this release');
  if (adapter.provider === 'google') {
    if (
      profiles.denyPaths.some(
        (path) =>
          !isAbsolute(path) ||
          path.trim() !== path ||
          (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(path)),
      )
    )
      throw new RouterRefusal('route_unsupported', 'the writer needs literal native deny paths');
    return { deny: profiles.denyPaths, denyNames: [] };
  }
  return profile;
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

type WorkGit = ReturnType<typeof workGit>;
type Checkpoint = Awaited<ReturnType<WorkGit['inspect']>>;

function stopReason(request: WorkRequest, attempt: WorkAttempt) {
  const cause = attempt.cause ?? workStop(request);
  if (cause) return cause;
  if (!attempt.conversation || !THREAD.test(attempt.conversation)) return 'invalid_response';
  return parseReportState(attempt.text) === null ? 'state_missing' : null;
}

async function saveChanges(
  git: WorkGit,
  start: Checkpoint,
  delivery: string,
  reason: WorkAttempt['cause'],
) {
  const unknown = { head: start.head, clean: false, findings: [] };
  if (reason === 'end_unconfirmed') return { ...unknown, cause: reason };
  let cause: string;
  if (reason) cause = reason;
  else {
    try {
      return await git.commit(start, delivery);
    } catch (error) {
      if (error instanceof UnconfirmedEnd) return { ...unknown, cause: 'end_unconfirmed' as const };
      cause = error instanceof RouterRefusal ? error.code : 'commit_refused';
    }
  }
  // The ref may already have advanced when a cancelled commit reports failure.
  try {
    return { ...(await git.status()), cause, findings: [] };
  } catch (error) {
    return { ...unknown, cause: error instanceof UnconfirmedEnd ? 'end_unconfirmed' : cause };
  }
}

function workerFailure(error: unknown, stage: Stage): WorkAttempt {
  if (error instanceof RouterRefusal) throw error;
  if (stage === 'git' || error instanceof HelperFailure)
    throw new RouterRefusal('launch_failed', 'the worker could not start');
  if (stage === 'login') {
    if (error instanceof UnconfirmedEnd) throw error;
    throw new RouterRefusal('authentication_failed', 'the subscription login check failed');
  }
  // A missing response after launch cannot prove the client ended.
  return stopped('end_unconfirmed');
}

export function runWorkTurn(request: WorkRequest) {
  return withFolderChecks(() => runTurn(request));
}

async function runTurn(request: WorkRequest) {
  const profile = admission(request);
  const state = realpathSync.native(request.state);
  let tree: string;
  try {
    tree = realpathSync.native(request.worktree);
  } catch {
    throw new RouterRefusal('worktree_invalid', 'the worktree must exist');
  }
  const executable = workGitExecutable(tree, request.git);
  if (
    contains(tree, state) ||
    contains(state, tree) ||
    contains(tree, realpathSync.native(request.common))
  )
    throw new RouterRefusal('worktree_invalid', 'job files must be outside the worktree');
  const job = openWorkJob(state, request.job, tree, request.common);
  let stage: Stage = 'git';
  let uncertain: Stage | undefined;
  let status: 'blocked' | 'finished' = 'blocked';
  try {
    request.onStart?.();
    const google = request.adapter.provider === 'google';
    const git = workGit(
      { ...request, git: executable, worktree: tree },
      job.directory,
      google ? 'antigravity' : 'codex',
    );
    const checkpoint = await git.inspect();
    const binding = job.reserve(request.maxConcurrentTurns, [
      checkpoint.branch,
      request.delivery,
      ...request.adapter.client,
      ...(google ? [request.model, request.effort, JSON.stringify(profile.deny)] : []),
    ]);
    const sessionDirectory =
      request.conversation === null ? job.directory : binding.check(request.conversation);
    writePrivate(job.directory, 'head', checkpoint.head + '\n');
    checkBeforeLaunch(request);
    let attempt: WorkAttempt;
    try {
      attempt = await request.adapter.run({
        directory: job.directory,
        sessionDirectory,
        scratch: job.scratch,
        progress: job.progress,
        tree,
        model: request.model,
        effort: request.effort,
        conversation: request.conversation,
        brief: request.brief,
        signal: request.signal,
        deadline: request.deadline,
        profile,
        starting: (next) => {
          stage = next;
        },
      });
    } catch (error) {
      attempt = workerFailure(error, stage);
    }
    if (attempt.conversation !== null && request.conversation === null) {
      try {
        if (!THREAD.test(attempt.conversation)) throw new Error();
        binding.remember(attempt.conversation, request.job);
      } catch {
        attempt = { ...attempt, conversation: null, cause: attempt.cause ?? 'invalid_response' };
      }
    }
    const reason = stopReason(request, attempt);
    if (reason !== 'end_unconfirmed') stage = 'git';
    const saved = await saveChanges(git, checkpoint, request.delivery, reason);
    if (saved.cause === 'end_unconfirmed') uncertain = stage;
    let cause = saved.cause;
    try {
      if (attempt.text !== null) writePrivate(job.directory, 'answer', attempt.text);
      if (saved.findings.length)
        writePrivate(job.directory, 'commit-findings', saved.findings.join('\n') + '\n');
    } catch {
      cause ??= 'save_failed';
    }
    status = cause === null ? 'finished' : 'blocked';
    return {
      attempt,
      cause,
      head: saved.head,
      clean: saved.clean,
      reportState: cause === null ? parseReportState(attempt.text)! : ('blocked' as const),
      directory: job.directory,
    };
  } catch (error) {
    if (error instanceof UnconfirmedEnd) {
      uncertain = stage;
      throw new RouterRefusal('end_unconfirmed', 'a preflight process needs recovery');
    }
    throw error;
  } finally {
    job.close(status, uncertain);
  }
}
