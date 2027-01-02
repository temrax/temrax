// The GraphQL texts of the GitHub adapter and the exact readers of their answers. An answer is read
// field by field: every object must hold exactly the fields asked for, a missing, foreign,
// duplicated or malformed field refuses, and nothing of an answer is used before it passed its
// reader. `docs/design/vcs-github.md` is the note.
import type { GhFailure } from '@temrax/core';
import {
  AdapterRefusal,
  type BranchDemand,
  type CommitShape,
  isAppAccount,
  isVcsAccount,
  type MergeMethod,
  type MergeRequest,
} from '@temrax/core/vcs';
import { decodeJsonText } from '@temrax/schema/json-text';

/** A platform call that did not complete or failed in a way no answer names. */
export class PlatformUnavailable extends Error {
  override readonly name = 'PlatformUnavailable';
  readonly failure?: GhFailure;
  readonly retryAfter?: string;
  readonly afterWrite?: boolean;
  constructor(message: string, failure?: GhFailure, retryAfter?: string, afterWrite?: boolean) {
    super(message);
    if (failure !== undefined) this.failure = failure;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (afterWrite !== undefined) this.afterWrite = afterWrite;
  }
}

export const ACCOUNT_QUERY = 'query { viewer { login } }';

export function readAccountAnswer(document: Json, appSlug?: string): string {
  const data = nested(exactly(document, 'data'), 'data');
  const viewer = nested(exactly(data, 'viewer'), 'viewer');
  const { login } = exactly(viewer, 'login');
  if (appSlug === undefined) {
    if (isVcsAccount(login)) return login;
  } else if (isAppAccount(login, appSlug)) return login;
  throw invalid();
}

/** The default branch and its tip, before a pull request is known. */
export const DEFAULT_BRANCH_QUERY =
  'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ' +
  'nameWithOwner defaultBranchRef { name target { oid } } } }';

/**
 * The pull read: the pull request, the name of the default branch and whether that branch has a
 * merge queue. Without a branch name GitHub answers the queue of the default branch.
 */
export const READ_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { ' +
  'repository(owner: $owner, name: $name) { defaultBranchRef { name } mergeQueue { id } ' +
  'pullRequest(number: $number) { id number state isDraft headRefOid baseRefName baseRefOid ' +
  'baseRef { target { oid } } mergeCommit { oid parents(first: 2) { nodes { oid } } } ' +
  'mergeQueueEntry { id } } } }';

/**
 * The options of a classic protection that ask for something before an update. Each other option only
 * refines one of these or concerns a forced push, a deletion or the creation of a branch.
 */
const CLASSIC_LIMITS = [
  'requiresApprovingReviews',
  'requiresStatusChecks',
  'requiresCommitSignatures',
  'requiresLinearHistory',
  'requiresConversationResolution',
  'requiresDeployments',
  'restrictsPushes',
  'lockBranch',
] as const;
/** What a classic protection says about its limits. */
const CLASSIC_DETAILS = [
  'requiredApprovingReviewCount',
  'requiresCodeOwnerReviews',
  'requiredStatusCheckContexts',
] as const;
/** The rules that an update from the checked base, never a forced one, cannot break. */
const HARMLESS_RULES: ReadonlySet<string> = new Set(['CREATION', 'DELETION', 'NON_FAST_FORWARD']);

/** The default branch with every rule that applies to it, the inherited ones included. */
const defaultBranch =
  'squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed ' +
  `defaultBranchRef { name target { oid } branchProtectionRule { ${[...CLASSIC_LIMITS, ...CLASSIC_DETAILS].join(' ')} } ` +
  'refUpdateRule { __typename } rules(first: 100) { totalCount nodes { type parameters { ' +
  '... on PullRequestParameters { allowedMergeMethods requiredApprovingReviewCount ' +
  'requireCodeOwnerReview } ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } ' +
  '} } } }';

function landingQuery(proof: string) {
  return (
    'query($owner: String!, $name: String!, $number: Int!) { ' +
    'repository(owner: $owner, name: $name) { id nameWithOwner ' +
    defaultBranch +
    ' ' +
    'pullRequest(number: $number) { number state isDraft isCrossRepository isMergeQueueEnabled ' +
    'baseRefName baseRefOid headRefOid mergeCommit { oid } ' +
    proof +
    '} } }'
  );
}
export const LANDING_QUERY = landingQuery('');
export const MERGE_LANDING_QUERY = landingQuery(
  'potentialMergeCommit { oid tree { oid } parents(first: 3) { totalCount nodes { oid } } } ',
);

export const ADVANCE_MUTATION =
  'mutation($repository: ID!, $ref: GitRefname!, $base: GitObjectID!, $head: GitObjectID!) { ' +
  'updateRefs(input: { repositoryId: $repository, refUpdates: [{ name: $ref, beforeOid: $base, ' +
  'afterOid: $head, force: false }] }) { clientMutationId } }';

/**
 * The queue write: the pull request into the merge queue, only at the expected head. A queue entry is
 * read by its ID only: its `headCommit` is the merge group's commit, the commit that lands, not the
 * pull request's head. `expectedHeadOid` binds the entry to the head, and a head move ends it.
 */
export const ENQUEUE_MUTATION =
  'mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: ' +
  '{ pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { id } } }';

/**
 * The queue read: the default branch, its tip and every entry of its merge queue, each with its
 * group commit (`headCommit`, the commit that lands, with its parents), its base commit and its pull
 * request. An entry that waits for its group has neither commit yet.
 */
export const QUEUE_QUERY =
  'query($owner: String!, $name: String!) { ' +
  'repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } ' +
  'mergeQueue { entries(first: 100) { pageInfo { hasNextPage } ' +
  'nodes { id position state baseCommit { oid } ' +
  'headCommit { oid parents(first: 2) { nodes { oid } } } ' +
  'pullRequest { number headRefOid state } } } } } }';

/** The status checks on one commit and the required status checks of the default branch. */
export const HEAD_CHECKS_QUERY =
  'query($owner: String!, $name: String!, $oid: GitObjectID!) { ' +
  'repository(owner: $owner, name: $name) { ' +
  'defaultBranchRef { branchProtectionRule { requiresStatusChecks requiredStatusCheckContexts } ' +
  'refUpdateRule { __typename } ' +
  'rules(first: 100) { totalCount nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } } ' +
  'object(oid: $oid) { ... on Commit { statusCheckRollup { contexts(first: 100) { nodes { ' +
  '__typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } ' +
  '} } } } } } }';

/** The largest answer the adapter reads, in characters. */
export const ANSWER_LIMIT = 1 << 20;

const objectId = /^[0-9a-f]{40}$/u;
const repositoryName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const nodeId = /^PR_[A-Za-z0-9_-]{1,80}$/u;
export const entryId = /^[A-Za-z0-9_=-]{1,100}$/u;
// A branch name as GitHub shows it: no control characters, spaces or Git's forbidden marks.
export const branchName = /^(?!\/|.*\/\/|.*\/$|.*\.\.|.*@\{)[A-Za-z0-9._/-]{1,255}$/u;
/** Whether Temrax can land on a default branch of this name. */
export const isBranchName = (name: string): boolean => branchName.test(name);

/** What the platform says about a pull request, read exactly. */
export interface PlatformPull {
  /** The name of the repository's default branch now. */
  readonly target: string;
  /** The pull request's node ID, the handle of the enqueue. */
  readonly node: string;
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly draft: boolean;
  readonly head: string;
  /** The name of its base branch. */
  readonly branch: string;
  /** The tip of its base branch now; `null` when the branch is gone. */
  readonly branchTip: string | null;
  /** The original base of a fast-forward, otherwise the first parent of the merge commit. */
  readonly landedOn: string | null;
  /** The commit that landed, distinct from the base it landed on. */
  readonly landedCommit?: string;
  readonly pullBase?: string;
  /** Whether it has a merge queue entry, which is the entry of its head. */
  readonly queued: boolean;
  /** Whether the default branch has a merge queue. */
  readonly queue: boolean;
}

type Json = Record<string, unknown>;

const invalid = () => new AdapterRefusal('invalid_record');

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The JSON document of an answer, or `null` when the bytes are no JSON object at all, hold a
 * duplicated key or a value in the form of a secret. Numbers are plain JSON numbers.
 */
export function decodeAnswer(bytes: Uint8Array): Json | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    // The shared reader refuses duplicated keys and secret forms; its values are not used.
    decodeJsonText(text, ANSWER_LIMIT, () => invalid());
    // A number must be the number its text names: never rounded, no exponent, no trailing zero.
    const document: unknown = JSON.parse(
      text,
      (_key, value: unknown, context?: { readonly source?: string }) => {
        if (typeof value === 'number' && String(value) !== context?.source) throw invalid();
        return value;
      },
    );
    return isObject(document) ? document : null;
  } catch {
    return null;
  }
}

/** The object's fields must be exactly `fields`: none missing, none foreign. */
function exactly(object: Json, ...fields: readonly string[]): Json {
  const own = Object.keys(object).sort();
  if (own.length !== fields.length || [...fields].sort().some((key, at) => own[at] !== key))
    throw invalid();
  return object;
}

function member(object: Json, key: string): unknown {
  if (!Object.hasOwn(object, key)) throw invalid();
  return object[key];
}

function nested(object: Json, key: string): Json {
  const value = member(object, key);
  if (!isObject(value)) throw invalid();
  return value;
}

function optional(object: Json, key: string): Json | null {
  const value = member(object, key);
  if (value === null) return null;
  if (!isObject(value)) throw invalid();
  return value;
}

function text(object: Json, key: string, pattern: RegExp): string {
  const value = member(object, key);
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
}

/**
 * Whether the answer says only that the pull request does not exist: no pull request in the data,
 * and every error, if any, of type `NOT_FOUND`.
 */
export function isMissingPull(document: Json): boolean {
  const data = document.data;
  if (Object.keys(document).some((key) => key !== 'data' && key !== 'errors')) return false;
  if (!isObject(data) || Object.keys(data).join() !== 'repository') return false;
  const repository = data.repository;
  if (
    !isObject(repository) ||
    Object.keys(repository).sort().join() !== 'defaultBranchRef,mergeQueue,pullRequest'
  )
    return false;
  if (repository.pullRequest !== null) return false;
  const errors = document.errors;
  if (errors === undefined) return true;
  return (
    Array.isArray(errors) && errors.every((error) => isObject(error) && error.type === 'NOT_FOUND')
  );
}

export function readOrderAnswer(document: Json) {
  const data = exactly(nested(exactly(document, 'data'), 'data'), 'repository');
  const repository = exactly(nested(data, 'repository'), 'pullRequest');
  return exactly(nested(repository, 'pullRequest'), 'title', 'body');
}

/** Whether the answer says only that this account sees no repository of this name. */
export function isMissingRepository(document: Json | null): boolean {
  if (document === null || !isObject(document.data) || document.data.repository !== null)
    return false;
  const { errors } = document;
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error) => isObject(error) && error.type === 'NOT_FOUND')
  );
}

/**
 * Reads the answer of `DEFAULT_BRANCH_QUERY`; the caller decides about an unusual name. GitHub answers for
 * the old name of a renamed repository, too, so `repository` says what it is called now.
 */
export function readDefaultBranch(document: Json) {
  const data = exactly(nested(exactly(document, 'data'), 'data'), 'repository');
  const repository = exactly(nested(data, 'repository'), 'nameWithOwner', 'defaultBranchRef');
  const branch = exactly(nested(repository, 'defaultBranchRef'), 'name', 'target');
  return {
    repository: text(repository, 'nameWithOwner', repositoryName),
    name: text(branch, 'name', /./u),
    tip: oidOf(nested(branch, 'target')),
  };
}

/** Reads the answer of `READ_QUERY` for pull request `id` exactly; any deviation is `invalid_record`. */
export function readPullAnswer(document: Json, id: number): PlatformPull {
  const repository = exactly(
    nested(exactly(nested(exactly(document, 'data'), 'data'), 'repository'), 'repository'),
    'defaultBranchRef',
    'mergeQueue',
    'pullRequest',
  );
  const target = text(exactly(nested(repository, 'defaultBranchRef'), 'name'), 'name', branchName);
  const queue = optional(repository, 'mergeQueue');
  if (queue !== null && typeof member(exactly(queue, 'id'), 'id') !== 'string') throw invalid();
  const pull = exactly(
    nested(repository, 'pullRequest'),
    'id',
    'number',
    'state',
    'isDraft',
    'headRefOid',
    'baseRefName',
    'baseRefOid',
    'baseRef',
    'mergeCommit',
    'mergeQueueEntry',
  );
  // The answer is about the pull request asked for, and no other.
  if (member(pull, 'number') !== id) throw invalid();
  const state = member(pull, 'state');
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') throw invalid();
  const draft = member(pull, 'isDraft');
  if (typeof draft !== 'boolean') throw invalid();
  const baseRef = optional(pull, 'baseRef');
  const head = text(pull, 'headRefOid', objectId);
  const base = text(pull, 'baseRefOid', objectId);
  const mergeCommit = optional(pull, 'mergeCommit');
  let landedOn: string | null = null;
  let landedCommit: string | undefined;
  if (mergeCommit !== null) {
    const parents = member(
      exactly(nested(exactly(mergeCommit, 'oid', 'parents'), 'parents'), 'nodes'),
      'nodes',
    );
    if (!Array.isArray(parents) || parents.length === 0 || parents.length > 2) throw invalid();
    const oids = parents.map((parent) => {
      if (!isObject(parent)) throw invalid();
      return text(exactly(parent, 'oid'), 'oid', objectId);
    });
    const landed = text(mergeCommit, 'oid', objectId);
    landedOn = queue === null && landed === head ? base : oids[0]!;
    if (state === 'MERGED' && !draft) landedCommit = landed;
  }
  const entry = optional(pull, 'mergeQueueEntry');
  return {
    target,
    node: text(pull, 'id', nodeId),
    state,
    draft,
    head,
    branch: text(pull, 'baseRefName', branchName),
    branchTip:
      baseRef === null
        ? null
        : text(exactly(nested(exactly(baseRef, 'target'), 'target'), 'oid'), 'oid', objectId),
    landedOn,
    ...(landedCommit && entry === null ? { landedCommit, pullBase: base } : {}),
    queued: entry !== null && text(exactly(entry, 'id'), 'id', entryId) !== '',
    queue: queue !== null,
  };
}

/** Re-read the actual branch and PR before and after the single conditional update.
 * On an indirect merge the first parent can belong to the PR. Read the original base directly.
 * `bound` is the default branch of this delivery. Absent, this answer names it. */
export async function landingRepository(
  document: Json,
  request: MergeRequest,
  landed: string | null,
  needsMerge: boolean,
  bound: string | undefined,
  expectedRepository: string,
  earlier: ((recorded: string) => Promise<boolean>) | null,
  handOverOnly = false,
) {
  const after = landed !== null;
  const data = nested(exactly(document, 'data'), 'data');
  const repo = exactly(
    nested(exactly(data, 'repository'), 'repository'),
    'id',
    'nameWithOwner',
    ...MERGE_SETTINGS,
    'defaultBranchRef',
    'pullRequest',
  );
  const canonical = text(repo, 'nameWithOwner', repositoryName);
  if (canonical.toLowerCase() !== expectedRepository.toLowerCase())
    throw new AdapterRefusal('wrong_target');
  const pull = exactly(
    nested(repo, 'pullRequest'),
    'number',
    'state',
    'isDraft',
    'isCrossRepository',
    'isMergeQueueEnabled',
    'baseRefName',
    'baseRefOid',
    'headRefOid',
    'mergeCommit',
    ...(needsMerge ? ['potentialMergeCommit'] : []),
  );
  const ref = nested(repo, 'defaultBranchRef');
  const branch = text(ref, 'name', branchName);
  if (
    pull.number !== request.id ||
    pull.isCrossRepository !== false ||
    pull.baseRefName !== branch ||
    branch !== (bound ?? branch)
  )
    throw new AdapterRefusal('wrong_target');
  // A queued branch may be inspected for a human handover, never advanced here.
  if (
    pull.isMergeQueueEnabled !== false &&
    !(handOverOnly && !after && pull.isMergeQueueEnabled === true)
  )
    throw new AdapterRefusal('queue_required');
  if (pull.headRefOid !== request.head) throw new AdapterRefusal('head_mismatch');
  const { tip, protection } = protectedBranch(repo, ref);
  // After the write a new rule leaves the landing unconfirmed.
  if (after && !protection.allowsUpdate) throw new AdapterRefusal('stale_base');
  if (tip !== (landed ?? request.base)) throw new AdapterRefusal('stale_base');
  // A fast-forward lands the verified head itself. A server merge still needs the
  // exact preview, including its first parent, on the current base.
  if (
    pull.baseRefOid !== request.base &&
    (!earlier || !(await earlier(text(pull, 'baseRefOid', objectId))))
  )
    throw new AdapterRefusal('stale_base');
  if (pull.isDraft !== false) throw new AdapterRefusal('wrong_state');
  const id = text(repo, 'id', /^[A-Za-z0-9_=-]{1,100}$/u);
  // An indirect merge can leave an open PR briefly behind the already verified tip.
  if (after && pull.state === 'OPEN' && pull.mergeCommit === null)
    return { id, branch, protection, pending: true, target: landed };
  if (pull.state !== (after ? 'MERGED' : 'OPEN')) throw new AdapterRefusal('wrong_state');
  if (after && exactly(nested(pull, 'mergeCommit'), 'oid').oid !== landed)
    throw new AdapterRefusal('head_mismatch');
  if (!after && pull.mergeCommit !== null) throw new AdapterRefusal('wrong_state');
  const target =
    landed ??
    (needsMerge ? checkedMerge(nested(pull, 'potentialMergeCommit'), request) : request.head);
  return { id, branch, protection, pending: false, target };
}

function checkedMerge(raw: Json, request: MergeRequest) {
  const commit = exactly(raw, 'oid', 'tree', 'parents');
  const oid = text(commit, 'oid', objectId);
  if (oid === request.head || oid === request.base) throw invalid();
  const { totalCount, nodes } = exactly(nested(commit, 'parents'), 'totalCount', 'nodes');
  if (totalCount !== 2 || !Array.isArray(nodes) || nodes.length !== 2) throw invalid();
  const [base, head] = nodes.map((node) => {
    if (!isObject(node)) throw invalid();
    return text(exactly(node, 'oid'), 'oid', objectId);
  });
  if (base !== request.base) throw new AdapterRefusal('stale_base');
  if (head !== request.head) throw new AdapterRefusal('head_mismatch');
  if (text(exactly(nested(commit, 'tree'), 'oid'), 'oid', objectId) !== request.tree)
    throw new AdapterRefusal('tree_mismatch');
  return oid;
}

/** The conditional update must succeed even when someone else lands the same head. */
export function updateAccepted(document: Json | null): boolean {
  if (!document) return false;
  const data = nested(exactly(document, 'data'), 'data');
  return (
    exactly(nested(exactly(data, 'updateRefs'), 'updateRefs'), 'clientMutationId')
      .clientMutationId === null
  );
}

/**
 * Checks raw UTF-8 JSON bytes when `decodeAnswer` rejected the body (for instance a noncanonical
 * number like `1.0` in an error extension) so an explicit GraphQL refusal is never mistaken for
 * a lost transport reply. Never used to accept a response as data.
 */
function rawUpdateRefused(stdout: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
    if (!isObject(parsed)) return false;
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) return true;
    if (isObject(parsed.data) && 'updateRefs' in parsed.data) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether the answer of `updateRefs` clearly refused the update rather than accepting it or
 * failing/truncating in transport (such as HTTP 502 or a dropped connection).
 */
export function updateRefused(
  exit: number,
  document: Json | null,
  rawStdout?: Uint8Array,
): boolean {
  if (document === null) {
    if (exit === 0) return true;
    return rawStdout !== undefined && rawUpdateRefused(rawStdout);
  }
  if (Array.isArray(document.errors) && document.errors.length > 0) return true;
  if (isObject(document.data) && 'updateRefs' in document.data) {
    try {
      return !updateAccepted(document);
    } catch {
      return true;
    }
  }
  return exit === 0;
}

/** Whether the enqueue answer names a queue entry, read exactly; any other answer names none. */
export function enqueuedEntry(document: Json | null): boolean {
  try {
    if (document === null) return false;
    const data = exactly(nested(exactly(document, 'data'), 'data'), 'enqueuePullRequest');
    const result = exactly(nested(data, 'enqueuePullRequest'), 'mergeQueueEntry');
    return text(exactly(nested(result, 'mergeQueueEntry'), 'id'), 'id', entryId) !== '';
  } catch {
    return false;
  }
}

/** The states of a merge queue entry. */
export const ENTRY_STATES = [
  'QUEUED',
  'AWAITING_CHECKS',
  'MERGEABLE',
  'UNMERGEABLE',
  'LOCKED',
] as const;
export type EntryState = (typeof ENTRY_STATES)[number];

/** A merge queue entry as the platform answers it, read exactly. */
export interface PlatformEntry {
  readonly id: string;
  readonly position: number;
  readonly state: EntryState;
  /** Its base commit; `null` while it has none. */
  readonly base: string | null;
  /** Its group commit and that commit's parents (at most two are asked for); `null` while it has none. */
  readonly group: { readonly commit: string; readonly parents: readonly string[] } | null;
  readonly pull: {
    readonly number: number;
    readonly head: string;
    readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  };
}

/** What the platform says about the default branch's merge queue, read exactly. */
export interface PlatformQueue {
  /** The name of the default branch. */
  readonly target: string;
  /** Its tip. */
  readonly tip: string;
  /** The entries in the answer's order; `null` when the branch has no merge queue. */
  readonly entries: readonly PlatformEntry[] | null;
}

function count(object: Json, key: string): number {
  const value = member(object, key);
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw invalid();
  return value as number;
}

function oidOf(object: Json): string {
  return text(exactly(object, 'oid'), 'oid', objectId);
}

function entryOf(value: unknown): PlatformEntry {
  if (!isObject(value)) throw invalid();
  const entry = exactly(
    value,
    'id',
    'position',
    'state',
    'baseCommit',
    'headCommit',
    'pullRequest',
  );
  const state = member(entry, 'state');
  if (!ENTRY_STATES.includes(state as EntryState)) throw invalid();
  const baseCommit = optional(entry, 'baseCommit');
  const headCommit = optional(entry, 'headCommit');
  let group: PlatformEntry['group'] = null;
  if (headCommit !== null) {
    const commit = exactly(headCommit, 'oid', 'parents');
    const parents = member(exactly(nested(commit, 'parents'), 'nodes'), 'nodes');
    if (!Array.isArray(parents) || parents.length > 2) throw invalid();
    group = {
      commit: text(commit, 'oid', objectId),
      parents: parents.map((parent) => {
        if (!isObject(parent)) throw invalid();
        return oidOf(parent);
      }),
    };
  }
  const pull = exactly(nested(entry, 'pullRequest'), 'number', 'headRefOid', 'state');
  const pullState = member(pull, 'state');
  if (pullState !== 'OPEN' && pullState !== 'CLOSED' && pullState !== 'MERGED') throw invalid();
  return {
    id: text(entry, 'id', entryId),
    position: count(entry, 'position'),
    state: state as EntryState,
    base: baseCommit === null ? null : oidOf(baseCommit),
    group,
    pull: {
      number: count(pull, 'number'),
      head: text(pull, 'headRefOid', objectId),
      state: pullState,
    },
  };
}

/**
 * Reads the answer of `QUEUE_QUERY` exactly; any deviation, an absent default branch, an answer that
 * does not show the whole queue, and an entry ID named twice are `invalid_record`.
 */
export function readQueueAnswer(document: Json): PlatformQueue {
  const repository = exactly(
    nested(exactly(nested(exactly(document, 'data'), 'data'), 'repository'), 'repository'),
    'defaultBranchRef',
    'mergeQueue',
  );
  // The branch must exist: an absent one is a deviation like any other.
  const branch = exactly(nested(repository, 'defaultBranchRef'), 'name', 'target');
  const target = text(branch, 'name', branchName);
  const tip = oidOf(nested(branch, 'target'));
  const queue = optional(repository, 'mergeQueue');
  if (queue === null) return { target, tip, entries: null };
  const entries = exactly(nested(exactly(queue, 'entries'), 'entries'), 'pageInfo', 'nodes');
  if (member(exactly(nested(entries, 'pageInfo'), 'hasNextPage'), 'hasNextPage') !== false)
    throw invalid();
  const nodes = member(entries, 'nodes');
  if (!Array.isArray(nodes)) throw invalid();
  const read = nodes.map(entryOf);
  if (new Set(read.map((entry) => entry.id)).size !== read.length) throw invalid();
  return { target, tip, entries: read };
}

const RED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);
const RED_STATUS_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * Names of red status checks on a commit that are not required by the default branch.
 * Best-effort reader: any missing, partial, hidden or malformed branch-rule answer yields an empty
 * list so an incomplete GitHub response never calls a required check optional.
 */
export function readNonRequiredRedChecks(document: Json | null): readonly string[] {
  if (
    document === null ||
    document.errors !== undefined ||
    !isObject(document.data) ||
    !isObject(document.data.repository)
  )
    return [];
  const repo = document.data.repository;
  if (!isObject(repo.defaultBranchRef)) return [];
  const ref = repo.defaultBranchRef;
  if (!Object.hasOwn(ref, 'branchProtectionRule') || !Object.hasOwn(ref, 'refUpdateRule'))
    return [];
  const classic = ref.branchProtectionRule;
  const visible = ref.refUpdateRule;
  if (classic !== null && !isObject(classic)) return [];
  if (visible !== null && !isObject(visible)) return [];
  // Without admin rights a classic protection appears only as `refUpdateRule` and hides its checks.
  if (classic === null && visible !== null) return [];

  const required = new Set<string>();
  if (classic !== null) {
    if (typeof classic.requiresStatusChecks !== 'boolean') return [];
    if (classic.requiresStatusChecks) {
      if (
        !Array.isArray(classic.requiredStatusCheckContexts) ||
        !classic.requiredStatusCheckContexts.every((context) => typeof context === 'string')
      )
        return [];
      for (const context of classic.requiredStatusCheckContexts) {
        if (context.length > 0) required.add(context);
      }
    }
  }
  if (
    !isObject(ref.rules) ||
    typeof ref.rules.totalCount !== 'number' ||
    !Number.isSafeInteger(ref.rules.totalCount) ||
    ref.rules.totalCount < 0 ||
    !Array.isArray(ref.rules.nodes) ||
    ref.rules.nodes.length !== ref.rules.totalCount
  )
    return [];
  for (const rule of ref.rules.nodes) {
    if (!isObject(rule) || typeof rule.type !== 'string') return [];
    if (rule.type !== 'REQUIRED_STATUS_CHECKS') continue;
    if (!isObject(rule.parameters) || !Array.isArray(rule.parameters.requiredStatusChecks))
      return [];
    for (const entry of rule.parameters.requiredStatusChecks) {
      if (!isObject(entry) || typeof entry.context !== 'string') return [];
      if (entry.context.length > 0) required.add(entry.context);
    }
  }
  const commit = isObject(repo.object) ? repo.object : null;
  const rollup =
    commit !== null && isObject(commit.statusCheckRollup) ? commit.statusCheckRollup : null;
  const contexts = rollup !== null && isObject(rollup.contexts) ? rollup.contexts : null;
  const nodes = contexts !== null && Array.isArray(contexts.nodes) ? contexts.nodes : [];
  const red: string[] = [];
  const seen = new Set<string>();
  const record = (raw: string) => {
    if (required.has(raw)) return;
    const clean = raw.replaceAll(/\p{Cc}/gu, '?').trim();
    if (clean.length === 0 || seen.has(clean)) return;
    seen.add(clean);
    red.push(clean);
  };
  for (const node of nodes) {
    if (!isObject(node)) continue;
    const kind = node.__typename;
    if (
      (kind === 'CheckRun' || (kind === undefined && 'conclusion' in node)) &&
      node.status === 'COMPLETED' &&
      typeof node.conclusion === 'string' &&
      RED_CHECK_CONCLUSIONS.has(node.conclusion) &&
      typeof node.name === 'string'
    ) {
      record(node.name);
    } else if (
      (kind === 'StatusContext' || (kind === undefined && 'context' in node)) &&
      typeof node.state === 'string' &&
      RED_STATUS_STATES.has(node.state) &&
      typeof node.context === 'string'
    ) {
      record(node.context);
    }
  }
  return red;
}

export const PERSONAL_QUERY =
  'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ' +
  `viewerPermission mergeQueue { id } ${defaultBranch} } }`;

/** The merge methods of a repository in the order in which one is suggested. */
const MERGE_SETTINGS = ['squashMergeAllowed', 'mergeCommitAllowed', 'rebaseMergeAllowed'] as const;
const METHODS: Readonly<Record<(typeof MERGE_SETTINGS)[number], MergeMethod>> = {
  squashMergeAllowed: 'squash',
  mergeCommitAllowed: 'merge',
  rebaseMergeAllowed: 'rebase',
};

/** What the default branch leaves to Temrax. */
export interface Protection {
  /** Whether no rule stands against moving the branch from its tip to the checked commit. */
  readonly allowsUpdate: boolean;
  /** How the rules let a pull request be merged, the preferred way first. */
  readonly methods: readonly MergeMethod[];
  /** How the settings of the repository let one be merged, whatever the rules say. */
  readonly settings: readonly MergeMethod[];
  /** What the rules ask before a change lands. Empty exactly when they allow the update. */
  readonly asks: readonly BranchDemand[];
}

/**
 * Whether the settings let these commits stand in the branch as they are. A merge commit in the way of
 * GitHub brings every commit along. A rebase brings them without a merge, a squash brings one alone.
 */
export function takesAsIs(
  settings: readonly MergeMethod[],
  { commits, hasMerge }: CommitShape,
): boolean {
  if (settings.includes('merge')) return true;
  if (hasMerge) return false;
  return settings.includes('rebase') || (settings.includes('squash') && commits === 1);
}

/** The word for each rule of GitHub that has another name in a ruleset than in a classic protection. */
const DEMANDS: Readonly<Record<string, string>> = {
  PULL_REQUEST: 'pull_request',
  REQUIRED_STATUS_CHECKS: 'checks',
  REQUIRED_SIGNATURES: 'signatures',
  REQUIRED_LINEAR_HISTORY: 'linear_history',
  REQUIRED_REVIEW_THREAD_RESOLUTION: 'conversations',
  REQUIRED_DEPLOYMENTS: 'deployment',
  UPDATE: 'pushers',
  LOCK_BRANCH: 'locked',
  requiresApprovingReviews: 'pull_request',
  requiresStatusChecks: 'checks',
  requiresCommitSignatures: 'signatures',
  requiresLinearHistory: 'linear_history',
  requiresConversationResolution: 'conversations',
  requiresDeployments: 'deployment',
  restrictsPushes: 'pushers',
  lockBranch: 'locked',
};
const demandOf = (rule: string) =>
  Object.hasOwn(DEMANDS, rule) ? DEMANDS[rule]! : rule.toLowerCase();

/** The approvals that a rule on pull requests or a classic protection asks for. */
function approvals(count: unknown, byOwner: unknown): BranchDemand[] {
  if (count !== null && !(Number.isSafeInteger(count) && (count as number) >= 0)) throw invalid();
  if (byOwner !== null && typeof byOwner !== 'boolean') throw invalid();
  return [
    ...(count !== null && (count as number) > 0 ? [{ name: 'approval' }] : []),
    ...(byOwner === true ? [{ name: 'owner_approval' }] : []),
  ];
}

function checkNames(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((name) => typeof name === 'string')) throw invalid();
  return value;
}

/** Every demand once, in the order in which GitHub names them, with the checks of all its rules. */
function together(demands: readonly BranchDemand[]): BranchDemand[] {
  return [...new Set(demands.map(({ name }) => name))].map((name) => {
    const checks = demands.flatMap((demand) => (demand.name === name ? (demand.checks ?? []) : []));
    return checks.length === 0 ? { name } : { name, checks: [...new Set(checks)] };
  });
}

function flag(object: Json, key: string): boolean {
  const value = member(object, key);
  if (typeof value !== 'boolean') throw invalid();
  return value;
}

/** One rule of the branch: its type, what it asks, and the merge methods it allows when it names them. */
function ruleOf(value: unknown) {
  if (!isObject(value)) throw invalid();
  const rule = exactly(value, 'type', 'parameters');
  const type = text(rule, 'type', /^[A-Za-z][A-Za-z0-9_]{0,99}$/u);
  const parameters = optional(rule, 'parameters');
  const asks: readonly BranchDemand[] = [{ name: demandOf(type) }];
  if (parameters === null) return { type, asks, methods: null };
  if (type === 'REQUIRED_STATUS_CHECKS') {
    const checks = exactly(parameters, 'requiredStatusChecks').requiredStatusChecks;
    if (!Array.isArray(checks) || !checks.every(isObject)) throw invalid();
    const names = checkNames(checks.map((check) => exactly(check, 'context').context));
    return { type, asks: [{ name: demandOf(type), checks: names }], methods: null };
  }
  if (type !== 'PULL_REQUEST') {
    // Only PULL_REQUEST and REQUIRED_STATUS_CHECKS select parameter fields in the query.
    exactly(parameters);
    return { type, asks, methods: null };
  }
  const {
    allowedMergeMethods: methods,
    requiredApprovingReviewCount: count,
    requireCodeOwnerReview: byOwner,
  } = exactly(
    parameters,
    'allowedMergeMethods',
    'requiredApprovingReviewCount',
    'requireCodeOwnerReview',
  );
  const all = [...asks, ...approvals(count, byOwner)];
  if (methods === null) return { type, asks: all, methods };
  if (!Array.isArray(methods) || !methods.every((method) => typeof method === 'string'))
    throw invalid();
  return { type, asks: all, methods: methods as readonly string[] };
}

/** What the options of a classic protection ask that this account can read. */
function classicAsks(classic: Json, limits: readonly string[]): readonly BranchDemand[] {
  const checks = checkNames(classic.requiredStatusCheckContexts ?? []);
  const reviews = approvals(classic.requiredApprovingReviewCount, classic.requiresCodeOwnerReviews);
  return limits.flatMap((limit) =>
    limit === 'requiresStatusChecks'
      ? [{ name: demandOf(limit), checks }]
      : [{ name: demandOf(limit) }, ...(limit === 'requiresApprovingReviews' ? reviews : [])],
  );
}

/**
 * The tip of the default branch with its rules. Only a list of known harmless rules that is complete
 * allows an update. Any other rule, a type this version does not know, and a classic protection
 * whose options this account cannot see leave the landing to the platform.
 */
function protectedBranch(
  repo: Json,
  branch: Json,
): { readonly tip: string; readonly protection: Protection } {
  exactly(branch, 'name', 'target', 'branchProtectionRule', 'refUpdateRule', 'rules');
  const classic = optional(branch, 'branchProtectionRule');
  if (classic !== null) exactly(classic, ...CLASSIC_LIMITS, ...CLASSIC_DETAILS);
  const limits = CLASSIC_LIMITS.filter((name) => classic !== null && flag(classic, name));
  const visible = optional(branch, 'refUpdateRule');
  if (visible !== null) text(exactly(visible, '__typename'), '__typename', /^RefUpdateRule$/u);
  // Without admin rights an account sees that there is a protection, and not all that it asks.
  const isHidden = classic === null && visible !== null;
  const { totalCount, nodes } = exactly(nested(branch, 'rules'), 'totalCount', 'nodes');
  if (
    !Array.isArray(nodes) ||
    typeof totalCount !== 'number' ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    nodes.length > 100 ||
    nodes.length > totalCount
  )
    throw invalid();
  const rules = nodes.map(ruleOf);
  const isLinear =
    limits.includes('requiresLinearHistory') ||
    rules.some(({ type }) => type === 'REQUIRED_LINEAR_HISTORY');
  // GitHub signs a squash and a merge commit. The commits of a rebase it writes without a signature.
  const isSigned =
    limits.includes('requiresCommitSignatures') ||
    rules.some(({ type }) => type === 'REQUIRED_SIGNATURES');
  const settings = MERGE_SETTINGS.filter((name) => flag(repo, name)).map((name) => METHODS[name]);
  const asks = together([
    ...rules.flatMap((rule) => (HARMLESS_RULES.has(rule.type) ? [] : rule.asks)),
    ...(classic === null ? [] : classicAsks(classic, limits)),
    ...(isHidden ? [{ name: 'hidden' }] : []),
    ...(totalCount === nodes.length ? [] : [{ name: 'unlisted' }]),
  ]);
  return {
    tip: oidOf(nested(branch, 'target')),
    protection: {
      allowsUpdate: asks.length === 0,
      settings,
      asks,
      methods: settings.filter(
        (method) =>
          !(isLinear && method === 'merge') &&
          !(isSigned && method === 'rebase') &&
          rules.every(({ methods }) => methods === null || methods.includes(method.toUpperCase())),
      ),
    },
  };
}

const SEVERAL: CommitShape = { commits: 2, hasMerge: false };

/** A read-only account or an unreadable branch cannot establish a personal landing path. */
export function personalTarget(document: Json) {
  const data = nested(exactly(document, 'data'), 'data');
  const repo = exactly(
    nested(exactly(data, 'repository'), 'repository'),
    'viewerPermission',
    'mergeQueue',
    ...MERGE_SETTINGS,
    'defaultBranchRef',
  );
  const branch = nested(repo, 'defaultBranchRef');
  const target = text(branch, 'name', /./u);
  if (!isBranchName(target)) return { path: 'default_branch_unsupported', target: null } as const;
  const permission = repo.viewerPermission;
  if (permission !== 'WRITE' && permission !== 'MAINTAIN' && permission !== 'ADMIN')
    return { path: 'write_access_required', target } as const;
  const queue = optional(repo, 'mergeQueue');
  if (queue) {
    text(exactly(queue, 'id'), 'id', entryId);
    return { path: 'queue', target } as const;
  }
  const { protection } = protectedBranch(repo, branch);
  // Most changes have more than one commit, so a repository that only squashes lands them itself.
  const lands = protection.allowsUpdate && takesAsIs(protection.settings, SEVERAL);
  return { path: lands ? 'fast-forward' : 'hand-over', target } as const;
}
