// GitHub answers in the shape that the checked command's tests record, for one repository. The
// numbers of pull requests are those of the pilot; IDs, names and the ends of commits are invented.
import { CI_WORKFLOW } from '../../checked-gh.ts';
import type { Reader } from '../../delivery-controller/github.ts';

export const REPOSITORY = 'o/r';
const REPOSITORY_ID = 1;
const API = `https://api.github.com/repos/${REPOSITORY}`;
const GATE_WORKFLOW = '.github/workflows/queue-gate.yml';

type Fields = Record<string, unknown>;

export interface Job {
  readonly name: string;
  readonly status?: string;
  readonly conclusion: string | null;
  readonly attempt?: number;
  /** When they are not those of the run that was asked about. */
  readonly run?: number;
  readonly commit?: string;
}

/** The jobs of the run with this ID for this head. */
export function jobsAnswer(id: unknown, head: string, ...jobs: readonly Job[]): string {
  return JSON.stringify({
    total_count: jobs.length,
    jobs: jobs.map((job) => ({
      name: job.name,
      status: job.status ?? 'completed',
      conclusion: job.conclusion,
      run_id: job.run ?? id,
      run_attempt: job.attempt ?? 1,
      head_sha: job.commit ?? head,
    })),
  });
}

export function runsAnswer(...runs: readonly Fields[]): string {
  return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
}

export function auditRun(commit: string, changed: Fields = {}): Fields {
  return {
    id: 300,
    event: 'push',
    path: '.github/workflows/main-audit.yml',
    head_branch: 'main',
    head_sha: commit,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    ...changed,
  };
}

function pullRequestRun(id: number, path: string, workflow: string, head: string): Fields {
  return {
    id,
    run_number: id,
    run_attempt: 1,
    event: 'pull_request',
    path,
    status: 'completed',
    conclusion: 'success',
    head_sha: head,
    head_branch: 'claude/topic',
    head_repository: { full_name: REPOSITORY },
    pull_requests: [],
    html_url: `https://github.com/${REPOSITORY}/actions/runs/${id}`,
    workflow_id: 5,
    workflow_url: `${API}/actions/${workflow}/5`,
  };
}

function submitAnswer(head: string, base: string, landed: string | null): string {
  const pullRequest = {
    id: 'PR_kwDOAbc123',
    state: landed === null ? 'OPEN' : 'MERGED',
    isDraft: false,
    headRefOid: head,
    baseRefName: 'main',
    headRefName: 'claude/topic',
    headRepository: { nameWithOwner: REPOSITORY },
    mergeQueueEntry: null,
    baseRef: { target: { oid: base, file: { object: { text: '{}', isTruncated: false } } } },
  };
  return JSON.stringify({ data: { repository: { pullRequest } } });
}

export interface RecordedWorld {
  readonly tip: string;
  readonly pulls: ReadonlyMap<number, { readonly head: string; readonly landed: string | null }>;
  /** The jobs of the queue gate run of every head. */
  readonly gateJobs: string;
  /** What is different about that run. */
  readonly gateRun?: Fields;
  /** The newest audit runs, each with its job unless nobody may ask for it. */
  readonly audits?: readonly (readonly [run: Fields, job?: Job])[];
  /** The groups in the queue: pull request and group commit. */
  readonly groups?: readonly (readonly [number, string])[];
  /** The text of the limits file at the tip; none when it is left out. */
  readonly limits?: string;
}

export const AUDIT: Job = { name: 'main-audit', conclusion: 'success' };

/** Answers only what the controller is known to ask; any other request fails the test. */
export function recordedReader({
  tip,
  pulls,
  gateJobs,
  gateRun = {},
  audits = [[auditRun(tip), AUDIT]],
  groups = [],
  limits,
}: RecordedWorld): Reader {
  const answers = new Map<string, string>([
    ['', JSON.stringify({ id: REPOSITORY_ID })],
    [
      '/git/matching-refs/heads/gh-readonly-queue/main/',
      JSON.stringify(
        groups.map(([number, sha]) => ({
          ref: `refs/heads/gh-readonly-queue/main/pr-${number}-${tip}`,
          object: { sha, type: 'commit' },
        })),
      ),
    ],
    ['/git/ref/heads/main', JSON.stringify({ ref: 'refs/heads/main', object: { sha: tip } })],
    [
      '/rules/branches/main?per_page=100',
      JSON.stringify([
        {
          type: 'workflows',
          parameters: {
            workflows: [
              { path: GATE_WORKFLOW, repository_id: REPOSITORY_ID, ref: 'refs/heads/main' },
            ],
          },
        },
      ]),
    ],
    ['/actions/runs/200/jobs?filter=latest&per_page=100', gateJobs],
    [
      '/actions/workflows/main-audit.yml/runs?event=push&branch=main&per_page=100',
      // There are always more than one page of them.
      JSON.stringify({ total_count: 700, workflow_runs: audits.map(([run]) => run) }),
    ],
  ]);
  const jobsOf = (id: unknown, head: string, job: Job) =>
    answers.set(`/actions/runs/${id}/jobs?filter=latest&per_page=100`, jobsAnswer(id, head, job));
  for (const [run, job] of audits) if (job) jobsOf(run.id, String(run.head_sha), job);
  for (const [number, { head, landed }] of pulls) {
    const ofHead = `event=pull_request&head_sha=${head}&per_page=100`;
    const ci = pullRequestRun(100, CI_WORKFLOW, 'workflows', head);
    const gate = {
      ...pullRequestRun(200, GATE_WORKFLOW, 'required_workflows', head),
      ...gateRun,
    };
    if (landed === null) jobsOf(100, head, { name: 'ci-gate', conclusion: 'success' });
    answers.set(`/actions/workflows/ci.yml/runs?${ofHead}`, runsAnswer(ci));
    answers.set(`/actions/runs?${ofHead}`, runsAnswer(ci, gate));
    answers.set(`/pulls/${number}`, JSON.stringify({ merged: true, merge_commit_sha: landed }));
  }
  return {
    repository: REPOSITORY,
    get(path) {
      const answer = answers.get(path.replace(`repos/${REPOSITORY}`, ''));
      if (answer === undefined) throw new Error(`unexpected request ${path}`);
      return answer;
    },
    find(path) {
      if (path !== `repos/${REPOSITORY}/contents/temrax.steering.json?ref=${tip}`)
        throw new Error(`unexpected request ${path}`);
      if (limits === undefined) return null;
      const content = Buffer.from(limits).toString('base64');
      return JSON.stringify({ type: 'file', encoding: 'base64', content: `${content}\n` });
    },
    pullRequest(number) {
      const pull = pulls.get(number);
      if (!pull) throw new Error(`unexpected pull request ${number}`);
      return submitAnswer(pull.head, tip, pull.landed);
    },
  };
}
