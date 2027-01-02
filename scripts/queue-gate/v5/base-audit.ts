// Read the push audit of the exact base. The trusted stage determines whether G must wait for it.

import { isRecord, parseExactJson } from './json.ts';

const AUDIT_PATH = '.github/workflows/main-audit.yml';
const AUDIT_JOB = 'main-audit';
/** The current steps that make the audit, named as in the workflow. Both change together. */
export const CURRENT_AUDIT_STEPS: readonly string[] = [
  'Determine audit scope',
  'Scan history for secrets',
  'Scan history with the general search list',
  'Prove the merge queue is the only path into main',
];
/** The pre-V1.285 step names, kept during transition so older main commits still observe green. */
export const LEGACY_AUDIT_STEPS: readonly string[] = [
  'Scan the whole history for secrets',
  'Scan the whole history with the general search list',
  'Prove the merge queue is the only path into main',
];
const AUDIT_STEP_SETS: readonly (readonly string[])[] = [CURRENT_AUDIT_STEPS, LEGACY_AUDIT_STEPS];
const ALL_AUDIT_STEP_NAMES = new Set(AUDIT_STEP_SETS.flat());
const PAGE = 100;

export type BaseAuditReason =
  | 'base_audit_missing'
  | 'base_audit_pending'
  | 'base_audit_failed'
  | 'base_audit_job'
  | 'base_audit_steps'
  | 'base_audit_unreadable';

export interface BaseAudit {
  /** Null when the audit of the base is green. */
  readonly reason: BaseAuditReason | null;
  /** The newest attempt of the one audit run, when there is one. */
  readonly run: { readonly id: number; readonly attempt: number } | null;
}

export type RepositoryApi = (
  path: string,
) => Promise<{ readonly status: number; readonly text: string }>;
type Fields = Record<string, unknown>;

/** A complete list as GitHub answers it. Anything else throws and leaves the audit unread. */
export async function listOf(api: RepositoryApi, question: string, key: string): Promise<Fields[]> {
  const answer = await api(`${question}per_page=${PAGE}`);
  const body = answer.status === 200 ? parseExactJson(answer.text) : undefined;
  const list = isRecord(body) ? body[key] : undefined;
  if (!isRecord(body) || !Array.isArray(list) || !list.every(isRecord))
    throw new Error(`GitHub answers no list of ${key}`);
  if (body.total_count !== list.length) throw new Error(`the list of ${key} is not complete`);
  return list;
}

function isAuditOf(run: Fields, base: string, repositoryId: string): boolean {
  const isOwn = (repository: unknown) =>
    isRecord(repository) && String(repository.id) === repositoryId;
  return (
    run.path === AUDIT_PATH &&
    run.event === 'push' &&
    run.head_branch === 'main' &&
    run.head_sha === base &&
    isOwn(run.repository) &&
    isOwn(run.head_repository)
  );
}

function numberOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new Error('the audit run has no number');
  return value;
}

const succeeded = (entry: Fields) => entry.status === 'completed' && entry.conclusion === 'success';

function jobReason(
  jobs: readonly Fields[],
  base: string,
  run: NonNullable<BaseAudit['run']>,
): BaseAuditReason | null {
  const [job, ...others] = jobs.filter((entry) => entry.name === AUDIT_JOB);
  if (
    job === undefined ||
    others.length > 0 ||
    job.head_sha !== base ||
    job.run_id !== run.id ||
    job.run_attempt !== run.attempt
  )
    return 'base_audit_job';
  if (job.status !== 'completed') return 'base_audit_pending';
  if (!succeeded(job)) return 'base_audit_job';
  const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
  const matchesSet = (expected: readonly string[]) => {
    const allowed = new Set(expected);
    if (
      steps.some(
        (step) =>
          typeof step.name === 'string' &&
          ALL_AUDIT_STEP_NAMES.has(step.name) &&
          !allowed.has(step.name),
      )
    )
      return false;
    return expected.every((name) => {
      const named = steps.filter((step) => step.name === name);
      return named.length === 1 && named.every(succeeded);
    });
  };
  const allDone = AUDIT_STEP_SETS.some(matchesSet);
  return allDone ? null : 'base_audit_steps';
}

async function readAudit(
  base: string,
  repositoryId: string,
  api: RepositoryApi,
): Promise<BaseAudit> {
  const runs = await listOf(api, `/actions/runs?head_sha=${base}&event=push&`, 'workflow_runs');
  const [audit, ...others] = runs.filter((entry) => isAuditOf(entry, base, repositoryId));
  if (audit === undefined) return { reason: 'base_audit_missing', run: null };
  if (others.length > 0) throw new Error('more than one run audits the base');
  // GitHub lists a run with its newest attempt.
  const run = { id: numberOf(audit.id), attempt: numberOf(audit.run_attempt) };
  if (typeof audit.status !== 'string') return { reason: 'base_audit_unreadable', run };
  if (audit.status !== 'completed') return { reason: 'base_audit_pending', run };
  if (!succeeded(audit)) {
    const failed = ['failure', 'cancelled', 'timed_out'].some(
      (value) => value === audit.conclusion,
    );
    return { reason: failed ? 'base_audit_failed' : 'base_audit_unreadable', run };
  }
  try {
    const jobs = await listOf(api, `/actions/runs/${run.id}/attempts/${run.attempt}/jobs?`, 'jobs');
    return { reason: jobReason(jobs, base, run), run };
  } catch {
    // The run list still establishes which attempt was seen.
    return { reason: 'base_audit_unreadable', run };
  }
}

/**
 * The verdict on the push audit of `base`, asked once and without waiting. A failed question is a
 * verdict of its own: an observing control must not end the run that it watches.
 */
export async function baseAudit(
  base: string,
  repositoryId: string,
  api: RepositoryApi,
): Promise<BaseAudit> {
  try {
    return await readAudit(base, repositoryId, api);
  } catch {
    return { reason: 'base_audit_unreadable', run: null };
  }
}

const WAIT_MS = 5 * 60_000;
const POLL_MS = 10_000;

export interface AuditClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const clock: AuditClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Keep the complete run and job reads within one budget, including the final confirmation. */
export function auditWindow(
  read: (signal: AbortSignal) => Promise<BaseAudit>,
  time: AuditClock = clock,
) {
  const deadline = time.now() + WAIT_MS;
  const signal = AbortSignal.timeout(WAIT_MS);
  const expired = () => signal.aborted || time.now() >= deadline;
  const unreadable: BaseAudit = { reason: 'base_audit_unreadable', run: null };
  let newest: BaseAudit['run'] = null;
  let conflictingRuns = false;
  async function confirm(): Promise<BaseAudit> {
    if (expired()) return unreadable;
    const answer = await read(signal);
    if (expired()) return unreadable;
    // A delayed response cannot undo a rerun already seen, even after a failed job lookup.
    const { run } = answer;
    if (newest && answer.reason === 'base_audit_missing') return unreadable;
    if (run && newest && run.id !== newest.id) conflictingRuns = true;
    if (conflictingRuns || (run && newest && run.attempt < newest.attempt)) return unreadable;
    if (run) newest = run;
    return answer;
  }
  async function wait(): Promise<BaseAudit> {
    let answer = await confirm();
    while (
      answer.reason === 'base_audit_missing' ||
      answer.reason === 'base_audit_pending' ||
      answer.reason === 'base_audit_unreadable'
    ) {
      const remaining = deadline - time.now();
      if (expired()) break;
      await time.sleep(Math.min(POLL_MS, remaining));
      if (expired()) break;
      answer = await confirm();
    }
    return answer;
  }
  return { wait, confirm };
}

export function baseAuditLine(
  { reason, run }: BaseAudit,
  stage: 'observing' | 'required' = 'observing',
): string {
  const judged = run === null ? '' : `; run ${run.id} attempt ${run.attempt}`;
  const label = stage === 'required' ? stage : 'observing, blocks nothing';
  return `- base audit (${label}): ${reason ?? 'green'}${judged}`;
}
