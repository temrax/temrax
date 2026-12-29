// The parts of a process record that need the same attribution and Git snapshot as the analysis.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import { instant } from './event-content.ts';
import { confirmedLanding, mergedFromQueue } from './landing-times.ts';
import type { DeliveryFacts } from './predicates.ts';
import type { ChangeSize, ProcessRevision, ProcessState } from './process-state.ts';
import { WINDOW_SOURCE } from './work-windows.ts';

export interface RoleRun {
  readonly role: string | null;
  readonly client: string | null;
  readonly model: string | null;
  readonly effort: string | null;
}

export interface ProcessFacts {
  readonly roles: readonly RoleRun[];
  /** The first recorded work, or the explicit start of the delivery. */
  readonly startedAt: string | null;
  readonly mergedAt: string | null;
  /** Display and elapsed duration only. Work windows keep their original endpoint. */
  readonly confirmedAt?: string;
  readonly mergedFromQueue?: boolean;
  /** Time to order a landing against a mark, preferring the platform over Git's clock. */
  readonly comparisonAt: string | null;
  readonly size: ChangeSize | null;
  readonly atStart: ProcessState | null;
  readonly atMerge: ProcessState | null;
}

type Outcome = Extract<ObserverEvent, { kind: 'review_outcome' }>;
type Usage = Extract<ObserverEvent, { kind: 'usage' }>;

function unique(values: readonly (string | undefined)[]) {
  const seen = new Set(values.filter((value) => value !== undefined));
  return seen.size === 1 ? [...seen][0]! : null;
}

// Link only projections of the same job. A profile says which model ran, but the provider
// does not identify a client. An attempt can have run a different model from the final one.
export function roleRuns(
  events: readonly ObserverEvent[],
  attributedRole: (event: Usage) => string | undefined,
  resultOf: (event: Usage) => string | undefined,
): RoleRun[] {
  const results = new Map<string, Outcome[]>();
  const roles = new Set<string>();
  const runs = new Map<string, RoleRun>();
  function add(run: RoleRun) {
    runs.set(JSON.stringify(run), run);
  }
  for (const event of events) {
    if (event.kind === 'review_outcome') {
      const key = event.payload.result;
      const group = results.get(key) ?? [];
      group.push(event);
      results.set(key, group);
    }
    if (event.kind === 'time_span' && event.context.role) roles.add(event.context.role);
  }
  // One result is one run, however many records name it. What they disagree about stays open.
  for (const group of results.values()) {
    const role = unique(group.map((event) => event.context.role));
    if (role !== null) roles.add(role);
    const profiles = group.flatMap((event) =>
      event.schemaVersion === 2 && event.payload.profile ? [event.payload.profile] : [],
    );
    if (profiles.length > 0)
      add({
        role,
        client: unique(group.map((event) => event.context.client)),
        model: unique(profiles.map((profile) => profile.model)),
        effort: unique(profiles.map((profile) => profile.effort)),
      });
  }
  for (const event of events) {
    if (event.kind !== 'usage' || event.source.adapter === 'router-job-record') continue;
    const group = results.get(resultOf(event) ?? '') ?? [];
    const role =
      event.context.role ?? attributedRole(event) ?? unique(group.map((item) => item.context.role));
    const client = event.context.client ?? null;
    const model = event.payload.model;
    const effort = event.schemaVersion === 2 ? event.payload.effort : null;
    add({ role, client, model, effort });
  }
  for (const run of runs.values()) if (run.role !== null) roles.delete(run.role);
  for (const role of roles) {
    const clients = events
      .filter((event) => event.context.role === role)
      .map((event) => event.context.client);
    add({ role, client: unique(clients), model: null, effort: null });
  }
  return [...runs.keys()].sort().map((key) => runs.get(key)!);
}

function deliveryStart(
  events: readonly ObserverEvent[],
  worked: ReadonlyMap<string, number>,
): number | null {
  let start: number | null = null;
  for (const event of events) {
    if (event.kind !== 'time_span' || event.occurredAt === null) continue;
    const { phase, activity, edge } = event.payload;
    if (phase !== 'delivery' || activity !== 'work' || edge !== 'start') continue;
    // A window can open long before anybody works in it.
    const at =
      event.source.adapter === WINDOW_SOURCE
        ? worked.get(event.payload.span)
        : Date.parse(event.occurredAt);
    if (at === undefined) continue;
    if (start === null || at < start) start = at;
  }
  return start;
}

function state(revision: ProcessRevision | undefined): ProcessState | null {
  return revision ? { commit: revision.commit, groups: revision.groups } : null;
}

interface ObservedRevision extends ProcessRevision {
  readonly landedAt: number | null;
}

// A Git merge record carries the committer date. The platform records the actual landing,
// including the end of a successful queue stay. Other deliveries can bracket this one's start.
export function observedHistory(
  history: readonly ProcessRevision[],
  events: readonly ObserverEvent[],
): ObservedRevision[] {
  const times = new Map<string, number | null>();
  for (const event of events) {
    if (
      event.kind !== 'merge' ||
      event.source.adapter !== 'github-pull' ||
      event.occurredAt === null ||
      event.context.delivery !== event.payload.delivery
    )
      continue;
    const { commit } = event.payload;
    const at = Date.parse(event.occurredAt);
    const previous = times.get(commit);
    times.set(commit, previous === undefined || previous === at ? at : null);
  }
  return history.map((revision) => ({ ...revision, landedAt: times.get(revision.commit) ?? null }));
}

export interface HistoryIndex {
  readonly byCommit: ReadonlyMap<string, number>;
  readonly landed: readonly { readonly index: number; readonly landedAt: number }[];
  readonly monotonic: boolean;
}

export function indexHistory(history: readonly ObservedRevision[]): HistoryIndex {
  const byCommit = new Map<string, number>();
  const landed: { readonly index: number; readonly landedAt: number }[] = [];
  let monotonic = true;
  let lastLanded = -Infinity;
  for (const [index, revision] of history.entries()) {
    if (!byCommit.has(revision.commit)) byCommit.set(revision.commit, index);
    if (revision.landedAt !== null) {
      if (revision.landedAt < lastLanded) monotonic = false;
      lastLanded = revision.landedAt;
      landed.push({ index, landedAt: revision.landedAt });
    }
  }
  return { byCommit, landed, monotonic };
}

function revisionAtStart(
  history: readonly ObservedRevision[],
  start: number,
  end: number,
  indexed?: HistoryIndex,
) {
  // Both sides of the boundary must be known. An unobserved commit in between could
  // have landed on either side of the start, even if its parent is known to have landed.
  if (indexed !== undefined && indexed.monotonic) {
    const { landed } = indexed;
    let lo = 0;
    let hi = landed.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (landed[mid]!.landedAt <= start) lo = mid + 1;
      else hi = mid;
    }
    const before = lo > 0 ? landed[lo - 1]!.index : -1;
    const after = lo < landed.length ? landed[lo]!.index : history.length;
    if (after === history.length || (end >= 0 && after > end)) return undefined;
    return before >= 0 && after === before + 1 ? history[before] : undefined;
  }
  let before = -1;
  let after = history.length;
  for (const [index, revision] of history.entries()) {
    if (revision.landedAt === null) continue;
    if (revision.landedAt <= start) before = index;
    else after = Math.min(after, index);
  }
  if (after === history.length || (end >= 0 && after > end)) return undefined;
  return before >= 0 && after === before + 1 ? history[before] : undefined;
}

export function gitFacts(
  delivery: DeliveryFacts,
  events: readonly ObserverEvent[],
  history: readonly ObservedRevision[],
  worked: ReadonlyMap<string, number>,
  indexed?: HistoryIndex,
): Omit<ProcessFacts, 'roles'> {
  // Keep the Git endpoint separate from the display time and observed landing order.
  const merges = new Map<string, Set<number>>();
  const record = (commit: string, at: string) => {
    const instants = merges.get(commit) ?? new Set<number>();
    instants.add(Date.parse(at));
    merges.set(commit, instants);
  };
  for (const event of events)
    if (event.kind === 'merge' && event.schemaVersion === 2 && event.occurredAt !== null)
      record(event.payload.commit, event.occurredAt);
  for (const merge of delivery.merges) record(merge.commit, merge.mergedAt);
  const start = deliveryStart(events, worked);
  const landing = merges.size === 1 ? [...merges][0] : undefined;
  const gitTime = landing?.[1].size === 1 ? [...landing[1]][0]! : null;
  const end =
    landing === undefined
      ? -1
      : indexed !== undefined
        ? (indexed.byCommit.get(landing[0]) ?? -1)
        : history.findIndex((revision) => revision.commit === landing[0]);
  const last = history[end];
  const first = start === null ? undefined : revisionAtStart(history, start, end, indexed);
  const mergedAt = gitTime === null ? null : new Date(gitTime).toISOString();
  const platform = events.flatMap((event) =>
    event.kind === 'merge' &&
    event.source.adapter === 'github-pull' &&
    event.payload.commit === landing?.[0] &&
    event.payload.delivery === delivery.delivery &&
    event.occurredAt !== null
      ? [instant(event.occurredAt)]
      : [],
  );
  const merge = delivery.merges.length === 1 ? delivery.merges[0] : undefined;
  const confirmedAt =
    platform.length && merge && merge.pullRequest !== null
      ? confirmedLanding(events)(merge)
      : undefined;
  return {
    startedAt: start === null ? null : new Date(start).toISOString(),
    mergedAt,
    ...(confirmedAt &&
      merge && { confirmedAt, mergedFromQueue: mergedFromQueue(events, merge, confirmedAt) }),
    comparisonAt: platform.length === 0 ? mergedAt : unique(platform),
    size: end > 0 ? last!.size : null,
    atStart: state(first),
    atMerge: state(last),
  };
}
