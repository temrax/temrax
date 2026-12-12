// The aggregate run (REQ-VERIFY-014, REQ-VERIFY-015 single-user part): one at a time over every
// clone of a repository, through the marker store, checking every merge since the last green
// marker in one plan from the marker to the candidate. It starts only on the owner's assignment;
// `collection.recommendAfter` only recommends. Only a green run bound to exactly its window moves
// the marker, and only from its own `running` state.
import { ConfigRefusal, operationSettings, type EffectiveConfig } from '@temrax/core/config';
import type { EvidenceStore, MarkerStore, StackAdapter } from '@temrax/core/evidence';
import type { BasePlan, Marker, MarkerHolder, PlanBinding } from '@temrax/schema/verify';
import { readApproval, readStoredRecord, type ApprovalStore } from './approval-store.ts';
import { bindingDifferences } from './binding.ts';
import { canonicalText, checkedRecord, readCanonicalRecord } from './canonical.ts';
import { gitText, isAncestor, resolveCommit, treeOf, type GitRepository } from './git.ts';
import { planChange } from './selection.ts';
import { checkGreenRecord, readGreenRecord } from './green-record.ts';
import { baseConfiguration } from './provenance.ts';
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
    const marker = readCanonicalRecord(text, 'marker');
    if (marker.schemaVersion !== 1) throw new VerifyRefusal('marker_store_broken');
    return { text, marker };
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
        | 'team_aggregate_server_only'
        | 'configuration_refused'
        | 'unassigned'
        | 'unbound_candidate'
        | 'assignment_mismatch'
        | 'since_not_ancestor'
        | 'nothing_to_check'
        | 'marker_moved';
    };

/** Local callers cannot turn an owner's assignment into a team CI job. */
export function localAggregateRefusal(config: EffectiveConfig) {
  return operationSettings(config).mode === 'team'
    ? ({ outcome: 'refused', reason: 'team_aggregate_server_only' } as const)
    : null;
}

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
  const refused = (reason: Extract<AggregateStart, { outcome: 'refused' }>['reason']) =>
    ({ outcome: 'refused', reason }) as const;
  // Direct callers have no CLI preflight. The assigned start must equal the marker's base below.
  if (input.assignment !== null) {
    try {
      const base = await baseConfiguration(input.repository, input.assignment.since);
      const refusal = localAggregateRefusal(base.config);
      if (refusal) return refusal;
    } catch (error) {
      if (!(error instanceof ConfigRefusal)) throw error;
      return refused(
        error.code === 'unsupported_source' ? 'since_not_ancestor' : 'configuration_refused',
      );
    }
  }
  const stored = await readMarker(input.markers);
  if (stored.marker?.running) return refused('aggregate_running');
  // The threshold only recommends: without the owner's assignment nothing starts.
  if (input.assignment === null) return refused('unassigned');
  if ((await resolveCommit(input.repository, input.candidate)) !== input.candidate)
    return refused('unbound_candidate');
  const since = stored.marker?.lastGreen ?? input.assignment.since;
  if (input.assignment.candidate !== input.candidate || input.assignment.since !== since)
    return refused('assignment_mismatch');
  if (since === input.candidate) return refused('nothing_to_check');
  if (!(await isAncestor(input.repository, since, input.candidate)))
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
 * Whether the plan covers the full breadth of the candidate's tree. The planner is the authority:
 * `planChange` plans, with the trusted stack adapter bound to that tree and the plan's own
 * configuration, profile and contract head, a change of every path of the tree (a merge that a later
 * one reverted leaves no trace in the window's difference, so the breadth is the whole tree), without
 * test graphs. Every step it plans must be a step of the plan, by identity (identity holds the
 * members, so a narrowed step is another step). A plan that misses one is `narrowed`; a planner
 * that cannot plan it is `breadth_unknown`.
 */
async function breadth(
  input: { readonly repository: GitRepository; readonly adapter: StackAdapter },
  approvals: ApprovalStore,
  candidate: string,
  plan: BasePlan,
  binding: PlanBinding,
): Promise<'narrowed' | 'breadth_unknown' | null> {
  const contract = await readStoredRecord(approvals, binding.contract, 'contract-head').catch(
    () => null,
  );
  if (contract === null) return 'breadth_unknown';
  let broad: Awaited<ReturnType<typeof planChange>>;
  try {
    const listing = await gitText(input.repository, [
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
    broad = await planChange({
      adapter: input.adapter,
      base: plan.base,
      tree: await treeOf(input.repository, candidate),
      treePaths: paths,
      changed: paths,
      configuration: { digest: plan.configuration, unknownPolicy: plan.unknownPolicy },
      profile: binding.profile,
      contract,
      graphs: { sources: [], cache: null },
    });
  } catch {
    return 'breadth_unknown';
  }
  if (broad.outcome !== 'planned') return 'breadth_unknown';
  const held = new Set(plan.steps.map((step) => step.id));
  return broad.basePlan.steps.every((step) => held.has(step.id)) ? null : 'narrowed';
}

/** Team planning checks the complete approved selection before any listing can run. */
export async function approvedAggregatePlan(input: {
  readonly repository: GitRepository;
  readonly adapter: StackAdapter;
  readonly approvals: ApprovalStore;
  readonly approval: string;
  readonly plan: BasePlan;
  readonly binding: PlanBinding;
}) {
  const { plan, binding, approvals } = input;
  const approval = await readApproval(approvals, input.approval);
  if (
    approval?.schemaVersion !== 3 ||
    approval.subject !== null ||
    bindingDifferences(approval.binding, binding).length ||
    approval.decisions.length !== plan.groups.length ||
    !plan.groups.every((group) =>
      approval.decisions.some((entry) => entry.group === group.group && entry.decision === 'run'),
    )
  )
    return false;
  return (await breadth(input, approvals, binding.head, plan, binding)) === null;
}

/**
 * Ends a started run. Only from this run's own `running` marker: a green record of this run, bound
 * to head = candidate and base = start (admission binds the changed paths to Git's difference of
 * the two), whose approval runs every group and whose plan holds every step the planner plans for a
 * change of every path of the tree, moves `lastGreen` to the candidate; anything else frees
 * the marker and keeps `lastGreen`.
 */
export async function finishAggregate(input: {
  readonly markers: MarkerStore;
  readonly store: EvidenceStore;
  readonly approvals: ApprovalStore;
  /** Absolute folder of the run journals that holds the run's journal. */
  readonly journal: string;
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
      // A green record the run wrote: every obligation of its approval with a receipt of the run (a
      // known-failing step left out, a broken receipt: the window was not checked whole).
      const checked = await checkGreenRecord(
        { store: input.approvals, evidence: input.store, journal: input.journal },
        input.green,
      ).catch(() => null);
      if (checked === null || checked.outcome !== 'valid') kept = 'green_unbound';
      else if (checked.approval.decisions.some((entry) => entry.decision !== 'run'))
        kept = 'narrowed';
      else
        kept = await breadth(input, input.approvals, token.candidate, checked.plan, record.binding);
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
