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
  type EventBody,
  type Evidence,
  type Limits,
  type Pull,
  type Result,
  type Target,
} from './model.ts';
import { readLimits } from './commands.ts';
import type { TargetState } from './state.ts';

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
function orUnreadable(
  about: Pick<Evidence, 'fact' | 'pullRequest' | 'subject'>,
  read: () => Evidence,
) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof HookBlocked)) throw error;
    return { ...about, run: null, attempt: 1, result: 'unreadable' as const };
  }
}

/** The judged job of a run in its latest attempt, as the jobs answer names it. */
function jobIn(answer: string, name: string) {
  const jobs = completeList(answer, 'jobs').filter((job) => field(job, 'name') === name);
  if (jobs.length > 1) throw malformed('jobs');
  const attempt = field(jobs[0], 'run_attempt') ?? 1;
  if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt)) throw malformed('jobs');
  return {
    found: jobs.length === 1,
    attempt,
    status: field(jobs[0], 'status'),
    conclusion: field(jobs[0], 'conclusion'),
  };
}

/**
 * The checked command's own judgement of an admission run, with one thing told apart that it reports
 * as red or pending: a mandatory job that was skipped.
 */
export function admissionEvidence(
  about: Pick<Evidence, 'fact' | 'pullRequest' | 'subject'>,
  jobName: string,
  judge: (readJobs: (runId: number) => string) => AdmissionResult,
  readJobs: (runId: number) => string,
): Evidence {
  return orUnreadable(about, () => {
    let run: number | null = null;
    let jobs = '';
    const { kind } = judge((runId) => {
      run = runId;
      jobs = readJobs(runId);
      return jobs;
    });
    if (run === null) return { ...about, run, attempt: 1, result: 'missing' };
    const { attempt, conclusion } = jobIn(jobs, jobName);
    const result: Result = kind !== 'green' && conclusion === 'skipped' ? 'skipped' : kind;
    return { ...about, run, attempt, result };
  });
}

/** The push audit of exactly this commit: its newest run, latest attempt, mandatory job. */
export function auditEvidence(
  commit: string,
  runsAnswer: string,
  readJobs: (runId: number) => string,
): Evidence {
  const about = { fact: 'audit', pullRequest: null, subject: commit } as const;
  return orUnreadable(about, () => {
    const ids = completeList(runsAnswer, 'workflow_runs').map((run) => {
      const id = field(run, 'id');
      if (
        typeof id !== 'number' ||
        !Number.isSafeInteger(id) ||
        typeof field(run, 'head_sha') !== 'string'
      )
        throw malformed('workflow_runs');
      const isAudit =
        field(run, 'event') === 'push' &&
        field(run, 'path') === AUDIT_WORKFLOW &&
        field(run, 'head_branch') === BRANCH &&
        field(run, 'head_sha') === commit;
      return isAudit ? id : 0;
    });
    const run = Math.max(0, ...ids);
    if (run === 0) return { ...about, run: null, attempt: 1, result: 'missing' };
    const { found, attempt, status, conclusion } = jobIn(readJobs(run), AUDIT_JOB);
    const ended = conclusion === 'success' ? 'green' : conclusion === 'skipped' ? 'skipped' : 'red';
    const result: Result = !found ? 'missing' : status === 'completed' ? ended : 'pending';
    return { ...about, run, attempt, result };
  });
}

/** Reads everything the open handoffs of this target need, once. */
export function observeGitHub(
  reader: Reader,
  target: Target,
  known: TargetState | undefined,
  reading: string,
): ControllerEvent[] {
  const { repository } = reader;
  const events: ControllerEvent[] = [];
  const see = (body: EventBody): void =>
    void events.push({ ...body, id: `${reading}-${events.length + 1}`, target });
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
  const isAudited = (commit: string): boolean =>
    known?.evidence.some((e) => e.subject === commit && e.result === 'green') ?? false;
  const landed = (known?.attempts ?? [])
    .flatMap((attempt) => attempt.landed ?? [])
    .filter((commit) => !isAudited(commit));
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
  for (const commit of new Set([base, ...landed])) {
    const runs = runsOf('workflows/main-audit.yml/runs', `event=push&head_sha=${commit}`);
    see({ type: 'evidence', evidence: auditEvidence(commit, runs, readJobs) });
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
      (jobs) =>
        admissionOf(admissionRuns(runsOf('workflows/ci.yml/runs', ofHead), submit, state), jobs),
      readJobs,
    );
    const queueGate = admissionEvidence(
      { ...about, fact: 'queue_gate' },
      QUEUE_GATE_JOB,
      (jobs) => {
        const entries = requiredWorkflowEntries(rules);
        const [entry] = entries;
        // Exactly one required workflow, from this repository: anything else is not the known gate.
        if (!entry || entries.length > 1 || entry.repositoryId !== target.repositoryId)
          throw malformed('rules');
        const place = { host: HOST, repository };
        return requiredRunOf(
          requiredRuns(runsOf('runs', ofHead), entry, submit, state, place),
          jobs,
        );
      },
      readJobs,
    );
    see({ type: 'evidence', evidence: ci });
    see({ type: 'evidence', evidence: queueGate });
    const unseen = { pullRequest, run: null, attempt: 1, result: 'not_observed' } as const;
    see({ type: 'evidence', evidence: { ...unseen, fact: 'review', subject: head } });
    const subject = preliminarySubject(head, base);
    see({ type: 'evidence', evidence: { ...unseen, fact: 'preliminary', subject } });
  }
  return events;
}
