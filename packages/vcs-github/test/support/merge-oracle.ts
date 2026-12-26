// The oracle of `merge(request)` for the counter-test, written from docs/design/vcs-github.md
// alone: the sections "`read(id)`" and "`merge(request)`". It does not read the adapter.

import type { RefusalReason } from '@temrax/core/vcs';

/** The platform's answer on the pull request, symbolically: B and B2 are commits of main, H and X heads. */
export interface PlatformPull {
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly draft: boolean;
  readonly head: 'H' | 'X';
  /** Whether the pull request's base branch is the adapter's target branch or another branch. */
  readonly branch: 'target' | 'other';
  /** The tip of its base branch now; null: the branch is gone. */
  readonly branchTip: 'B' | 'B2' | null;
  /** The first parent of its merge commit; null: it has none. */
  readonly landedOn: 'B' | 'B2' | null;
  /** Whether the pull request has a merge queue entry. */
  readonly queued: boolean;
  /** Whether the adapter's target branch has a merge queue. */
  readonly queue: boolean;
}
/** A read: the pull request, or no pull request, a malformed answer, or a call that does not complete. */
export type Read = PlatformPull | 'missing' | 'malformed' | 'unavailable';
export interface MergeScenario {
  /** The read of step 1. */
  readonly first: Read;
  /** The merge request. `tree: 'merge'` is the merge tree of the request's base and head; 'other' another tree. */
  readonly request: {
    readonly base: 'B' | 'B2';
    readonly head: 'H' | 'X';
    readonly tree: 'merge' | 'other';
  };
  /** Whether merging the request's base and head locally conflicts (then no tree is the merge tree). */
  readonly conflict: boolean;
  /** The enqueue answer, if an enqueue is sent: it names a queue entry, its entry is null, or it is an error. */
  readonly enqueue: 'entry' | 'no-entry' | 'error';
  /** The read after an enqueue answer that names no queue entry. */
  readonly second: Read;
}
export type MergeExpectation =
  | {
      readonly kind: 'answer';
      readonly outcome: 'merged' | 'enqueued';
      readonly state: 'merged' | 'queued';
      readonly enqueueSent: boolean;
    }
  | { readonly kind: 'refused'; readonly reason: RefusalReason; readonly enqueueSent: boolean }
  | { readonly kind: 'throws'; readonly enqueueSent: boolean };

type MergeRequest = MergeScenario['request'];

/** The pull request as `read` returns it. */
interface ReadPull {
  readonly state: 'draft' | 'ready' | 'queued' | 'merged';
  readonly head: PlatformPull['head'];
  /** The commit the merge lands on. */
  readonly base: 'B' | 'B2';
  readonly branch: PlatformPull['branch'];
  readonly queue: boolean;
}

type ReadOutcome =
  | { readonly kind: 'pull'; readonly pull: ReadPull }
  | { readonly kind: 'refused'; readonly reason: RefusalReason }
  | { readonly kind: 'throws' };

export function expectedMerge(scenario: MergeScenario): MergeExpectation {
  const read = readPullRequest(scenario.first);
  // "Every refusal of the read in step 1 refuses `merge` with its reason."
  if (read.kind !== 'pull') return unsentAfterRead(read);
  const unbound = bindingRefusal(read.pull, scenario);
  if (unbound !== null) return refused(unbound, false);
  const settled = settledByState(read.pull);
  if (settled !== null) return settled;
  const offTarget = targetRefusal(read.pull, scenario.request);
  if (offTarget !== null) return refused(offTarget, false);
  return expectedEnqueue(scenario);
}

function readPullRequest(read: Read): ReadOutcome {
  // "A missing pull request is `missing_pr`"
  if (read === 'missing') return { kind: 'refused', reason: 'missing_pr' };
  // "a missing or malformed field ... are `invalid_record`"
  if (read === 'malformed') return { kind: 'refused', reason: 'invalid_record' };
  // "A call that does not complete ... throws."
  if (read === 'unavailable') return { kind: 'throws' };
  switch (read.state) {
    case 'CLOSED':
      // "A closed pull request is `unknown_state`"
      return { kind: 'refused', reason: 'unknown_state' };
    case 'MERGED':
      return readMergedPull(read);
    case 'OPEN':
      return readOpenPull(read);
  }
}

function readMergedPull(read: PlatformPull): ReadOutcome {
  // "a merged one without a merge commit ... `invalid_record`"
  if (read.landedOn === null) return { kind: 'refused', reason: 'invalid_record' };
  // "for a merged pull request the first parent of its merge commit"
  return { kind: 'pull', pull: { ...readFields(read), state: 'merged', base: read.landedOn } };
}

function readOpenPull(read: PlatformPull): ReadOutcome {
  // "an open pull request whose base branch is gone ... `invalid_record`"
  if (read.branchTip === null) return { kind: 'refused', reason: 'invalid_record' };
  // "a draft in the queue ... `invalid_record`": `draft` and `queued` are both open states.
  if (read.draft && read.queued) return { kind: 'refused', reason: 'invalid_record' };
  // "`draft` (open, draft), `ready` (open, not queued), `queued` (open, with a queue entry)"
  const state = read.draft ? 'draft' : read.queued ? 'queued' : 'ready';
  // "the tip of the base branch now"
  return { kind: 'pull', pull: { ...readFields(read), state, base: read.branchTip } };
}

function readFields(read: PlatformPull): Omit<ReadPull, 'state' | 'base'> {
  return { head: read.head, branch: read.branch, queue: read.queue };
}

/** Step 2, in the order of its sentences; null: the request is bound to the pull request. */
function bindingRefusal(pull: ReadPull, scenario: MergeScenario): RefusalReason | null {
  // "a head other than the head now is `head_mismatch`"
  if (scenario.request.head !== pull.head) return 'head_mismatch';
  // "For a merged pull request, a base other than the commit it landed on is `base_mismatch`."
  if (pull.state === 'merged' && scenario.request.base !== pull.base) return 'base_mismatch';
  // "a conflict or another tree than the request's is `tree_mismatch`"
  if (scenario.conflict || scenario.request.tree !== 'merge') return 'tree_mismatch';
  return null;
}

/** Step 3; null: the pull request is `ready` and the merge goes on. */
function settledByState(pull: ReadPull): MergeExpectation | null {
  // "`merged` answers `merged` again and `queued` answers `enqueued` again (the binding already
  // matched the pull request's head) only when the base branch is the bound target branch; when
  // `merged` or `queued` has another base branch, it is `wrong_target`."
  if (pull.state === 'merged') {
    if (pull.branch !== 'target') return refused('wrong_target', false);
    return { kind: 'answer', outcome: 'merged', state: 'merged', enqueueSent: false };
  }
  if (pull.state === 'queued') {
    if (pull.branch !== 'target') return refused('wrong_target', false);
    return enqueued(false);
  }
  // "Any state other than `ready` is `wrong_state`."
  if (pull.state !== 'ready') return refused('wrong_state', false);
  return null;
}

/** Step 4, in the order of its sentences; null: the enqueue is sent. */
function targetRefusal(pull: ReadPull, request: MergeRequest): RefusalReason | null {
  // "a base branch other than the adapter's target is `wrong_target`"
  if (pull.branch !== 'target') return 'wrong_target';
  // "the bound base is the tip of the target, so a target that moved is `stale_base`"
  if (pull.base !== request.base) return 'stale_base';
  // "A target without a merge queue is `queue_required`"
  if (!pull.queue) return 'queue_required';
  return null;
}

/** Step 5: the enqueue is sent. */
function expectedEnqueue(scenario: MergeScenario): MergeExpectation {
  // "An answer that names a queue entry (its ID) is `enqueued`, with the state `queued`."
  if (scenario.enqueue === 'entry') return enqueued(true);
  // "Any other answer (an error, or no entry) is read again, and a refused read refuses with its
  // reason."
  const read = readPullRequest(scenario.second);
  if (read.kind === 'refused') return refused(read.reason, true);
  if (read.kind === 'throws') return { kind: 'throws', enqueueSent: true };
  return judgeReadAgain(read.pull, scenario.request);
}

/** "Then, in this order:" the cases after the read again. */
function judgeReadAgain(pull: ReadPull, request: MergeRequest): MergeExpectation {
  // "an open pull request in the queue whose head is the request's head is `wrong_target` if its
  // base branch is not the bound target branch, and `enqueued` otherwise (a merged one is not)"
  if (pull.state === 'queued' && pull.head === request.head)
    return pull.branch !== 'target' ? refused('wrong_target', true) : enqueued(true);
  // "a head other than the request's is `head_mismatch`"
  if (pull.head !== request.head) return refused('head_mismatch', true);
  // "a merged pull request whose base branch is not the bound target branch is `wrong_target`"
  if (pull.state === 'merged' && pull.branch !== 'target') return refused('wrong_target', true);
  // "an open pull request whose target tip is not the request's base is `stale_base`"
  if (pull.state !== 'merged' && pull.base !== request.base) return refused('stale_base', true);
  // "anything else is `wrong_state`"
  return refused('wrong_state', true);
}

function unsentAfterRead(read: Exclude<ReadOutcome, { readonly kind: 'pull' }>): MergeExpectation {
  // "A refusal at any step sends no enqueue."
  if (read.kind === 'throws') return { kind: 'throws', enqueueSent: false };
  return refused(read.reason, false);
}

function refused(reason: RefusalReason, enqueueSent: boolean): MergeExpectation {
  return { kind: 'refused', reason, enqueueSent };
}

function enqueued(enqueueSent: boolean): MergeExpectation {
  return { kind: 'answer', outcome: 'enqueued', state: 'queued', enqueueSent };
}

// Scenarios.

/** The first read, the request and the local merge as one flat record, so that pairs span all of them. */
interface FirstReadFactors extends PlatformPull {
  readonly requestBase: MergeRequest['base'];
  readonly requestHead: MergeRequest['head'];
  readonly requestTree: MergeRequest['tree'];
  readonly conflict: boolean;
}

type Domains<T> = { readonly [K in keyof T]?: readonly T[K][] };
type Change<T> = (record: T) => T;

const pullDomains: Domains<PlatformPull> = {
  state: ['OPEN', 'CLOSED', 'MERGED'],
  draft: [false, true],
  head: ['H', 'X'],
  branch: ['target', 'other'],
  branchTip: ['B', 'B2', null],
  landedOn: [null, 'B', 'B2'],
  queued: [false, true],
  queue: [true, false],
};

const firstReadDomains: Domains<FirstReadFactors> = {
  ...pullDomains,
  requestBase: ['B', 'B2'],
  requestHead: ['H', 'X'],
  requestTree: ['merge', 'other'],
  conflict: [false, true],
};

const unreadable: readonly Read[] = ['missing', 'malformed', 'unavailable'];

/** Open, not draft, not queued, on the target at B, with a queue: the enqueue is sent. */
const readyPull: PlatformPull = {
  state: 'OPEN',
  draft: false,
  head: 'H',
  branch: 'target',
  branchTip: 'B',
  landedOn: null,
  queued: false,
  queue: true,
};
/** Queued at the head: `enqueued` again, and the answer of the read after an enqueue that took. */
const queuedPull: PlatformPull = { ...readyPull, queued: true };
/** Landed on B while main moved on to B2: `merged` again. */
const mergedPull: PlatformPull = { ...readyPull, state: 'MERGED', branchTip: 'B2', landedOn: 'B' };

const boundRequest: MergeRequest = { base: 'B', head: 'H', tree: 'merge' };

export function mergeScenarios(): readonly MergeScenario[] {
  return distinct([
    ...unreadableFirstScenarios(),
    ...firstReadPairScenarios(),
    ...enqueueScenarios(),
  ]);
}

/** Each unreadable first read with every pair of values of the request and the conflict. */
function unreadableFirstScenarios(): readonly MergeScenario[] {
  return unreadable.flatMap((first) =>
    pairsFrom(firstReadFactors(readyPull), {
      requestBase: firstReadDomains.requestBase,
      requestHead: firstReadDomains.requestHead,
      requestTree: firstReadDomains.requestTree,
      conflict: firstReadDomains.conflict,
    }).map((factors) => ({ ...firstReadScenario(factors), first })),
  );
}

/** Every pair of values of the first read, the request and the conflict, from each baseline that answers. */
function firstReadPairScenarios(): readonly MergeScenario[] {
  return [readyPull, mergedPull, queuedPull].flatMap((pull) =>
    pairsFrom(firstReadFactors(pull), firstReadDomains).map(firstReadScenario),
  );
}

/** A sent enqueue, each answer, and after an answer without an entry every read again. */
function enqueueScenarios(): readonly MergeScenario[] {
  const sent = firstReadScenario(firstReadFactors(readyPull));
  const readsAgain: readonly Read[] = [
    ...unreadable,
    ...pairsFrom(queuedPull, pullDomains),
    ...pairsFrom(mergedPull, pullDomains),
  ];
  const withoutEntry = (['no-entry', 'error'] as const).flatMap((enqueue) =>
    readsAgain.map((second) => ({ ...sent, enqueue, second })),
  );
  return [{ ...sent, enqueue: 'entry', second: queuedPull }, ...withoutEntry];
}

function firstReadFactors(pull: PlatformPull): FirstReadFactors {
  return {
    ...pull,
    requestBase: boundRequest.base,
    requestHead: boundRequest.head,
    requestTree: boundRequest.tree,
    conflict: false,
  };
}

function firstReadScenario(factors: FirstReadFactors): MergeScenario {
  const { requestBase, requestHead, requestTree, conflict, ...first } = factors;
  return {
    first,
    request: { base: requestBase, head: requestHead, tree: requestTree },
    conflict,
    enqueue: 'entry',
    second: queuedPull,
  };
}

/** The baseline with every pair of values of every two fields of `domains` set. */
function pairsFrom<T extends object>(baseline: T, domains: Domains<T>): readonly T[] {
  const changes = changesByField(domains);
  return changes.flatMap((fieldChanges, index) =>
    changes
      .slice(index + 1)
      .flatMap((otherChanges) =>
        fieldChanges.flatMap((change) => otherChanges.map((other) => other(change(baseline)))),
      ),
  );
}

function changesByField<T extends object>(domains: Domains<T>): readonly (readonly Change<T>[])[] {
  return (Object.keys(domains) as (keyof T)[]).map((field) =>
    (domains[field] ?? []).map((value) => (record: T): T => ({ ...record, [field]: value })),
  );
}

function distinct(scenarios: readonly MergeScenario[]): readonly MergeScenario[] {
  const byKey = new Map<string, MergeScenario>();
  for (const scenario of scenarios) {
    const key = JSON.stringify(scenario);
    if (!byKey.has(key)) byKey.set(key, scenario);
  }
  return [...byKey.values()];
}
