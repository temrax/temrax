// The queue entry of a group commit, for the gate inside the merge queue run (REQ-VCS-002 in part,
// REQ-VERIFY-019 in part). The run knows the group commit Q it checks and its base B; this reads
// the target's merge queue once and says whether Q is the current entry of exactly one pull request,
// and at which head. `docs/design/vcs-github.md`, "The queue entry of a group commit", is the note.
import { AdapterRefusal } from '@temrax/core/vcs';
import { entryId, QUEUE_QUERY, readQueueAnswer, type EntryState } from './answers.ts';
import {
  graphqlCall,
  adapterOptions,
  platformTarget,
  PlatformUnavailable,
  type GitHubRunner,
  type PlatformTarget,
} from './github.ts';

export interface GitHubQueueOptions {
  /** The repository at the platform, `owner/name`. */
  readonly repository: string;
  /** The platform host; `github.com` when absent. */
  readonly host?: string;
  /** The default branch the caller expects; any name GitHub reports when absent. */
  readonly target?: string;
  readonly runner: GitHubRunner;
}

/** The group commit to look up, and what an earlier read of it returned. */
export interface GroupSubject {
  /** Q, the group commit: the commit that lands. */
  readonly group: string;
  /** B, Q's expected parent: the tip of the target when the group formed. */
  readonly base: string;
  /** The entry ID and pull request head of the first read, for the read right before the result. */
  readonly expected?: { readonly entry: string; readonly head: string };
}

/** The current entry of a group commit. */
export interface GroupEntry {
  readonly entry: string;
  readonly position: number;
  readonly state: Extract<EntryState, 'AWAITING_CHECKS' | 'MERGEABLE'>;
  /** The pull request's number. */
  readonly pull: number;
  /** H, the pull request's head (`headRefOid`). */
  readonly head: string;
  readonly base: string;
  readonly group: string;
}

/** Why a group commit is no current entry: the platform drops that group; nothing is reported. */
export type StaleReason =
  'landed' | 'entry_missing' | 'base_moved' | 'entry_not_current' | 'entry_replaced' | 'head_moved';

/** Why the subject itself is wrong. */
export type RefusedReason = 'group_not_single' | 'parents_not_single' | 'base_mismatch';

export type GroupResult =
  | { readonly outcome: 'current'; readonly entry: GroupEntry }
  | { readonly outcome: 'stale'; readonly reason: StaleReason }
  | { readonly outcome: 'refused'; readonly reason: RefusedReason };

export interface GitHubQueue {
  /**
   * The entry of the target's merge queue whose group commit is `subject.group`, by the note's
   * table. Throws `invalid_input` for a malformed subject before any call, `PlatformUnavailable`
   * for a call that does not complete or fails, `invalid_record` for an answer that is not exactly
   * the expected one, `wrong_target` when the default branch is not the expected one, and
   * `queue_required` when it has no merge queue.
   */
  groupEntry(subject: GroupSubject): Promise<GroupResult>;
}

const objectId = /^[0-9a-f]{40}$/u;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function checkedSubject(subject: GroupSubject): GroupSubject {
  if (!isObject(subject)) throw new AdapterRefusal('invalid_input');
  const { group, base, expected } = subject;
  if (typeof group !== 'string' || !objectId.test(group)) throw new AdapterRefusal('invalid_input');
  if (typeof base !== 'string' || !objectId.test(base)) throw new AdapterRefusal('invalid_input');
  if (expected === undefined) return { group, base };
  if (
    !isObject(expected) ||
    typeof expected.entry !== 'string' ||
    !entryId.test(expected.entry) ||
    typeof expected.head !== 'string' ||
    !objectId.test(expected.head)
  )
    throw new AdapterRefusal('invalid_input');
  return { group, base, expected: { entry: expected.entry, head: expected.head } };
}

class GitHubQueueReader implements GitHubQueue {
  private readonly platform: PlatformTarget;
  private readonly runner: GitHubRunner;
  #target: string | undefined;

  constructor(options: GitHubQueueOptions & { host: string }) {
    this.platform = platformTarget(options);
    this.runner = options.runner;
    this.#target = this.platform.target;
  }

  async groupEntry(subject: GroupSubject): Promise<GroupResult> {
    const { group, base, expected } = checkedSubject(subject);
    const { owner, name, host } = this.platform;
    const { exit, document, failure, retryAfter } = await graphqlCall(this.runner, host, [
      '-f',
      `query=${QUEUE_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
    ]);
    if (failure === 'rate_limit')
      throw new PlatformUnavailable('GitHub rate limit reached', 'rate_limit', retryAfter);
    if (exit !== 0)
      throw new PlatformUnavailable('the GitHub queue read failed', failure, retryAfter);
    if (document === null) throw new AdapterRefusal('invalid_record');
    const { target: branch, tip, entries } = readQueueAnswer(document);
    this.#target ??= branch;
    if (branch !== this.#target) throw new AdapterRefusal('wrong_target');
    if (entries === null) throw new AdapterRefusal('queue_required');
    // The table of the note, first match wins.
    const naming = entries.filter((entry) => entry.group?.commit === group);
    if (naming.length > 1) return { outcome: 'refused', reason: 'group_not_single' };
    const [entry] = naming;
    if (entry === undefined)
      return { outcome: 'stale', reason: tip === group ? 'landed' : 'entry_missing' };
    const parents = entry.group?.parents ?? [];
    if (parents.length !== 1) return { outcome: 'refused', reason: 'parents_not_single' };
    if (parents[0] !== base || entry.base !== base)
      return { outcome: 'refused', reason: 'base_mismatch' };
    if (tip !== base) return { outcome: 'stale', reason: 'base_moved' };
    const { state } = entry;
    if ((state !== 'AWAITING_CHECKS' && state !== 'MERGEABLE') || entry.pull.state !== 'OPEN')
      return { outcome: 'stale', reason: 'entry_not_current' };
    if (expected !== undefined && expected.entry !== entry.id)
      return { outcome: 'stale', reason: 'entry_replaced' };
    if (expected !== undefined && expected.head !== entry.pull.head)
      return { outcome: 'stale', reason: 'head_moved' };
    return {
      outcome: 'current',
      entry: {
        entry: entry.id,
        position: entry.position,
        state,
        pull: entry.pull.number,
        head: entry.pull.head,
        base,
        group,
      },
    };
  }
}

/** The merge queue reader on `options.repository`; malformed names are `invalid_repository`. */
export function githubQueue(options: GitHubQueueOptions): GitHubQueue {
  return new GitHubQueueReader(adapterOptions(options));
}
