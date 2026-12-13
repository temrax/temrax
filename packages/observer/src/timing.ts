import {
  timingPhases,
  intervalSeconds,
  type TimingInterval,
  type TimingPhase,
  type PhaseTimes,
  type PhaseTime,
  type DeliveryTiming,
  type TimingReport,
  type ObserverEvent,
  type TeamEvent,
} from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';

type Edge = Extract<ObserverEvent, { kind: 'time_span' }>;
type TimingPayload = Extract<TeamEvent, { kind: 'timing' }>['payload'];

// A time is useful only within the source that witnessed both of its edges.
function fromEdges(edges: Edge[], rounds: Map<string, number | null>): TimingInterval | null {
  const first = edges.find((edge) => edge.payload.edge === 'start');
  const last = edges.find((edge) => edge.payload.edge === 'end');
  if (
    edges.length !== 2 ||
    !first?.occurredAt ||
    !last?.occurredAt ||
    Date.parse(first.occurredAt) > Date.parse(last.occurredAt)
  )
    return null;
  const { span, phase, activity, waitReason } = first.payload;
  if (last.payload.activity !== activity || last.payload.waitReason !== waitReason) return null;
  const { adapter } = first.source;
  const times = { start: first.occurredAt, end: last.occurredAt };
  const run = first.context.run;
  if (
    adapter === 'github-pull' &&
    phase === 'queue' &&
    activity === 'wait' &&
    waitReason === 'ci'
  ) {
    const match = /^pr-[1-9][0-9]*-queue-[1-9][0-9]*-(drop|merge)$/u.exec(span);
    if (!match) return null;
    return {
      ...times,
      id: sha256(span),
      phase,
      estimated: false,
      outcome: match[1] === 'drop' ? 'drop' : 'merge',
      round: null,
      attempts: null,
    };
  }
  if (!run || !/^[a-f0-9]{64}$/u.test(run)) return null;
  if (adapter === 'review-timing' && (phase === 'review' || phase === 'review_wait')) {
    const round = rounds.get(run);
    const match = /^(0|[1-9][0-9]?)-[a-f0-9]{60}$/u.exec(span);
    if (
      !round ||
      !match ||
      Number(match[1]) > 64 ||
      (phase === 'review' ? activity !== 'work' : waitReason !== 'slot')
    )
      return null;
    return {
      ...times,
      id: run,
      phase,
      estimated: false,
      outcome: null,
      round,
      attempts: Number(match[1]),
    };
  }
  if (
    adapter === 'group-timing' &&
    activity === 'work' &&
    /^(gate|group_ci)(_estimated)?$/u.test(phase)
  ) {
    return {
      ...times,
      id: run,
      phase: phase.startsWith('gate') ? 'gate' : 'group_ci',
      estimated: phase.endsWith('_estimated'),
      outcome: null,
      round: null,
      attempts: null,
    };
  }
  return null;
}

function reviewResults(
  events: readonly (ObserverEvent | TeamEvent)[],
  finished?: ReadonlySet<string>,
) {
  const rounds = new Map<string, number | null>();
  const assignments = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'review_outcome') continue;
    const payload = event.payload;
    // Legacy team outcomes omit status. Only a positive completion fact from the
    // private journal makes a result eligible for timing in the team projection.
    if ('operation' in payload) {
      if (payload.operation !== 'review' || payload.status !== 'finished') continue;
    } else if (!finished?.has(payload.result)) continue;
    const round = 'round' in payload ? payload.round : null;
    if (!round) {
      if (!rounds.has(payload.result)) rounds.set(payload.result, null);
      continue;
    }
    const assignment = JSON.stringify([
      'assignment' in payload ? payload.assignment : 'binding' in payload ? payload.binding : null,
      event.context.role,
      round,
    ]);
    const previous = assignments.get(payload.result);
    if (previous === undefined) {
      assignments.set(payload.result, assignment);
      rounds.set(payload.result, round);
    } else if (previous !== assignment) rounds.set(payload.result, null);
  }
  return rounds;
}

export function workflowExpectation(event: ObserverEvent) {
  if (event.kind !== 'gap' || event.payload.dimension !== 'time') return null;
  const { adapter } = event.source;
  const { run } = event.context;
  if (!run || !/^[a-f0-9]{64}$/u.test(run)) return null;
  if (adapter === 'group-gate-gap') return { expected: 'gate', id: run } as const;
  if (adapter === 'group-ci-gap') return { expected: 'group_ci', id: run } as const;
  return null;
}

function edgeGroups(events: readonly ObserverEvent[]) {
  const grouped = new Map<string, Edge[]>();
  for (const event of events) {
    const { adapter } = event.source;
    if (
      event.kind !== 'time_span' ||
      (adapter !== 'review-timing' && adapter !== 'group-timing' && adapter !== 'github-pull')
    )
      continue;
    const key = JSON.stringify([
      event.stream,
      event.context.delivery,
      adapter,
      event.context.run,
      event.payload.phase,
      event.payload.span,
    ]);
    const group = grouped.get(key) ?? [];
    group.push(event);
    grouped.set(key, group);
  }
  return grouped.values();
}

// Retire the original private gap only after both measured edges of this
// attempt agree. Estimates and completions on another delivery cannot close it.
export function resolvedWorkflowGaps(events: readonly ObserverEvent[]) {
  const key = (event: ObserverEvent, phase: string, id: string) =>
    JSON.stringify([event.stream, event.context.delivery, phase, id]);
  const pending = new Map<string, string>();
  for (const event of events) {
    const fact = workflowExpectation(event);
    if (fact) pending.set(event.eventId, key(event, fact.expected, fact.id));
  }
  const resolved = new Set<string>();
  if (!pending.size) return resolved;
  const completed = new Set<string>();
  for (const edges of edgeGroups(events)) {
    if (edges[0]!.source.adapter !== 'group-timing') continue;
    const item = fromEdges(edges, new Map());
    if (item && !item.estimated) completed.add(key(edges[0]!, item.phase, item.id));
  }
  for (const [id, identity] of pending) if (completed.has(identity)) resolved.add(id);
  return resolved;
}

export function timingFacts(events: readonly ObserverEvent[], rounds = reviewResults(events)) {
  const facts: TimingPayload[] = [];
  for (const id of rounds.keys()) facts.push({ expected: 'review', id });
  for (const event of events) {
    const expected = workflowExpectation(event);
    if (expected) facts.push(expected);
    if (
      event.kind === 'gap' &&
      event.source.adapter === 'ci-disabled' &&
      event.payload.reason === 'missing_source'
    )
      facts.push({ gap: 'ci_unavailable' });
  }
  for (const edges of edgeGroups(events)) {
    const interval = fromEdges(edges, rounds);
    if (interval) facts.push(interval);
  }
  return facts;
}

function phases(measure: (phase: TimingPhase) => PhaseTime): PhaseTimes {
  return Object.fromEntries(timingPhases.map((name) => [name, measure(name)])) as PhaseTimes;
}

function deliveryTime(
  delivery: string,
  facts: readonly TimingPayload[],
  rounds: Map<string, number | null>,
): DeliveryTiming {
  const disabled = facts.some((item) => 'gap' in item);
  // A measured completion replaces the same estimate. Conflicting copies cannot
  // establish an interval, even if two writers chose different event identifiers.
  const workflows = { gate: new Set<string>(), group_ci: new Set<string>() };
  const distinct = new Map<string, TimingInterval | null>();
  for (const fact of facts) {
    if ('gap' in fact) continue;
    if ('expected' in fact) {
      if (fact.expected !== 'review') workflows[fact.expected].add(fact.id);
      continue;
    }
    if (fact.phase === 'gate' || fact.phase === 'group_ci') workflows[fact.phase].add(fact.id);
    const key = fact.phase + '/' + fact.id;
    const prior = distinct.get(key);
    if (prior === undefined || (prior?.estimated && !fact.estimated)) distinct.set(key, fact);
    else if (
      prior &&
      prior.estimated === fact.estimated &&
      (prior.start !== fact.start ||
        prior.end !== fact.end ||
        prior.round !== fact.round ||
        prior.outcome !== fact.outcome ||
        prior.attempts !== fact.attempts)
    )
      distinct.set(key, null);
  }
  const intervals = [...distinct.values()]
    .filter((i): i is TimingInterval => i !== null)
    .filter((i) => i.round === null || rounds.get(i.id) === i.round)
    .sort(
      (a, b) =>
        Date.parse(a.start) - Date.parse(b.start) ||
        a.id.localeCompare(b.id) ||
        a.phase.localeCompare(b.phase),
    );
  const stays = intervals.filter((i) => i.phase === 'queue');
  const totals = phases((phase) => {
    const own = intervals.filter((i) => i.phase === phase);
    const closed = own.filter((i) => !i.estimated);
    const review = phase === 'review' || phase === 'review_wait';
    const workflow = phase === 'gate' || phase === 'group_ci';
    const expected = review
      ? rounds.size || null
      : workflow
        ? stays.some((i) => i.outcome === 'drop')
          ? null
          : workflows[phase].size || null
        : stays.length || null;
    const covered = closed.length;
    const missing = expected !== null && covered < expected;
    const gap =
      covered === 0
        ? own.length
          ? 'estimated'
          : workflow && disabled
            ? 'ci_unavailable'
            : 'missing_time'
        : missing || own.length !== covered || (workflow && stays.some((i) => i.outcome === 'drop'))
          ? 'partial'
          : null;
    return { seconds: intervalSeconds(closed), covered, expected, gap };
  });
  return { delivery, intervals, phases: totals };
}

export function privateTime(delivery: string, events: readonly ObserverEvent[]) {
  const rounds = reviewResults(events);
  return deliveryTime(delivery, timingFacts(events, rounds), rounds);
}
export function teamTime(delivery: string, events: readonly TeamEvent[]) {
  const facts = events.flatMap((event) => (event.kind === 'timing' ? [event.payload] : []));
  const finished = new Set(
    facts.flatMap((fact) => ('expected' in fact && fact.expected === 'review' ? [fact.id] : [])),
  );
  return deliveryTime(delivery, facts, reviewResults(events, finished));
}

export function timingReport(deliveries: readonly DeliveryTiming[]): TimingReport {
  const totals = phases((phase) => {
    const rows = deliveries.map((d) => d.phases[phase]);
    const covered = rows.reduce((n, r) => n + r.covered, 0);
    const expected =
      rows.length && rows.every((r) => r.expected !== null)
        ? rows.reduce((n, r) => n + r.expected!, 0)
        : null;
    const seconds = covered ? rows.reduce((n, r) => n + (r.seconds ?? 0), 0) : null;
    const gap = covered
      ? rows.some((r) => r.gap)
        ? 'partial'
        : null
      : rows.some((r) => r.gap === 'ci_unavailable')
        ? 'ci_unavailable'
        : rows.some((r) => r.gap === 'estimated')
          ? 'estimated'
          : 'missing_time';
    return { seconds, covered, expected, gap };
  });
  return { deliveries, totals };
}

export function timedSource(event: Edge) {
  return event.source.adapter === 'review-timing' || event.source.adapter === 'group-timing';
}

type ClosedSpan = { readonly start: Edge; readonly end: string; readonly seconds: number };

/** Combine independent clocks before computing time shares for a delivery. */
export function phaseTotals(
  closed: readonly ClosedSpan[],
  measured: readonly TimingInterval[],
  turn: number | null,
) {
  const secondsByPhase = new Map<string, number>();
  const add = (phase: string, seconds: number) =>
    secondsByPhase.set(phase, (secondsByPhase.get(phase) ?? 0) + seconds);
  // A manually emitted span and a job or workflow can witness the same work.
  // Keep their endpoints until the union, including any disjoint portions.
  const ranges = new Map<string, { start: string; end: string }[]>();
  const include = (phase: string, start: string, end: string) => {
    const group = ranges.get(phase) ?? [];
    group.push({ start, end });
    ranges.set(phase, group);
  };
  for (const item of measured)
    if (!item.estimated && item.phase !== 'queue') include(item.phase, item.start, item.end);
  for (const { start, end, seconds } of closed) {
    if (timedSource(start)) continue;
    const { phase } = start.payload;
    // Without a measured clock for this phase, retain the existing role-time sum.
    if (ranges.has(phase)) include(phase, start.occurredAt!, end);
    else add(phase, seconds);
  }
  for (const [phase, intervals] of ranges) secondsByPhase.set(phase, intervalSeconds(intervals)!);
  if (turn !== null) add('turn', turn);
  const total = secondsByPhase.get('delivery');
  const share = (phase: string) => {
    const seconds = secondsByPhase.get(phase);
    // Parallel role spans can exceed the work window and have no share of it.
    return seconds === undefined || total === undefined || total === 0 || seconds > total
      ? null
      : Math.round((seconds * 1_000_000) / total);
  };
  return {
    secondsByPhase: Object.fromEntries(secondsByPhase),
    timeShares: {
      review: share('review'),
      qa: share('qa'),
      verification: share('verification'),
      gate: share('gate'),
    },
  };
}
