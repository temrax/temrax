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

function reviewResults(events: readonly (ObserverEvent | TeamEvent)[]) {
  const rounds = new Map<string, number | null>();
  const assignments = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'review_outcome') continue;
    const payload = event.payload;
    if ('operation' in payload && (payload.operation !== 'review' || payload.status !== 'finished'))
      continue;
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

export function timingFacts(events: readonly ObserverEvent[]) {
  const rounds = reviewResults(events);
  const grouped = new Map<string, Edge[]>();
  const facts: TimingPayload[] = [];
  for (const event of events) {
    const { adapter } = event.source;
    if (
      event.kind === 'gap' &&
      adapter === 'ci-disabled' &&
      event.payload.reason === 'missing_source'
    )
      facts.push({ gap: 'ci_unavailable' });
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
  for (const edges of grouped.values()) {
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
  const distinct = new Map<string, TimingInterval | null>();
  for (const fact of facts) {
    if ('gap' in fact) continue;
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
          : own.length || null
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
  return deliveryTime(delivery, timingFacts(events), reviewResults(events));
}
export function teamTime(delivery: string, events: readonly TeamEvent[]) {
  return deliveryTime(
    delivery,
    events.flatMap((event) => (event.kind === 'timing' ? [event.payload] : [])),
    reviewResults(events),
  );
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

export function timingMarkdown(report: TimingReport) {
  const row = (label: string, values: PhaseTimes) =>
    [
      label,
      ...timingPhases.map((name) => {
        const v = values[name];
        return (
          (v.seconds === null ? 'unknown' : v.seconds + ' s') +
          ' (' +
          v.covered +
          '/' +
          (v.expected ?? '?') +
          (v.gap ? ', ' + v.gap : '') +
          ')'
        );
      }),
    ].join(' | ');
  return [
    '',
    '## Review and queue time',
    '',
    'Delivery | Review | Slot wait | Queue | Queue gate | Group CI',
    '--- | --- | --- | --- | --- | ---',
    ...report.deliveries.map((d) => row(d.delivery, d.phases)),
    row('Total', report.totals),
    '',
    'Coverage counts measured intervals over expected intervals. Queue stays include their workflows. Earlier starter wait is unknown.',
    '',
    ...report.deliveries.flatMap((item) =>
      item.intervals.map(
        (i) =>
          '- ' +
          item.delivery +
          ' · ' +
          i.phase +
          (i.round === null ? '' : ' round ' + i.round + ' (' + i.attempts + ' attempts)') +
          (i.outcome ? ' ' + i.outcome : '') +
          ' · ' +
          (Date.parse(i.end) - Date.parse(i.start)) / 1000 +
          ' s' +
          (i.estimated ? ' (estimated)' : ''),
      ),
    ),
  ];
}
