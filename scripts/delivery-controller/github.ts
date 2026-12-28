// What GitHub answers, turned into the observations of the policy. It only reads: every request is
// a plain GET, or the one GraphQL query the checked command already reads a pull request with.
//
// The preliminary decision of the pinned tool and the review records cannot be read this way. They
// are reported as `not_observed`, so a live view never reaches a submission.
//
// Threat model: every answer is untrusted text. An incomplete or malformed one about a check becomes
// `unreadable`, which authorises nothing; any other one, like a failed request, ends the reading.
import { spawnSync } from 'node:child_process';

import { HookBlocked } from '../../.githooks/lib/process.ts';
import {
  admissionOf,
  admissionRuns,
  readSubmitAnswer,
  repositoryIdOf,
  requiredRunOf,
  requiredRuns,
  requiredWorkflowEntries,
  SUBMIT_QUERY,
  submitStateText,
  type AdmissionResult,
  type SubmitState,
} from '../checked-gh.ts';
import { parseExactJson } from '../ci/exact-json.ts';
import {
  ControllerRefusal,
  preliminarySubject,
  type ControllerEvent,
  type Evidence,
  type Limits,
  type Observation,
  type Pull,
  type Result,
  type Target,
} from './model.ts';
import { readLimits } from './commands.ts';
import { isNumber } from './handoff.ts';
import type { KnownEvidence, TargetState } from './state.ts';

const HOST = 'github.com';
const BRANCH = 'main';
const AUDIT_WORKFLOW = '.github/workflows/main-audit.yml';
const LIMITS_FILE = 'temrax.steering.json';
const AUDIT_JOB = 'main-audit';
const CI_JOB = 'ci-gate';
const QUEUE_GATE_JOB = 'queue-gate';
const PAGE = 100;
const COMMIT = /^[0-9a-f]{40}$/;
const OUTPUT_BYTES = 64 * 1024 * 1024;

/** Raw answers, so that tests can stand in for GitHub with recorded ones. */
export interface Reader {
  readonly repository: string;
  /** GET of an API path. */
  get(path: string): string;
  /** GET of something that may not be there; null when GitHub says so. */
  find(path: string): string | null;
  /** The answer to SUBMIT_QUERY for one pull request. */
  pullRequest(number: number): string;
}

export function ghReader(repository: string): Reader {
  const gh = (args: readonly string[]) => {
    const result = spawnSync('gh', ['api', `--hostname=${HOST}`, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      maxBuffer: OUTPUT_BYTES,
      windowsHide: true,
    });
    const { error, status, stdout, stderr } = result;
    if (error || status === null) throw new ControllerRefusal('read_failed', 'gh could not run');
    return { status, stdout, stderr };
  };
  const find = (path: string): string | null => {
    const { status, stdout, stderr } = gh([path]);
    if (status !== 0 && stderr.includes('HTTP 404')) return null;
    if (status !== 0) throw new ControllerRefusal('read_failed', `GitHub did not answer ${path}`);
    return stdout;
  };
  const [owner, name] = repository.split('/');
  return {
    repository,
    find,
    get(path) {
      const answer = find(path);
      if (answer === null) throw new ControllerRefusal('read_failed', `GitHub has no ${path}`);
      return answer;
    },
    pullRequest(number) {
      const fields = ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
      const { status, stdout } = gh(['graphql', '-f', `query=${SUBMIT_QUERY}`, ...fields]);
      return submitStateText(status, stdout);
    },
  };
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function malformed(what: string): HookBlocked {
  return new HookBlocked(`unexpected ${what} answer`);
}

function json(answer: string, what: string): unknown {
  try {
    return parseExactJson(answer);
  } catch {
    throw malformed(what);
  }
}

function completeList(answer: string, key: string): readonly unknown[] {
  const value = json(answer, key);
  const items = field(value, key);
  if (!Array.isArray(items) || items.length >= PAGE || field(value, 'total_count') !== items.length)
    throw malformed(key);
  return items;
}

/** The repository ID and the branch that this reader observes. */
export function readTarget(reader: Reader): Target {
  const repositoryId = repositoryIdOf(reader.get(`repos/${reader.repository}`));
  return { repositoryId, ref: `refs/heads/${BRANCH}` };
}

/** The groups in the merge queue, from the branches GitHub keeps for them. */
export function queueEntries(answer: string): { pullRequest: number; entry: string }[] {
  const refs = json(answer, 'queue');
  if (!Array.isArray(refs) || refs.length >= PAGE) throw malformed('queue');
  return refs.map((item) => {
    const ref = field(item, 'ref');
    const commit = field(field(item, 'object'), 'sha');
    const number =
      typeof ref === 'string' ? /\/pr-([1-9][0-9]{0,9})-[0-9a-f]{40}$/u.exec(ref)?.[1] : undefined;
    if (!number || typeof commit !== 'string' || !COMMIT.test(commit)) throw malformed('queue');
    return { pullRequest: Number(number), entry: commit };
  });
}

/** `details` is the REST answer of a merged pull request: only it names the landed commit. */
export function pullOf(pullRequest: number, state: SubmitState, details: string | null): Pull {
  const stateNames = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' } as const;
  const name = stateNames[state.state as keyof typeof stateNames];
  if (!name) throw malformed('pull request');
  let landed: string | null = null;
  if (details !== null) {
    const value = json(details, 'pull request');
    const commit = field(value, 'merge_commit_sha');
    if (field(value, 'merged') === true && typeof commit === 'string' && COMMIT.test(commit))
      landed = commit;
  }
  return {
    pullRequest,
    state: state.base === BRANCH ? name : 'other_target',
    draft: state.isDraft,
    head: state.head,
    queued: state.queued,
    landed,
  };
}

export function tipOf(answer: string): string {
  const commit = field(field(json(answer, 'branch'), 'object'), 'sha');
  if (typeof commit !== 'string' || !COMMIT.test(commit)) throw malformed('branch');
  return commit;
}

/** The limits file as the contents answer carries it; one that cannot be read gives no limits. */
export function limitsOf(answer: string | null): Limits | null {
  if (answer === null) return null;
  try {
    const content = field(json(answer, 'contents'), 'content');
    return readLimits(Buffer.from(String(content), 'base64').toString('utf8'));
  } catch (error) {
    if (error instanceof HookBlocked || error instanceof ControllerRefusal) return null;
    throw error;
  }
}

/** Turns an unreadable answer into evidence that authorises nothing. */
function orUnreadable<Read>(
  about: Pick<Evidence, 'fact' | 'pullRequest' | 'subject'>,
  read: () => Read,
) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof HookBlocked)) throw error;
    return { ...about, run: null, attempt: 1, result: 'unreadable' as const };
  }
}

interface Run {
  readonly id: number;
  readonly attempt: number;
  readonly commit: string;
  readonly status: unknown;
  readonly conclusion: unknown;
}

/** A run as the runs answer names it: only it knows which attempt is the latest and how it ended. */
function runOf(value: unknown): Run {
  const [id, attempt] = [field(value, 'id'), field(value, 'run_attempt')];
  const commit = field(value, 'head_sha');
  if (!isNumber(id) || !isNumber(attempt) || typeof commit !== 'string')
    throw malformed('workflow_runs');
  const [status, conclusion] = [field(value, 'status'), field(value, 'conclusion')];
  return { id, attempt, commit, status, conclusion };
}

/** The mandatory job of this attempt of the run; undefined while it is not there. */
function jobIn(answer: string, name: string, run: Run) {
  const jobs = completeList(answer, 'jobs').filter((job) => field(job, 'name') === name);
  const [job] = jobs;
  if (!job) return undefined;
  const isOfRun =
    field(job, 'run_attempt') === run.attempt && field(job, 'head_sha') === run.commit;
  if (jobs.length > 1 || !isOfRun) throw malformed('jobs');
  return { status: field(job, 'status'), conclusion: field(job, 'conclusion') };
}

/**
 * The checked command's own judgement of an admission run, with two things added: a mandatory job
 * that was skipped is told apart, and green also needs the run itself to have ended well.
 */
export function admissionEvidence(
  about: Pick<Evidence, 'fact' | 'pullRequest' | 'subject'>,
  jobName: string,
  readRuns: () => string,
  judge: (runs: string, readJobs: (runId: number) => string) => AdmissionResult,
  readJobs: (runId: number) => string,
): Evidence {
  return orUnreadable(about, () => {
    const runs = readRuns();
    let judged: number | null = null;
    let jobs = '';
    const { kind } = judge(runs, (runId) => {
      judged = runId;
      jobs = readJobs(runId);
      return jobs;
    });
    const value = completeList(runs, 'workflow_runs').find((item) => field(item, 'id') === judged);
    if (!value) return { ...about, run: null, attempt: 1, result: 'missing' };
    const run = runOf(value);
    const isSkipped = jobIn(jobs, jobName, run)?.conclusion === 'skipped';
    const ended = run.conclusion === 'success' ? 'green' : 'red';
    const ofRun = run.status === 'completed' ? ended : 'pending';
    const result: Result = kind === 'green' ? ofRun : isSkipped ? 'skipped' : kind;
    return { ...about, run: run.id, attempt: run.attempt, result };
  });
}

/** The push audits among the newest runs of the branch, the newest first; null when unreadable. */
export function auditRuns(answer: string): readonly Run[] | null {
  const isAudit = (value: unknown): boolean =>
    field(value, 'event') === 'push' &&
    field(value, 'path') === AUDIT_WORKFLOW &&
    field(value, 'head_branch') === BRANCH;
  try {
    const values = field(json(answer, 'workflow_runs'), 'workflow_runs');
    if (!Array.isArray(values)) return null;
    // Every run is read before any is set aside: a malformed one may be the newest audit.
    const runs = values.map((value) => ({ value, run: runOf(value) }));
    const audits = runs.filter(({ value }) => isAudit(value)).map(({ run }) => run);
    return audits.sort((a, b) => b.id - a.id);
  } catch (error) {
    if (error instanceof HookBlocked) return null;
    throw error;
  }
}

/**
 * The audit of exactly this commit: its newest run, latest attempt, mandatory job. Null when the
 * runs say nothing beyond what is known, so that no job is read again.
 */
export function auditEvidence(
  commit: string,
  runs: readonly Run[] | null,
  readJobs: (runId: number) => string,
  known?: KnownEvidence,
): Evidence | null {
  const about = { fact: 'audit', pullRequest: null, subject: commit } as const;
  return orUnreadable(about, () => {
    const run = runs?.find((other) => other.commit === commit);
    if (known && known.run !== null) {
      const newer = run ? run.id - known.run || run.attempt - known.attempt : -1;
      if (newer < 0 || (newer === 0 && known.result === known.end)) return null;
    }
    if (!runs) throw malformed('workflow_runs');
    if (!run) return { ...about, run: null, attempt: 1, result: 'missing' };
    const job = jobIn(readJobs(run.id), AUDIT_JOB, run);
    const isRunning = [run, job ?? run].some(({ status }) => status !== 'completed');
    const isGreen = [run, job].every((ended) => ended?.conclusion === 'success');
    const ended = isGreen ? 'green' : job?.conclusion === 'skipped' ? 'skipped' : 'red';
    const result: Result = isRunning ? 'pending' : job ? ended : 'missing';
    return { ...about, run: run.id, attempt: run.attempt, result };
  });
}

/** Reads everything the open handoffs of this target need, once. */
export function observeGitHub(
  reader: Reader,
  target: Target,
  known: TargetState | undefined,
  reading: number,
): ControllerEvent[] {
  const { repository } = reader;
  const events: ControllerEvent[] = [];
  const see = (body: Observation): void =>
    void events.push({ ...body, id: `read-${reading}-${events.length + 1}`, target, reading });
  const readJobs = (runId: number): string =>
    reader.get(`repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE}`);
  const runsOf = (path: string, query: string): string =>
    reader.get(`repos/${repository}/actions/${path}?${query}&per_page=${PAGE}`);

  // The queue is read before the pull requests: an entry that ends in between then shows as merged
  // or dropped, never as an entry of nobody. The tip comes last, so it is not older than a landing.
  const groups = `repos/${repository}/git/matching-refs/heads/gh-readonly-queue/${BRANCH}/`;
  see({ type: 'queue', entries: queueEntries(reader.get(groups)) });

  const open = (known?.attempts ?? []).filter(({ status }) => status === 'active');
  const wanted = open.flatMap(({ handoff }) => [handoff.pullRequest, ...handoff.dependencies]);
  const landed = (known?.attempts ?? []).flatMap((attempt) => attempt.landed ?? []);
  const states = new Map<number, SubmitState>();
  for (const number of new Set(wanted)) {
    const state = readSubmitAnswer(reader.pullRequest(number));
    states.set(number, state);
    const details =
      state.state === 'MERGED' ? reader.get(`repos/${repository}/pulls/${number}`) : null;
    const pull = pullOf(number, state, details);
    if (pull.landed !== null) landed.push(pull.landed);
    see({ type: 'pull', pull });
  }

  const base = tipOf(reader.get(`repos/${repository}/git/ref/heads/${BRANCH}`));
  see({ type: 'tip', commit: base });
  const limits = reader.find(`repos/${repository}/contents/${LIMITS_FILE}?ref=${base}`);
  see({ type: 'limits', commit: base, limits: limitsOf(limits) });
  const newest = runsOf('workflows/main-audit.yml/runs', `event=push&branch=${BRANCH}`);
  const audits = auditRuns(newest);
  for (const commit of new Set([base, ...landed])) {
    const before = known?.evidence.find((e) => e.fact === 'audit' && e.subject === commit);
    // The base decides about the next submission, so its audit is read each time.
    const read = commit === base ? undefined : before;
    const evidence = auditEvidence(commit, audits, readJobs, read);
    if (evidence) see({ type: 'evidence', evidence });
  }

  const toAdmit = open.filter(({ handoff }) => states.get(handoff.pullRequest)?.state === 'OPEN');
  if (!toAdmit.length) return events;
  const rules = reader.get(`repos/${repository}/rules/branches/${BRANCH}?per_page=${PAGE}`);
  for (const { handoff } of toAdmit) {
    const { pullRequest, head } = handoff;
    const state = states.get(pullRequest)!;
    const submit = { number: String(pullRequest), expectedHead: head };
    const about = { pullRequest, subject: head };
    const ofHead = `event=pull_request&head_sha=${head}`;
    const ci = admissionEvidence(
      { ...about, fact: 'ci' },
      CI_JOB,
      () => runsOf('workflows/ci.yml/runs', ofHead),
      (runs, jobs) => admissionOf(admissionRuns(runs, submit, state), jobs),
      readJobs,
    );
    const queueGate = admissionEvidence(
      { ...about, fact: 'queue_gate' },
      QUEUE_GATE_JOB,
      () => runsOf('runs', ofHead),
      (runs, jobs) => {
        const entries = requiredWorkflowEntries(rules);
        const [entry] = entries;
        // Exactly one required workflow, from this repository: anything else is not the known gate.
        if (!entry || entries.length > 1 || entry.repositoryId !== target.repositoryId)
          throw malformed('rules');
        const place = { host: HOST, repository };
        return requiredRunOf(requiredRuns(runs, entry, submit, state, place), jobs);
      },
      readJobs,
    );
    see({ type: 'evidence', evidence: ci });
    see({ type: 'evidence', evidence: queueGate });
    const unseen = { pullRequest, run: null, attempt: 1, result: 'not_observed' } as const;
    see({ type: 'evidence', evidence: { ...unseen, fact: 'review', subject: head } });
    const subject = preliminarySubject(head, base, handoff.pinVersion);
    see({ type: 'evidence', evidence: { ...unseen, fact: 'preliminary', subject } });
  }
  return events;
}
