import { decodeTeamEvent } from '@temrax/schema/json-text';

export const workflowFile = '.github/workflows/temrax.yml';
export const commitId = /^[0-9a-f]{40}$/u;
export class TeamBlocked extends Error {
  readonly reason: string;
  readonly detail?: string;
  constructor(reason: string, detail?: string) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value))
    throw new TeamBlocked('state_mismatch');
  return value as Record<string, unknown>;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Bind the advertised state before using any revision in a Git command. */
export function teamEvent(env: Environment, read: () => string) {
  const event = env.GITHUB_EVENT_NAME;
  if (event !== 'pull_request' && event !== 'merge_group' && event !== 'workflow_dispatch')
    throw new TeamBlocked('event_unsupported');
  const mismatch = () => new TeamBlocked('state_mismatch');
  let payload;
  try {
    payload = record(decodeTeamEvent(read(), 25 * 1024 * 1024, mismatch, event));
  } catch {
    throw mismatch();
  }
  const commit = env.GITHUB_SHA ?? '';
  const repository = env.GITHUB_REPOSITORY ?? '';
  const manual = event === 'workflow_dispatch';
  let head: string | undefined;
  let groupBase: string | undefined;
  if (!manual) {
    const pull = event === 'pull_request';
    const item = record(payload[event]);
    if (pull ? record(item.base).ref !== 'main' : item.base_ref !== 'refs/heads/main')
      throw new TeamBlocked('target_not_main');
    // The pull event can predate the test merge. Its head must be the actual second parent.
    if (!pull) {
      if (
        item.head_sha !== commit ||
        typeof item.base_sha !== 'string' ||
        !commitId.test(item.base_sha)
      )
        throw mismatch();
      groupBase = item.base_sha;
    }
    if (pull) {
      const sha = record(item.head).sha;
      if (typeof sha !== 'string' || !commitId.test(sha)) throw new TeamBlocked('state_parents');
      head = sha;
    }
  }
  if (
    !commitId.test(commit) ||
    !/^[a-zA-Z0-9-]+\/[\w.-]+$/u.test(repository) ||
    /\/\.{1,2}$/u.test(repository)
  )
    throw mismatch();
  if (payload.repository !== undefined && record(payload.repository).full_name !== repository)
    throw mismatch();
  return {
    event,
    commit,
    repository,
    head,
    groupBase,
    manual,
    workflow: env.GITHUB_WORKFLOW_SHA ?? '',
    mainSource: env.GITHUB_WORKFLOW_REF === repository + '/' + workflowFile + '@refs/heads/main',
  } as const;
}
export type TeamEvent = ReturnType<typeof teamEvent>;
