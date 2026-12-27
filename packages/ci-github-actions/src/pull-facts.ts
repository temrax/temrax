// Read-only projection for observation. The only arguments from the caller are the repository,
// pull request number and expected landing. Neither a journal nor a delivery name enters this port.
import { CiRefusal } from '@temrax/core/ci';
import type { GhRunner } from '@temrax/core';
import {
  answerLimit,
  count,
  forms,
  githubCall,
  isObject,
  object,
  pageSize,
  readAnswer,
  readPage,
  readRun,
  repositoryApi,
  text,
} from './github.ts';

const timelineQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      number createdAt isDraft mergedAt headRefOid mergeCommit { oid }
      timelineItems(first: 100, itemTypes: [
        READY_FOR_REVIEW_EVENT CONVERT_TO_DRAFT_EVENT
        ADDED_TO_MERGE_QUEUE_EVENT REMOVED_FROM_MERGE_QUEUE_EVENT
      ]) {
        pageInfo { hasNextPage }
        nodes {
          kind: __typename
          ... on ReadyForReviewEvent { createdAt }
          ... on ConvertToDraftEvent { createdAt }
          ... on AddedToMergeQueueEvent { createdAt }
          ... on RemovedFromMergeQueueEvent { createdAt reason }
        }
      }
    }
  }
}`;

export interface PullTarget {
  readonly host?: string;
  readonly repository: string;
  readonly pullRequest: number;
  readonly commit: string;
}

const invalid = () => new CiRefusal('invalid_response');

// The timeline is chronological. A removal closes only its own entry. The one entry still open
// at merge belongs to the landed group, and GitHub closes it with the reason "merged". A return to
// draft cancels an earlier ready time.
function transitions(nodes: unknown, opened: string, merged: string) {
  if (!Array.isArray(nodes) || nodes.length > pageSize) throw invalid();
  const queue: { entered: string; removed: string | null }[] = [];
  let entered: string | null = null;
  let ready: string | null = null;
  let previous = opened;
  for (const node of nodes) {
    if (!isObject(node)) throw invalid();
    const at = time(node, 'createdAt');
    if (at < previous || at > merged) throw invalid();
    previous = at;
    switch (node.kind) {
      case 'ReadyForReviewEvent':
        ready = at;
        break;
      case 'ConvertToDraftEvent':
        ready = null;
        break;
      case 'AddedToMergeQueueEvent':
        if (entered !== null) throw invalid();
        entered = at;
        break;
      case 'RemovedFromMergeQueueEvent':
        if (entered === null) throw invalid();
        if (node.reason === 'merged') break;
        queue.push({ entered, removed: at });
        entered = null;
        break;
      default:
        throw invalid();
    }
  }
  if (entered !== null) queue.push({ entered, removed: null });
  return { ready, queue };
}

// Both platform APIs give UTC seconds. Reject a date that JavaScript would silently normalize.
function time(value: Record<string, unknown>, key: string): string {
  const at = text(value, key, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
  const date = new Date(at);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== at.replace('Z', '.000Z'))
    throw invalid();
  return at;
}

export async function readPullTimeline(target: PullTarget, runner: GhRunner) {
  const { repository, pullRequest, commit } = target;
  if (
    typeof repository !== 'string' ||
    !forms.repository.test(repository) ||
    typeof commit !== 'string' ||
    !forms.commit.test(commit) ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest < 1 ||
    pullRequest > 2_147_483_647
  )
    throw new CiRefusal('invalid_request');
  const [owner, name] = repository.split('/');
  const bytes = await githubCall(
    runner,
    [
      'api',
      'graphql',
      '--hostname',
      target.host ?? 'github.com',
      '-f',
      `query=${timelineQuery}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${pullRequest}`,
    ],
    null,
    answerLimit,
  );
  const answer = readAnswer(bytes);
  if (Object.hasOwn(answer, 'errors')) throw invalid();
  const repo = object(object(answer, 'data'), 'repository');
  const pull = object(repo, 'pullRequest');
  const timeline = object(pull, 'timelineItems');
  if (
    text(repo, 'nameWithOwner', forms.repository).toLowerCase() !== repository.toLowerCase() ||
    count(pull, 'number', 1) !== pullRequest ||
    object(pull, 'mergeCommit').oid !== commit ||
    typeof pull.isDraft !== 'boolean' ||
    object(timeline, 'pageInfo').hasNextPage !== false
  )
    throw invalid();
  const opened = time(pull, 'createdAt');
  const merged = time(pull, 'mergedAt');
  if (merged < opened) throw invalid();
  const { ready, queue } = transitions(timeline.nodes, opened, merged);
  return {
    head: text(pull, 'headRefOid', forms.commit),
    opened,
    merged,
    ready: pull.isDraft ? null : ready,
    queue,
  };
}

// A missing or unreadable pull request link affects only this run.
function namesPull(links: unknown, number: number): boolean {
  if (!Array.isArray(links)) return false;
  return links.some((link) => {
    try {
      return isObject(link) && count(link, 'number', 1) === number;
    } catch (error) {
      if (error instanceof CiRefusal && error.code === 'invalid_response') return false;
      throw error;
    }
  });
}

/**
 * The end of a run is the end of its last job. The listing holds only the last update. Without a
 * complete answer the run keeps that estimate.
 */
async function lastJobEnd(
  { get }: ReturnType<typeof repositoryApi>,
  run: { readonly id: string; readonly attempt: string },
): Promise<string | null> {
  try {
    const document = await get(
      `/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=${pageSize}`,
    );
    const ends = readPage(document, 'jobs', (value) => {
      if (!isObject(value) || String(count(value, 'run_id', 1)) !== run.id) throw invalid();
      return value.conclusion === 'skipped' ? null : time(value, 'completed_at');
    });
    return (
      ends
        .filter((end) => end !== null)
        .sort()
        .at(-1) ?? null
    );
  } catch (error) {
    if (error instanceof CiRefusal) return null;
    throw error;
  }
}

/** One complete listing of the last attempt of each workflow at the specified head. */
export async function readPullRunTimes(
  target: PullTarget,
  runner: GhRunner,
  subject:
    | {
        readonly event: 'pull_request';
        readonly head: string;
        /** The life of the pull request. A run names no pull request once it is merged. */
        readonly during?: { readonly opened: string; readonly merged: string };
      }
    | { readonly event: 'merge_group' },
) {
  const { repository, pullRequest } = target;
  const { event } = subject;
  const head = subject.event === 'pull_request' ? subject.head : target.commit;
  if (
    (event !== 'pull_request' && event !== 'merge_group') ||
    typeof head !== 'string' ||
    !forms.commit.test(head)
  )
    throw new CiRefusal('invalid_request');
  const during = subject.event === 'pull_request' ? subject.during : undefined;
  const api = repositoryApi(repository, runner, target.host ?? 'github.com');
  const document = await api.get(
    `/actions/runs?event=${event}&head_sha=${head}&per_page=${pageSize}`,
  );
  const seen = new Set<string>();
  const listed = readPage(document, 'workflow_runs', (value) => {
    const run = readRun(value);
    if (
      !isObject(value) ||
      run.repository.toLowerCase() !== repository.toLowerCase() ||
      run.event !== event ||
      run.head !== head ||
      seen.has(run.id)
    )
      throw invalid();
    seen.add(run.id);
    const identity = { id: run.id, attempt: String(run.attempt) };
    // A group run has no pull request list. Its binding is the landed commit itself.
    if (event === 'pull_request' && !namesPull(value.pull_requests, pullRequest)) {
      // The head is checked above. A pull request with the same head had its runs in its own time.
      const unnamed = Array.isArray(value.pull_requests) && value.pull_requests.length === 0;
      const start =
        during && unnamed && value.run_started_at != null ? time(value, 'run_started_at') : null;
      if (start === null || start < during!.opened || start > during!.merged)
        return { ...identity, unbound: true };
    }
    const complete = run.status === 'completed' && run.conclusion !== 'skipped';
    return {
      ...identity,
      start: complete && value.run_started_at !== null ? time(value, 'run_started_at') : null,
      // A last update alone cannot establish when the attempt completed.
      completedAt: complete && value.completed_at != null ? time(value, 'completed_at') : null,
      updatedAt: complete && value.updated_at != null ? time(value, 'updated_at') : null,
    };
  });
  const runs: typeof listed = [];
  for (const run of listed) {
    const open = !('unbound' in run) && run.start !== null && run.completedAt === null;
    const end = open ? await lastJobEnd(api, run) : null;
    runs.push(open && end !== null && end >= run.start! ? { ...run, completedAt: end } : run);
  }
  return runs;
}
