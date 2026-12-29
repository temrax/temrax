// Per-delivery measurements of the accepted events, independent of the delivery predicate.
import type { AmendmentPayload, ObserverEvent } from '@temrax/schema/observer-event';
import { closedSpans, type DeliveryAnalysis } from './analysis.ts';
import { OPERATION_SOURCE } from './operation.ts';
import type { SizeClass } from './process-events.ts';

type Span = Extract<ObserverEvent, { kind: 'time_span' }>;
type Interval = { readonly from: number; readonly to: number };
type Findings = { readonly blocker: number; readonly major: number; readonly minor: number };
export const TARGET_SECONDS = 30 * 60;

function reviews(events: readonly ObserverEvent[]) {
  const results = new Map<string, Findings>();
  const rounds = new Map<string, string>();
  const assignments = new Map<string, string>();
  let conflictingCounts = false;
  let conflictingRounds = false;
  for (const event of events) {
    if (
      event.kind !== 'review_outcome' ||
      event.payload.operation !== 'review' ||
      event.payload.status !== 'finished'
    )
      continue;
    const { result, findings } = event.payload;
    const earlier = results.get(result);
    if (
      earlier &&
      (earlier.blocker !== findings.blocker ||
        earlier.major !== findings.major ||
        earlier.minor !== findings.minor)
    )
      conflictingCounts = true;
    results.set(result, findings);
    if (event.schemaVersion !== 2) continue;
    const { binding, round } = event.payload;
    if (!binding || round === null) continue;
    const assignment = JSON.stringify([
      binding.repository,
      binding.pullRequest,
      event.context.role,
      round,
    ]);
    if (
      (rounds.has(assignment) && rounds.get(assignment) !== result) ||
      (assignments.has(result) && assignments.get(result) !== assignment)
    )
      conflictingRounds = true;
    rounds.set(assignment, result);
    assignments.set(result, assignment);
  }
  const total = { blocker: 0, major: 0, minor: 0 };
  for (const counts of results.values()) {
    total.blocker += counts.blocker;
    total.major += counts.major;
    total.minor += counts.minor;
  }
  return {
    reviewRounds:
      !conflictingRounds && rounds.size > 0 && assignments.size === results.size
        ? rounds.size
        : null,
    findings:
      !conflictingCounts && results.size > 0 && Object.values(total).every(Number.isSafeInteger)
        ? total
        : null,
    conflictingRounds,
    conflictingCounts,
  };
}

type Classes = Partial<Record<AmendmentPayload['class'], number>>;

function amendments(events: readonly ObserverEvent[]) {
  const counts: Partial<Record<AmendmentPayload['subject'], Classes>> = {};
  for (const event of events) {
    if (event.kind !== 'amendment' || event.source.adapter !== OPERATION_SOURCE) continue;
    const { subject, class: name } = event.payload;
    const classes = (counts[subject] ??= {});
    classes[name] = (classes[name] ?? 0) + 1;
  }
  return Object.keys(counts).length === 0 ? null : counts;
}

function intervalOf(span: { start: Span; seconds: number }): Interval {
  const from = Date.parse(span.start.occurredAt!);
  return { from, to: from + span.seconds * 1000 };
}

function duration(interval: Interval | null): number | null {
  return interval === null ? null : (interval.to - interval.from) / 1000;
}

// Count each instant once, even when different sources saw the same interval.
function coveredMs(intervals: readonly Interval[], within?: Interval): number {
  let cursor = within?.from ?? -Infinity;
  let total = 0;
  for (const interval of intervals.toSorted((a, b) => a.from - b.from)) {
    const end = Math.min(within?.to ?? Infinity, interval.to);
    total += Math.max(0, end - Math.max(cursor, interval.from));
    cursor = Math.max(cursor, end);
  }
  return total;
}

// A wait spanning readiness affects the two elapsed intervals by different amounts.
function withoutOwner(interval: Interval | null, waits: readonly Interval[]): number | null {
  if (!interval || waits.length === 0) return null;
  return (interval.to - interval.from - coveredMs(waits, interval)) / 1000;
}

function ciTime(spans: readonly Span[]) {
  const edges = spans.filter((event) => event.payload.phase === 'ci');
  // A local span ID is meaningful only within its source. A queue wait has a different phase.
  const sources = Map.groupBy(edges, (event) => event.source.adapter);
  const measured = [...sources.values()].flatMap((group) => closedSpans(group).closed);
  const seconds = measured.length ? coveredMs(measured.map(intervalOf)) / 1000 : null;
  const incomplete = edges.length !== measured.length * 2;
  // A later explicit workflow completion can replace the estimate for that same run attempt.
  const completed = new Set(
    measured.flatMap(({ start }) =>
      start.source.adapter === 'github-pull' ? [`e-${start.payload.span}`] : [],
    ),
  );
  const estimated = spans.some(
    (event) =>
      event.payload.phase === 'ci_estimated' &&
      (event.source.adapter !== 'github-pull' || !completed.has(event.payload.span)),
  );
  if (incomplete)
    return { seconds, gap: estimated ? 'ci_incomplete_and_estimated' : 'ci_incomplete' };
  if (estimated)
    return { seconds, gap: seconds === null ? 'ci_estimated_only' : 'ci_partly_estimated' };
  return { seconds, gap: seconds === null ? 'ci_not_measured' : null };
}

function times(
  spans: readonly Span[],
  start: number | null,
  mergedAt: string | null,
  confirmedAt?: string,
) {
  const readyEdges = spans.filter(
    (event) => event.payload.phase === 'ready_to_merge' && event.payload.activity === 'work',
  );
  const readySpans = closedSpans(readyEdges);
  const ready =
    readyEdges.length === 2 && readySpans.closed.length === 1
      ? intervalOf(readySpans.closed[0]!)
      : null;
  const ownerEdges = spans.filter((event) => event.payload.waitReason === 'owner');
  const owner = closedSpans(ownerEdges);
  const waits = ownerEdges.length === 2 * owner.closed.length ? owner.closed.map(intervalOf) : [];
  // A platform time can describe one delivery. Comparisons need the same clock for all of them.
  const elapsed = (at: string | null) => {
    const merge = at === null ? null : Date.parse(at);
    const work =
      start !== null && merge !== null && start <= merge ? { from: start, to: merge } : null;
    return {
      startToMergeSeconds: duration(work),
      startWithoutOwnerSeconds: withoutOwner(work, waits),
    };
  };
  const readyToMergeSeconds = duration(ready);
  const readyWithoutOwnerSeconds = withoutOwner(ready, waits);
  const compared = readyWithoutOwnerSeconds ?? readyToMergeSeconds;
  return {
    ...elapsed(confirmedAt ?? mergedAt),
    ...(confirmedAt && { comparisonTimes: elapsed(mergedAt) }),
    readyToMergeSeconds,
    readyWithoutOwnerSeconds,
    targetSeconds: TARGET_SECONDS,
    targetBasis:
      compared === null
        ? null
        : readyWithoutOwnerSeconds === null
          ? 'elapsed'
          : 'excluding_owner_wait',
    aboveTarget: compared === null ? null : compared > TARGET_SECONDS,
  } as const;
}

function recorded<T extends object>(values: T): T | null {
  return Object.keys(values).length === 0 ? null : values;
}

export type ProcessView = ReturnType<typeof processView>;

export function processView(
  item: DeliveryAnalysis,
  events: readonly ObserverEvent[],
  sizeClass: SizeClass | null | undefined,
) {
  const { roles, size, atStart, atMerge, mergedAt, startedAt, confirmedAt } = item.processFacts;
  const landedAt = confirmedAt ?? mergedAt;
  const { reviewRounds, findings, conflictingRounds, conflictingCounts } = reviews(events);
  const spans = events.filter((event): event is Span => event.kind === 'time_span');
  const start = startedAt === null ? null : Date.parse(startedAt);
  const elapsed = times(spans, start, mergedAt, confirmedAt);
  const ci = ciTime(spans);
  // The older time section retains the per-span sum for version 2 readers.
  const { ci: _sum, ...otherPhases } = item.secondsByPhase;
  const secondsByPhase = ci.seconds === null ? otherPhases : { ...otherPhases, ci: ci.seconds };
  const view = {
    roles: roles.length > 0 ? roles : null,
    secondsByPhase: recorded(secondsByPhase),
    waitSecondsByReason: recorded(item.waitSecondsByReason),
    reviewRounds,
    findings,
    interventionsByClass: item.interventions,
    amendments: amendments(events),
    size,
    sizeClass: sizeClass ?? null,
    ...(confirmedAt && { landedAt: confirmedAt }),
    ...(item.processFacts.mergedFromQueue &&
      confirmedAt &&
      mergedAt &&
      Date.parse(confirmedAt) > Date.parse(mergedAt) && {
        landingNote: 'Work done while the change waited in the merge queue is not counted.',
      }),
    ...elapsed,
    ciSeconds: ci.seconds,
    atStart,
    atMerge,
  };
  const gaps: Record<string, string> = {};
  if (!view.roles) gaps.roles = 'roles_not_recorded';
  roles.forEach((run, index) => {
    for (const [field, value] of Object.entries(run))
      if (value === null) gaps[`roles.${index}.${field}`] = `${field}_not_recorded`;
  });
  if (!view.secondsByPhase) gaps.secondsByPhase = 'no_closed_spans';
  if (!view.waitSecondsByReason) gaps.waitSecondsByReason = 'no_closed_waits';
  if (reviewRounds === null)
    gaps.reviewRounds = conflictingRounds ? 'conflicting_rounds' : 'rounds_not_recorded';
  if (!findings)
    gaps.findings = conflictingCounts ? 'conflicting_findings' : 'findings_unavailable';
  if (!item.interventions) gaps.interventionsByClass = 'interventions_unavailable';
  if (!view.amendments) gaps.amendments = 'amendments_not_recorded';
  if (!sizeClass) gaps.sizeClass = sizeClass === null ? 'conflicting_classes' : 'class_unknown';
  if (!size) gaps.size = 'git_size_unavailable';
  else if (size.additions === null) {
    gaps['size.additions'] = 'binary_change';
    gaps['size.deletions'] = 'binary_change';
  }
  if (view.startToMergeSeconds === null)
    gaps.startToMergeSeconds =
      landedAt === null ? 'merge_unknown' : start === null ? 'start_unknown' : 'start_after_merge';
  if (view.readyToMergeSeconds === null) {
    gaps.readyToMergeSeconds = 'ready_interval_unknown';
    gaps.targetBasis = gaps.aboveTarget = 'ready_interval_unknown';
  }
  if (view.startWithoutOwnerSeconds === null)
    gaps.startWithoutOwnerSeconds = gaps.startToMergeSeconds ?? 'owner_wait_unknown';
  if (view.readyWithoutOwnerSeconds === null)
    gaps.readyWithoutOwnerSeconds = gaps.readyToMergeSeconds ?? 'owner_wait_unknown';
  if (ci.gap) gaps.ciSeconds = ci.gap;
  for (const key of ['atStart', 'atMerge'] as const) {
    const state = view[key];
    if (!state) gaps[key] = 'process_state_unavailable';
    else
      for (const [group, digest] of Object.entries(state.groups))
        if (!digest) gaps[`${key}.groups.${group}`] = 'group_empty';
  }
  if (!atStart && atMerge) gaps.atStart = start === null ? 'start_unknown' : 'landing_time_unknown';
  return { ...view, gaps };
}
