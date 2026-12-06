// Decides whether the CI run on a pushed commit of `main` would only repeat a run that was green.
//
//   node scripts/ci/tree-check.ts
//
// Environment: GITHUB_SHA (the pushed commit, which must be the checked-out HEAD), GITHUB_REPOSITORY,
// GITHUB_TOKEN (read access), GITHUB_API_URL and GITHUB_OUTPUT (all set by GitHub Actions).
//
// A squash merge puts a new commit on `main` whose only new content is its message, when its tree
// equals the tree of the pull request head that was just green. This script answers `verified` only
// when all of these hold; every other answer, and every error, is `not verified`, which means the
// workflow runs everything:
//
//   1. exactly one pull request is associated with the pushed commit, it is merged into `main`, and
//      its merge commit is the pushed commit;
//   2. the pushed commit has one parent, and that parent is contained in the pull request head, so
//      the pull request run, which tested the head merged with the then current `main`, tested
//      the head tree itself;
//   3. the tree of the pull request head equals the tree of the pushed commit;
//   4. the pull request never changed its base (a run from before a retarget tested another
//      base), comes from a branch of this repository, and is the only pull request ever opened from
//      that branch, so every run of the pull request event on that head is a run of this pull
//      request (GitHub leaves the `pull_requests` list of such runs empty); the latest `CI`
//      workflow run of that kind on the head concluded `success`.
//
// Threat model: the external boundary is the API answer and the fetched Git objects; both are read
// exactly, and any deviation closes the path. The token only reads.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const MAIN_BRANCH = 'main';
const CI_WORKFLOW_FILE = 'ci.yml';
const FULL_SHA = /^[0-9a-f]{40}$/;
const API_TIMEOUT_MS = 20_000;
// GitHub fills the commit-to-pull-request association shortly after the merge; an empty answer is
// asked again a few times before it counts as "no pull request".
const EVENT_PAGE = 100;
const ASSOCIATION_ATTEMPTS = 3;
const ASSOCIATION_RETRY_MS = 5_000;

export interface Verdict {
  readonly verified: boolean;
  readonly reason: string;
}

/** Everything the decision reads from outside; tests replace it with invented answers. */
export interface Evidence {
  /** The pull requests GitHub associates with the commit (`commits/{sha}/pulls`), raw. */
  pullRequestsOf(sha: string): Promise<unknown>;
  /** All pull requests, open or closed, whose head is the branch `ref` of the owner (`pulls?head=`), raw. */
  pullRequestsOfBranch(owner: string, ref: string): Promise<unknown>;
  /** The events of the pull request's timeline (`issues/{number}/events`), one page, raw. */
  pullRequestEventsOf(number: number): Promise<unknown>;
  /** The `CI` runs of the pull request event on a head commit (`workflows/ci.yml/runs`), raw. */
  runsOf(headSha: string): Promise<unknown>;
  /** The parent commits of a local commit. */
  parentsOf(sha: string): string[];
  /** Makes the pull request head available locally. */
  fetchPullRequestHead(number: number, headSha: string): void;
  treeOf(sha: string): string;
  isAncestor(ancestor: string, descendant: string): boolean;
  pause(milliseconds: number): Promise<void>;
}

function notVerified(reason: string): Verdict {
  return { verified: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textAt(record: unknown, ...path: string[]): string | undefined {
  let current: unknown = record;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === 'string' ? current : undefined;
}

interface MergedPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly headBranch: string;
  /** Owner login and full name of the repository that holds the head branch. */
  readonly headOwner: string;
  readonly headRepository: string;
}

async function findMergedPullRequest(
  sha: string,
  evidence: Evidence,
): Promise<MergedPullRequest | string> {
  let answer: unknown = [];
  for (let attempt = 1; attempt <= ASSOCIATION_ATTEMPTS; attempt += 1) {
    answer = await evidence.pullRequestsOf(sha);
    if (!Array.isArray(answer) || answer.length > 0) break;
    if (attempt < ASSOCIATION_ATTEMPTS) await evidence.pause(ASSOCIATION_RETRY_MS);
  }
  if (!Array.isArray(answer)) return 'the pull request list is not a list';
  if (answer.length === 0) return 'no pull request is associated with the commit';
  if (answer.length > 1) return `${answer.length} pull requests are associated with the commit`;
  const pullRequest: unknown = answer[0];
  if (!isRecord(pullRequest)) return 'the pull request entry is not an object';
  const number = pullRequest.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1)
    return 'the pull request has no number';
  if (!isTimestamp(textAt(pullRequest, 'merged_at'))) return 'the pull request is not merged';
  if (textAt(pullRequest, 'base', 'ref') !== MAIN_BRANCH)
    return `the pull request does not target ${MAIN_BRANCH}`;
  if (textAt(pullRequest, 'merge_commit_sha') !== sha)
    return 'the merge commit of the pull request is not the pushed commit';
  const headSha = textAt(pullRequest, 'head', 'sha');
  if (headSha === undefined || !FULL_SHA.test(headSha))
    return 'the pull request head is unreadable';
  const headBranch = textAt(pullRequest, 'head', 'ref');
  const headOwner = textAt(pullRequest, 'head', 'repo', 'owner', 'login');
  const headRepository = textAt(pullRequest, 'head', 'repo', 'full_name');
  if (headBranch === undefined || headOwner === undefined || headRepository === undefined)
    return 'the pull request head branch is unreadable';
  if (headRepository !== textAt(pullRequest, 'base', 'repo', 'full_name'))
    return 'the pull request does not come from a branch of this repository';
  return { number, headSha, headBranch, headOwner, headRepository };
}

function isTimestamp(text: string | undefined): text is string {
  return text !== undefined && text !== '' && Number.isFinite(Date.parse(text));
}

/** Whether the pull request is the only one ever opened from its head branch. */
async function isOnlyPullRequestOfItsBranch(
  pullRequest: MergedPullRequest,
  evidence: Evidence,
): Promise<boolean> {
  const answer = await evidence.pullRequestsOfBranch(pullRequest.headOwner, pullRequest.headBranch);
  return (
    Array.isArray(answer) &&
    answer.length === 1 &&
    isRecord(answer[0]) &&
    answer[0].number === pullRequest.number
  );
}

/** Whether the pull request kept its base: a run before a retarget tested another base. */
async function keptItsBase(pullRequest: MergedPullRequest, evidence: Evidence): Promise<boolean> {
  const events = await evidence.pullRequestEventsOf(pullRequest.number);
  return (
    Array.isArray(events) &&
    events.length < EVENT_PAGE &&
    events.every((event) => textAt(event, 'event') !== undefined) &&
    events.every((event) => textAt(event, 'event') !== 'base_ref_changed')
  );
}

/** The verdict on the latest run of the pull request on its head commit. */
function judgeLatestRun(answer: unknown, pullRequest: MergedPullRequest): Verdict {
  const { headSha, headBranch, headRepository } = pullRequest;
  if (!isRecord(answer) || !Array.isArray(answer.workflow_runs))
    return notVerified('the run list is unreadable');
  const runs: unknown[] = answer.workflow_runs;
  if (typeof answer.total_count !== 'number' || answer.total_count !== runs.length)
    return notVerified('the run list is incomplete');
  // Every entry must say which commit and event it is of: an unreadable one could be the newest.
  if (
    runs.some((run) => {
      const sha = textAt(run, 'head_sha');
      const event = textAt(run, 'event');
      return sha === undefined || !FULL_SHA.test(sha) || event === undefined || event === '';
    })
  )
    return notVerified('a run of the list is unreadable');
  const candidates = runs.filter(
    (run) => textAt(run, 'head_sha') === headSha && textAt(run, 'event') === 'pull_request',
  );
  if (candidates.length === 0) return notVerified('no CI run of the pull request on its head');
  // Every pull request run on this commit must come from the merged pull request's branch, or the
  // latest of them could belong to another pull request.
  if (
    candidates.some(
      (run) =>
        textAt(run, 'head_branch') !== headBranch ||
        textAt(run, 'head_repository', 'full_name') !== headRepository,
    )
  )
    return notVerified('a pull request run on the head is not from the merged pull request branch');
  // A run whose start or identity cannot be read could be the newer one: no decision then.
  if (!candidates.every((run) => isTimestamp(textAt(run, 'created_at'))))
    return notVerified('a CI run on the head has no readable start time');
  const ids = candidates.map((run) => (isRecord(run) ? run.id : undefined));
  if (!ids.every((id) => Number.isSafeInteger(id)) || new Set(ids).size !== ids.length)
    return notVerified('the CI runs on the head have no distinct readable ids');
  const latest = candidates.reduce((best, run) => (startedLater(run, best) ? run : best));
  const status = textAt(latest, 'status');
  const conclusion = textAt(latest, 'conclusion');
  if (status !== 'completed' || conclusion !== 'success')
    return notVerified(`the latest CI run on the head is ${status}/${conclusion}`);
  return { verified: true, reason: 'the latest CI run on the head succeeded' };
}

function startedLater(candidate: unknown, current: unknown): boolean {
  const candidateTime = Date.parse(textAt(candidate, 'created_at') ?? '');
  const currentTime = Date.parse(textAt(current, 'created_at') ?? '');
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  return idOf(candidate) > idOf(current);
}

// Only called after every candidate's id was checked to be a distinct integer.
function idOf(run: unknown): number {
  return isRecord(run) ? (run.id as number) : 0;
}

/** Decides for the pushed commit; never throws, an error is "not verified". */
export async function checkTree(sha: string, evidence: Evidence): Promise<Verdict> {
  try {
    if (!FULL_SHA.test(sha)) return notVerified('the pushed commit is not a full SHA');
    const pullRequest = await findMergedPullRequest(sha, evidence);
    if (typeof pullRequest === 'string') return notVerified(pullRequest);
    const parents = evidence.parentsOf(sha);
    const parent = parents[0];
    if (parents.length !== 1 || parent === undefined)
      return notVerified('the pushed commit does not have exactly one parent');
    evidence.fetchPullRequestHead(pullRequest.number, pullRequest.headSha);
    if (evidence.treeOf(pullRequest.headSha) !== evidence.treeOf(sha))
      return notVerified('the tree of the pull request head differs from the pushed commit');
    if (!evidence.isAncestor(parent, pullRequest.headSha))
      return notVerified('the pull request head does not contain the previous main');
    if (!(await isOnlyPullRequestOfItsBranch(pullRequest, evidence)))
      return notVerified('the head branch has another pull request than the merged one');
    if (!(await keptItsBase(pullRequest, evidence)))
      return notVerified('the base of the pull request was changed or its events are unreadable');
    return judgeLatestRun(await evidence.runsOf(pullRequest.headSha), pullRequest);
  } catch (error) {
    return notVerified(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// ---- The real evidence: the GitHub API and the local Git ------------------------------------

export type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface Settings {
  readonly repository: string;
  readonly token: string;
  readonly apiUrl: string;
  readonly fetcher: Fetcher;
  /** Runs Git with these arguments in the checkout and returns its standard output. */
  readonly git: (args: readonly string[]) => string;
}

function gitOutput(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function liveEvidence(settings: Settings): Evidence {
  async function read(path: string): Promise<unknown> {
    const response = await settings.fetcher(
      `${settings.apiUrl}/repos/${settings.repository}${path}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${settings.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      },
    );
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
    return response.json();
  }
  return {
    pullRequestsOf: (sha) => read(`/commits/${sha}/pulls?per_page=100`),
    pullRequestsOfBranch: (owner, ref) =>
      read(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${ref}`)}&per_page=100`),
    pullRequestEventsOf: (number) => read(`/issues/${number}/events?per_page=${EVENT_PAGE}`),
    runsOf: (headSha) =>
      read(
        `/actions/workflows/${CI_WORKFLOW_FILE}/runs?head_sha=${headSha}&event=pull_request&per_page=100`,
      ),
    parentsOf: (sha) =>
      settings.git(['rev-list', '--parents', '-n', '1', sha]).trim().split(' ').slice(1),
    fetchPullRequestHead: (number, headSha) => {
      settings.git(['fetch', '--no-tags', 'origin', `refs/pull/${number}/head`]);
      if (settings.git(['rev-parse', 'FETCH_HEAD']).trim() !== headSha)
        throw new Error('the fetched pull request head is not the head GitHub named');
    },
    treeOf: (sha) => settings.git(['rev-parse', '--verify', `${sha}^{tree}`]).trim(),
    isAncestor: (ancestor, descendant) => {
      try {
        settings.git(['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
      } catch (error) {
        // Exit status 1 means "not an ancestor"; anything else is a real failure.
        if (isRecord(error) && error.status === 1) return false;
        throw error;
      }
    },
    pause: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  };
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  let verdict: Verdict;
  try {
    const sha = requiredEnvironment('GITHUB_SHA');
    const settings: Settings = {
      repository: requiredEnvironment('GITHUB_REPOSITORY'),
      token: requiredEnvironment('GITHUB_TOKEN'),
      apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
      fetcher: fetch,
      git: gitOutput,
    };
    if (gitOutput(['rev-parse', 'HEAD']).trim() !== sha)
      throw new Error('the checked-out commit is not the pushed commit');
    verdict = await checkTree(sha, liveEvidence(settings));
  } catch (error) {
    verdict = notVerified(
      `the check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  process.stdout.write(`tree-check: verified=${verdict.verified} (${verdict.reason})\n`);
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile !== undefined && outputFile !== '')
    appendFileSync(outputFile, `verified=${verdict.verified}\n`);
}

if (import.meta.main) await main();
