import report from '../observer-report-v4.schema.json' with { type: 'json' };
import { isUtcTimestamp, decodeJsonText } from './json-text.ts';
import { compileResultSchema } from './schema.ts';
import { ObserverEventRefusal } from './observer-event-types.ts';

export const timingPhases = ['review', 'review_wait', 'queue', 'gate', 'group_ci'] as const;
export type TimingPhase = (typeof timingPhases)[number];
export interface TimingInterval {
  readonly id: string;
  readonly phase: TimingPhase;
  readonly start: string;
  readonly end: string;
  readonly estimated: boolean;
  readonly outcome: 'merge' | 'drop' | null;
  readonly round: number | null;
  readonly attempts: number | null;
}
export interface PhaseTime {
  readonly seconds: number | null;
  readonly covered: number;
  readonly expected: number | null;
  readonly gap: 'missing_time' | 'partial' | 'estimated' | 'ci_unavailable' | null;
}
export type PhaseTimes = Readonly<Record<TimingPhase, PhaseTime>>;
export interface DeliveryTiming {
  readonly delivery: string;
  readonly phases: PhaseTimes;
  readonly intervals: readonly TimingInterval[];
}
export interface TimingReport {
  readonly deliveries: readonly DeliveryTiming[];
  readonly totals: PhaseTimes;
}
const refuse = (code: ObserverEventRefusal['code']) => new ObserverEventRefusal(code);
function check(ok: boolean) {
  if (!ok) throw refuse('invalid_document');
}
export function checkInterval(value: TimingInterval) {
  const { phase, start, end, outcome, round, attempts, estimated } = value;
  check(isUtcTimestamp(start) && isUtcTimestamp(end) && Date.parse(start) <= Date.parse(end));
  const review = phase === 'review' || phase === 'review_wait';
  check((phase === 'queue') === (outcome !== null));
  check(review === (round !== null) && review === (attempts !== null));
  check(!estimated || phase === 'gate' || phase === 'group_ci');
}

export function intervalSeconds(intervals: readonly Pick<TimingInterval, 'start' | 'end'>[]) {
  if (!intervals.length) return null;
  let end = -Infinity,
    ms = 0;
  for (const interval of intervals.toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const until = Date.parse(interval.end);
    ms += Math.max(0, until - Math.max(end, Date.parse(interval.start)));
    end = Math.max(end, until);
  }
  return ms / 1000;
}

function checkPhase(value: PhaseTime) {
  check((value.seconds === null) === (value.covered === 0));
  check(value.expected === null || value.covered <= value.expected);
  check(
    value.seconds === null ? value.gap !== null : value.gap === null || value.gap === 'partial',
  );
}

export function checkTiming(timing: TimingReport) {
  const seen = new Set<string>();
  for (const row of timing.deliveries) {
    check(!seen.has(row.delivery));
    seen.add(row.delivery);
    const ids = new Set<string>();
    for (const interval of row.intervals) {
      checkInterval(interval);
      const key = interval.phase + '/' + interval.id;
      check(!ids.has(key));
      ids.add(key);
    }
    for (const phase of timingPhases) {
      const value = row.phases[phase];
      checkPhase(value);
      const own = row.intervals.filter((i) => i.phase === phase);
      const measured = own.filter((i) => !i.estimated);
      check(measured.length === value.covered && value.seconds === intervalSeconds(measured));
      if (value.covered && (own.length > value.covered || (value.expected ?? 0) > value.covered))
        check(value.gap === 'partial');
      if (!value.covered)
        check(value.gap !== 'partial' && (value.gap === 'estimated') === own.length > 0);
    }
  }
  for (const phase of timingPhases) {
    const total = timing.totals[phase];
    checkPhase(total);
    const rows = timing.deliveries.map((d) => d.phases[phase]);
    const expected =
      rows.length && rows.every((r) => r.expected !== null)
        ? rows.reduce((n, r) => n + r.expected!, 0)
        : null;
    check(total.expected === expected);
    if (total.covered) check((total.gap === 'partial') === rows.some((r) => r.gap !== null));
    check(total.covered === timing.deliveries.reduce((n, row) => n + row.phases[phase].covered, 0));
    check(
      total.seconds === null ||
        total.seconds ===
          timing.deliveries.reduce((n, row) => n + (row.phases[phase].seconds ?? 0), 0),
    );
  }
}

// Older report sections come from the exact report input reader. Validate the new
// projection separately, before it can enter either JSON or Markdown.
const matches = compileResultSchema({
  $schema: report.$schema,
  $defs: report.$defs,
  $ref: '#/$defs/timing',
});
export function validateTiming(timing: TimingReport): void {
  const text = JSON.stringify(timing);
  check(matches(decodeJsonText(text, 64 * 1024 * 1024, refuse)));
  checkTiming(timing);
}
