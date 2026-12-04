// The aggregate run (REQ-VERIFY-014, REQ-VERIFY-015 single-user part): one at a time over every
// clone of a repository, through the marker store, checking every merge since the last green
// marker in one plan from the marker to the candidate. It starts only on the owner's assignment;
// `collection.recommendAfter` only recommends. Only a green run bound to exactly its window moves
// the marker, and only from its own `running` state.
import type { EvidenceStore, MarkerStore, StackAdapter } from '@temrax/core/evidence';
import type { BasePlan, Marker, MarkerHolder } from '@temrax/schema/verify';
import { readApproval, readStoredRecord, type ApprovalStore } from './approval-store.ts';
import { canonicalText, checkedRecord, readCanonicalRecord } from './canonical.ts';
import { gitText, isAncestor, resolveCommit, type GitRepository } from './git.ts';
import { readGreenRecord } from './verification.ts';
import { VerifyRefusal } from './refusal.ts';

/** The owner's assignment of one aggregate run: the window from `since` to `candidate`. */
export interface Assignment {
  readonly candidate: string;
  readonly since: string;
}
/** The stored marker, read exactly, with its text (the value a compare-and-set expects). */
export interface StoredMarker {
  readonly text: string | null;
  readonly marker: Marker | null;
}

const runPattern = /^[0-9a-f]{32}$/u;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export async function readMarker(markers: MarkerStore): Promise<StoredMarker> {
  const text = await markers.read();
  if (text === null) return { text: null, marker: null };
  try {
    return { text, marker: readCanonicalRecord(text, 'marker') };
  } catch {
    throw new VerifyRefusal('marker_store_broken');
  }
}

/** The first-parent commits after `since` up to `candidate`, oldest first. */
export async function mergesSince(
  repository: GitRepository,
  since: string,
  candidate: string,
): Promise<string[]> {
  const listing = await gitText(repository, [
    'rev-list',
    '--first-parent',
    '--reverse',
    '--end-of-options',
    `${since}..${candidate}`,
  ]);
  const merges = listing.split('\n').filter((line) => line.length > 0);
  if (!merges.every((merge) => objectId.test(merge))) throw new VerifyRefusal('git_failed');
  return merges;
}

export interface AggregateStatus {
  readonly marker: Marker | null;
  /** The last green commit, the start of the next window; `null` before the first run. */
  readonly since: string | null;
  /** The merges since the marker, oldest first; `null` without a start or when it is no ancestor. */
  readonly merges: readonly string[] | null;
  /** Whether `collection.recommendAfter` recommends a run; it never starts one. */
  readonly recommended: boolean;
  readonly running: Marker['running'];
}

/** What the owner needs to assign a run: the marker, the merges since it and the recommendation. */
export async function aggregateStatus(input: {
  readonly repository: GitRepository;
  readonly markers: MarkerStore;
  readonly candidate: string;
  readonly recommendAfter: number;
}): Promise<AggregateStatus> {
  const { marker } = await readMarker(input.markers);
  const since = marker?.lastGreen ?? null;
  const merges =
    since !== null && (await isAncestor(input.repository, since, input.candidate))
      ? await mergesSince(input.repository, since, input.candidate)
      : null;
  return {
    marker,
    since,
    merges,
    recommended: merges !== null && merges.length >= input.recommendAfter,
    running: marker?.running ?? null,
  };
}

/** A started aggregate run: its window and the marker text that says it runs. */
export interface AggregateToken {
  readonly run: string;
  readonly since: string;
  readonly candidate: string;
  readonly merges: readonly string[];
  readonly running: string;
}
export type AggregateStart =
  | { readonly outcome: 'started'; readonly token: AggregateToken }
  | {
      readonly outcome: 'refused';
      readonly reason:
        | 'aggregate_running'
        | 'unassigned'
        | 'unbound_candidate'
        | 'assignment_mismatch'
        | 'since_not_ancestor'
        | 'nothing_to_check'
        | 'marker_moved';
    };

function markerText(marker: Marker): string {
  return canonicalText(checkedRecord(marker, 'marker'));
}

/**
 * Starts an aggregate run over the window from the last green marker (or, before the first run,
 * the assignment's start) to `candidate`. Refuses without the owner's assignment, for a window
 * other than the assigned one, while a run is marked running, and when another writer moved the
 * marker first; otherwise the marker says `running` for this run.
 */
export async function startAggregate(input: {
  readonly repository: GitRepository;
  readonly markers: MarkerStore;
  readonly candidate: string;
  readonly assignment: Assignment | null;
  readonly run: string;
  readonly holder: MarkerHolder;
  /** SHA-256 pseudonym of the host. */
  readonly host: string;
  readonly now?: () => Date;
}): Promise<AggregateStart> {
  if (!runPattern.test(input.run)) throw new TypeError('A run is 32 lowercase hex digits');
  const now = input.now ?? (() => new Date());
  const stored = await readMarker(input.markers);
  const refused = (reason: Extract<AggregateStart, { outcome: 'refused' }>['reason']) =>
    ({ outcome: 'refused', reason }) as const;
  if (stored.marker?.running) return refused('aggregate_running');
  // The threshold only recommends: without the owner's assignment nothing starts.
  if (input.assignment === null) return refused('unassigned');
  if ((await resolveCommit(input.repository, input.candidate)) !== input.candidate)
    return refused('unbound_candidate');
  const since = stored.marker?.lastGreen ?? input.assignment.since;
  if (input.assignment.candidate !== input.candidate || input.assignment.since !== since)
    return refused('assignment_mismatch');
  if (since === input.candidate) return refused('nothing_to_check');
  if (
    (await resolveCommit(input.repository, since)) !== since ||
    !(await isAncestor(input.repository, since, input.candidate))
  )
    return refused('since_not_ancestor');
  const merges = await mergesSince(input.repository, since, input.candidate);
  const at = now().toISOString();
  const running = markerText({
    schemaVersion: 1,
    kind: 'marker',
    revision: (stored.marker?.revision ?? 0) + 1,
    lastGreen: stored.marker?.lastGreen ?? null,
    running: {
      run: input.run,
      candidate: input.candidate,
      since: at,
      holder: input.holder,
      host: input.host,
    },
    updatedAt: at,
  });
  if (!(await input.markers.compareAndSet(stored.text, running))) {
    const again = await readMarker(input.markers);
    return refused(again.marker?.running ? 'aggregate_running' : 'marker_moved');
  }
  return {
    outcome: 'started',
    token: { run: input.run, since, candidate: input.candidate, merges, running },
  };
}

export type AggregateEnd =
  | { readonly outcome: 'advanced'; readonly lastGreen: string }
  | {
      readonly outcome: 'kept';
      readonly reason: 'not_green' | 'green_unbound' | 'narrowed' | 'breadth_unknown';
    }
  | { readonly outcome: 'refused'; readonly reason: 'marker_moved' };

/**
 * Whether the plan covers the full breadth of the candidate's tree: every group and test the stack
 * adapter names for every path of the tree (the broad answer, as a broad plan asks it) is planned
 * whole. A plan narrowed by the change of the window (a merge reverted later leaves no trace in the
 * window's difference) is `narrowed`; an adapter that cannot answer is `breadth_unknown`.
 */
async function breadth(
  repository: GitRepository,
  adapter: StackAdapter,
  candidate: string,
  plan: BasePlan,
): Promise<'narrowed' | 'breadth_unknown' | null> {
  const listing = await gitText(repository, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    '--full-tree',
    candidate,
  ]);
  const paths = listing
    .split('\0')
    .filter((path) => path.length > 0)
    .sort();
  const answer = await adapter.affected(paths);
  if (answer.outcome !== 'answered') return 'breadth_unknown';
  const members = new Map<string, Set<string>>();
  const steps = new Map(plan.steps.map((step) => [step.id, step]));
  for (const group of plan.groups)
    members.set(
      group.group,
      new Set(group.steps.flatMap((step) => steps.get(step)?.members ?? [])),
    );
  const planned = new Set([...members.values()].flatMap((set) => [...set]));
  const whole = answer.output.groups.every((group) =>
    group.members.every((member) => members.get(group.group)?.has(member) === true),
  );
  const tests = answer.output.tests.every((test) => planned.has(test.path));
  return whole && tests ? null : 'narrowed';
}

/**
 * Ends a started run. Only from this run's own `running` marker: a green record of this run, bound
 * to head = candidate and base = start (admission binds the changed paths to Git's difference of
 * the two), whose approval runs every group and whose plan holds every group and test the stack
 * adapter names for the whole tree, moves `lastGreen` to the candidate; anything else frees
 * the marker and keeps `lastGreen`.
 */
export async function finishAggregate(input: {
  readonly markers: MarkerStore;
  readonly store: EvidenceStore;
  readonly approvals: ApprovalStore;
  /** The repository and the trusted stack adapter bound to the candidate's tree. */
  readonly repository: GitRepository;
  readonly adapter: StackAdapter;
  readonly token: AggregateToken;
  /** The green record's digest of the run, or `null` when it did not pass. */
  readonly green: string | null;
  readonly now?: () => Date;
}): Promise<AggregateEnd> {
  const now = input.now ?? (() => new Date());
  const { token } = input;
  const stored = await readMarker(input.markers);
  if (stored.text !== token.running || stored.marker === null)
    return { outcome: 'refused', reason: 'marker_moved' };
  let kept: Extract<AggregateEnd, { outcome: 'kept' }>['reason'] | null = null;
  if (input.green === null) kept = 'not_green';
  else {
    const record = await readGreenRecord(input.store, input.green).catch(() => null);
    if (
      record === null ||
      record.run !== token.run ||
      record.binding.head !== token.candidate ||
      record.binding.base !== token.since
    )
      kept = 'green_unbound';
    else {
      const approval = await readApproval(input.approvals, record.approval).catch(() => null);
      const plan = await readStoredRecord(
        input.approvals,
        record.binding.basePlan,
        'base-plan',
      ).catch(() => null);
      if (approval === null || plan === null) kept = 'green_unbound';
      else if (approval.decisions.some((entry) => entry.decision !== 'run')) kept = 'narrowed';
      else kept = await breadth(input.repository, input.adapter, token.candidate, plan);
    }
  }
  const at = now().toISOString();
  const next = markerText({
    schemaVersion: 1,
    kind: 'marker',
    revision: stored.marker.revision + 1,
    lastGreen: kept === null ? token.candidate : stored.marker.lastGreen,
    running: null,
    updatedAt: at,
  });
  if (!(await input.markers.compareAndSet(stored.text, next)))
    return { outcome: 'refused', reason: 'marker_moved' };
  return kept === null
    ? { outcome: 'advanced', lastGreen: token.candidate }
    : { outcome: 'kept', reason: kept };
}

/**
 * The operator frees the `running` marker of `run` (a run that ended without finishing); the last
 * green commit stays. Never automatic.
 */
export async function releaseAggregate(input: {
  readonly markers: MarkerStore;
  readonly run: string;
  readonly now?: () => Date;
}): Promise<'released' | 'not_running' | 'marker_moved'> {
  const now = input.now ?? (() => new Date());
  const stored = await readMarker(input.markers);
  if (stored.marker?.running?.run !== input.run) return 'not_running';
  const at = now().toISOString();
  const next = markerText({
    ...stored.marker,
    revision: stored.marker.revision + 1,
    running: null,
    updatedAt: at,
  });
  return (await input.markers.compareAndSet(stored.text, next)) ? 'released' : 'marker_moved';
}
