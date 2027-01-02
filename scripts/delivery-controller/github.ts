// What GitHub answers, turned into the observations of the policy. It only reads: every request is
// a plain GET, or the one GraphQL query the checked command already reads a pull request with.
//
// The preliminary decision of the pinned tool and the review records cannot be read this way. They
// are reported as `not_observed`, so a live view never reaches a submission.
//
// Threat model: every answer is untrusted text. An incomplete or malformed one about a check becomes
// `unreadable`, which authorises nothing; any other one, like a failed request, ends the reading.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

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
  type Evidence,
  type Fact,
  type Limits,
  type Pull,
  type Reading,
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

type About = Pick<Evidence, 'fact' | 'pullRequest' | 'subject'>;

/**
 * An answer that cannot be read authorises nothing and keeps the run, if that was named before. A
 * run that says of a known green attempt that it ended otherwise needs no job to be contradictory.
 */
function evidenceFrom(
  about: About,
  known: KnownEvidence | undefined,
  read: (name: (run: Run) => void) => Result,
): Evidence {
  let named: Pick<Evidence, 'run' | 'attempt'> = { run: null, attempt: 1 };
  let result: Result = 'unreadable';
  const name = ({ id, attempt, status, conclusion }: Run): void => {
    named = { run: id, attempt };
    const isKnown = known?.end === 'green' && known.run === id && known.attempt === attempt;
    if (!isKnown || status !== 'completed' || conclusion === 'success') return;
    result = 'ambiguous';
    throw malformed('workflow_runs');
  };
  try {
    result = read(name);
  } catch (error) {
    if (!(error instanceof HookBlocked)) throw error;
  }
  return { ...about, ...named, result };
}

interface Run {
  readonly id: number;
  readonly attempt: number;
  readonly commit: string;
  readonly status: unknown;
  readonly conclusion: unknown;
}

/**
 * A run as the runs answer names it: only it knows which attempt is the latest and how it ended. One
 * that does not say what it belongs to is malformed, never one of something else.
 */
function runOf(value: unknown): Run {
  const [id, attempt] = [field(value, 'id'), field(value, 'run_attempt')];
  const commit = field(value, 'head_sha');
  const isBound = ['event', 'path', 'head_branch'].every(
    (key) => typeof field(value, key) === 'string',
  );
  if (!isNumber(id) || !isNumber(attempt) || !isBound) throw malformed('workflow_runs');
  if (typeof commit !== 'string' || !COMMIT.test(commit)) throw malformed('workflow_runs');
  const [status, conclusion] = [field(value, 'status'), field(value, 'conclusion')];
  return { id, attempt, commit, status, conclusion };
}

/** The mandatory job of this attempt of the run; undefined while it is not there. */
function jobIn(answer: string, name: string, run: Run) {
  const jobs = completeList(answer, 'jobs').filter((job) => field(job, 'name') === name);
  const [job] = jobs;
  if (!job) return undefined;
  const isOfRun =
    field(job, 'run_id') === run.id &&
    field(job, 'run_attempt') === run.attempt &&
    field(job, 'head_sha') === run.commit;
  if (jobs.length > 1 || !isOfRun) throw malformed('jobs');
  return { status: field(job, 'status'), conclusion: field(job, 'conclusion') };
}

/**
 * The checked command's own judgement of an admission run, with two things added: a mandatory job
 * that was skipped is told apart, and green also needs the run itself to have ended well.
 */
export function admissionEvidence(
  about: About,
  known: KnownEvidence | undefined,
  jobName: string,
  readRuns: () => string,
  judge: (runs: string, readJobs: (runId: number) => string) => AdmissionResult,
  readJobs: (runId: number) => string,
): Evidence {
  return evidenceFrom(about, known, (name) => {
    const runs = readRuns();
    let run: Run | undefined;
    let isSkipped = false;
    const { kind } = judge(runs, (runId) => {
      const values = completeList(runs, 'workflow_runs');
      run = runOf(values.find((value) => field(value, 'id') === runId));
      name(run);
      const jobs = readJobs(runId);
      isSkipped = jobIn(jobs, jobName, run)?.conclusion === 'skipped';
      return jobs;
    });
    if (!run) return 'missing';
    const ended = run.conclusion === 'success' ? 'green' : 'red';
    const ofRun = run.status === 'completed' ? ended : 'pending';
    return kind === 'green' ? ofRun : isSkipped ? 'skipped' : kind;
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
 * The audit of exactly this commit: its newest run, latest attempt, mandatory job. What is known
 * stands, and no job is read again, while the list says the same of that run as when its job gave
 * the end, or when the whole list is newer than that run. The job of the base is always read.
 */
export function auditEvidence(
  commit: string,
  runs: readonly Run[] | null,
  readJobs: (runId: number) => string,
  known?: KnownEvidence,
  isBase = false,
): Evidence {
  const about = { fact: 'audit', pullRequest: null, subject: commit } as const;
  const run = runs?.find((other) => other.commit === commit);
  const listed = `${String(run?.status)} ${String(run?.conclusion)}`;
  if (!isBase && runs?.length && known && known.run !== null) {
    const { run: id, attempt, end, ...before } = known;
    const isUnchanged = run
      ? run.id === id && run.attempt === attempt && before.listed === listed
      : runs.every((other) => other.id > id);
    if (isUnchanged) return { ...before, run: id, attempt, result: end ?? 'missing' };
  }
  const evidence = evidenceFrom(about, known, (name) => {
    if (!runs) throw malformed('workflow_runs');
    if (!run) return 'missing';
    name(run);
    const job = jobIn(readJobs(run.id), AUDIT_JOB, run);
    if (!job) return run.status === 'completed' ? 'missing' : 'pending';
    if ([run, job].some(({ status }) => status !== 'completed')) return 'pending';
    if ([run, job].every(({ conclusion }) => conclusion === 'success')) return 'green';
    return job.conclusion === 'skipped' ? 'skipped' : 'red';
  });
  return ['green', 'red', 'skipped'].includes(evidence.result) ? { ...evidence, listed } : evidence;
}

/** Reads everything the open handoffs of this target need, once. */
export function observeGitHub(
  reader: Reader,
  target: Target,
  known: TargetState | undefined,
  basedOn: number,
): Reading {
  const { repository } = reader;
  const readJobs = (runId: number): string =>
    reader.get(`repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE}`);
  const runsOf = (path: string, query: string): string =>
    reader.get(`repos/${repository}/actions/${path}?${query}&per_page=${PAGE}`);

  // The queue is read before the pull requests: an entry that ends in between then shows as merged
  // or dropped, never as an entry of nobody. The tip comes last, so it is not older than a landing.
  const groups = `repos/${repository}/git/matching-refs/heads/gh-readonly-queue/${BRANCH}/`;
  const queue = queueEntries(reader.get(groups));

  const attempts = known?.attempts ?? [];
  const open = attempts.filter(({ status, landed }) => status !== 'returned' && landed === null);
  const wanted = open.flatMap(({ handoff }) => [handoff.pullRequest, ...handoff.dependencies]);
  const landed = attempts.flatMap((attempt) => attempt.landed ?? []);
  const states = new Map<number, SubmitState>();
  const pulls: Pull[] = [];
  for (const number of new Set(wanted)) {
    const state = readSubmitAnswer(reader.pullRequest(number));
    states.set(number, state);
    const details =
      state.state === 'MERGED' ? reader.get(`repos/${repository}/pulls/${number}`) : null;
    const pull = pullOf(number, state, details);
    if (pull.landed !== null) landed.push(pull.landed);
    pulls.push(pull);
  }

  const tip = tipOf(reader.get(`repos/${repository}/git/ref/heads/${BRANCH}`));
  const limits = limitsOf(reader.find(`repos/${repository}/contents/${LIMITS_FILE}?ref=${tip}`));
  const newest = runsOf('workflows/main-audit.yml/runs', `event=push&branch=${BRANCH}`);
  const audits = auditRuns(newest);
  const before = (fact: Fact, pullRequest: number | null, subject: string) =>
    known?.evidence.find(
      (e) => e.fact === fact && e.pullRequest === pullRequest && e.subject === subject,
    );
  // The base decides about the next submission, so its job is read each time.
  const evidence = [...new Set([tip, ...landed])].map((commit) =>
    auditEvidence(commit, audits, readJobs, before('audit', null, commit), commit === tip),
  );
  // No record can be seen here. One that this controller had published would count as gone.
  const seen = { queue, pulls, tip, limits, evidence, records: [] };
  const id = `reading-${randomUUID()}`;
  const reading: Reading = { type: 'reading', id, target, basedOn, ...seen };

  const toAdmit = open.filter(({ handoff }) => states.get(handoff.pullRequest)?.state === 'OPEN');
  if (!toAdmit.length) return reading;
  const rules = reader.get(`repos/${repository}/rules/branches/${BRANCH}?per_page=${PAGE}`);
  for (const { handoff } of toAdmit) {
    const { pullRequest, head } = handoff;
    const unseen = { pullRequest, run: null, attempt: 1, result: 'not_observed' } as const;
    const subject = preliminarySubject(head, tip, handoff.pinVersion);
    evidence.push({ ...unseen, fact: 'preliminary', subject });
    // One head may be handed over twice; its checks are read once, so that they say one thing.
    if (evidence.some((e) => e.pullRequest === pullRequest && e.subject === head)) continue;
    const state = states.get(pullRequest)!;
    const submit = { number: String(pullRequest), expectedHead: head };
    const about = { pullRequest, subject: head };
    const ofHead = `event=pull_request&head_sha=${head}`;
    const ci = admissionEvidence(
      { ...about, fact: 'ci' },
      before('ci', pullRequest, head),
      CI_JOB,
      () => runsOf('workflows/ci.yml/runs', ofHead),
      (runs, jobs) => admissionOf(admissionRuns(runs, submit, state), jobs),
      readJobs,
    );
    const queueGate = admissionEvidence(
      { ...about, fact: 'queue_gate' },
      before('queue_gate', pullRequest, head),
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
    evidence.push(ci, queueGate, { ...unseen, fact: 'review', subject: head });
  }
  return reading;
}
