import type { ObserverEvent } from '@temrax/schema/observer-event';
import { instant } from './visits.ts';

type Edge = Extract<ObserverEvent, { kind: 'time_span' }>;
interface Interval {
  readonly from: number;
  readonly until: number;
}
export interface HookActivity {
  readonly work: Interval[];
  readonly idle: Interval[];
}

function group<T>(map: Map<string, T[]>, key: string, item: T) {
  const items = map.get(key) ?? [];
  items.push(item);
  map.set(key, items);
}

// A stop and the next prompt establish idle time. A session boundary interrupts both
// pairings. Different explicit turn ids cannot establish a duration.
function activityOf(edges: Edge[]): HookActivity {
  const work: Interval[] = [];
  const idle: Interval[] = [];
  let previous: Edge | undefined;
  for (const edge of edges.sort((a, b) =>
    instant(a.occurredAt!).localeCompare(instant(b.occurredAt!)),
  )) {
    if (edge.payload.phase === 'session') {
      previous = undefined;
      continue;
    }
    if (previous && previous.payload.edge !== edge.payload.edge) {
      const interval = {
        from: Date.parse(previous.occurredAt!),
        until: Date.parse(edge.occurredAt!),
      };
      if (edge.payload.edge === 'start') idle.push(interval);
      else if (previous.payload.span === edge.payload.span) work.push(interval);
    }
    previous = edge;
  }
  return { work, idle };
}

function intersect(interval: Interval, window: Interval): Interval | null {
  const from = Math.max(interval.from, window.from);
  const until = Math.min(interval.until, window.until);
  return from < until ? { from, until } : null;
}

/** A turn can cross a worktree change. Only the intersecting part belongs to each delivery. */
export function hookActivity(events: readonly ObserverEvent[]): ReadonlyMap<string, HookActivity> {
  const edges = new Map<string, Edge[]>();
  const starts: Edge[] = [];
  const ends = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'time_span' || !event.context.session || event.occurredAt === null) continue;
    if (event.source.adapter === 'claude-hook' && ['session', 'turn'].includes(event.payload.phase))
      group(edges, event.context.session, event);
    if (event.source.adapter !== 'git-work-window' || !event.context.delivery) continue;
    const { span, edge } = event.payload;
    if (edge === 'start') starts.push(event);
    else ends.set(span, Math.min(ends.get(span) ?? Infinity, Date.parse(event.occurredAt)));
  }
  const bySession = new Map([...edges].map(([session, items]) => [session, activityOf(items)]));
  const byDelivery = new Map<string, HookActivity>();
  for (const start of starts) {
    const activity = bySession.get(start.context.session!);
    if (!activity) continue;
    const delivery = start.context.delivery!;
    const window = {
      from: Date.parse(start.occurredAt!),
      until: ends.get(start.payload.span) ?? Infinity,
    };
    const held: HookActivity = byDelivery.get(delivery) ?? { work: [], idle: [] };
    for (const phase of ['work', 'idle'] as const)
      for (const interval of activity[phase]) {
        const part = intersect(interval, window);
        if (part) held[phase].push(part);
      }
    if (held.work.length || held.idle.length) byDelivery.set(delivery, held);
  }
  return byDelivery;
}

function union(intervals: readonly Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const item of intervals.toSorted((a, b) => a.from - b.from)) {
    const last = result.at(-1);
    if (last && item.from <= last.until)
      result[result.length - 1] = { from: last.from, until: Math.max(last.until, item.until) };
    else result.push(item);
  }
  return result;
}

function uncovered(parts: readonly Interval[], covered: readonly Interval[]): Interval[] {
  const rest: Interval[] = [];
  let index = 0;
  for (const part of parts) {
    let from = part.from;
    while (index < covered.length && covered[index]!.until <= from) index++;
    for (let i = index; i < covered.length && covered[i]!.from < part.until; i++) {
      const block = covered[i]!;
      if (block.from > from) rest.push({ from, until: block.from });
      from = Math.max(from, block.until);
    }
    if (from < part.until) rest.push({ from, until: part.until });
  }
  return rest;
}

const duration = (parts: readonly Interval[]) =>
  parts.reduce((sum, item) => sum + (item.until - item.from), 0) / 1000;
const reasons = ['review', 'ci', 'slot'] as const;
type Closed = { readonly start: Edge; readonly seconds: number };

/** Preserve observed waits outside idle intervals. Inside, partition the elapsed time
 * once, even for concurrent jobs and waits already represented by their own spans. */
export function waitSeconds(
  closed: readonly Closed[],
  open: readonly Edge[],
  activity: HookActivity | undefined,
) {
  const waits = new Map<string, number>();
  const evidence = new Map<string, Interval[]>();
  const ci: Interval[] = [];
  const idle = union(activity?.idle ?? []);
  const add = (reason: string, seconds: number) => {
    waits.set(reason, (waits.get(reason) ?? 0) + seconds);
  };
  for (const { start, seconds } of closed) {
    const { phase, waitReason } = start.payload;
    const from = Date.parse(start.occurredAt!);
    const interval = { from, until: from + seconds * 1000 };
    group(evidence, waitReason ?? phase, interval);
    if (!waitReason) continue;
    if (waitReason === 'ci' && !start.context.session) ci.push(interval);
    else {
      const outside = uncovered([interval], idle);
      if (outside.length || !seconds) add(waitReason, duration(outside));
    }
  }
  const outside = uncovered(union(ci), idle);
  if (outside.length || (ci.length && !idle.length)) add('ci', duration(outside));
  // From the first unfinished job onwards there is no known end to its overlap.
  // Withhold that part of the idle time before assigning any reason, including input.
  let unknownFrom = Infinity;
  for (const { payload, occurredAt } of open) {
    if (reasons.some((key) => key === payload.phase || key === payload.waitReason))
      unknownFrom = Math.min(unknownFrom, Date.parse(occurredAt!));
  }
  let remaining = uncovered(idle, [{ from: unknownFrom, until: Infinity }]);
  for (const reason of reasons) {
    const rest = uncovered(remaining, union(evidence.get(reason) ?? []));
    const covered = duration(remaining) - duration(rest);
    if (covered > 0) add(reason, covered);
    remaining = rest;
  }
  if (remaining.length) add('owner', duration(remaining));
  return waits;
}

export const turnSeconds = (activity: HookActivity) => duration(union(activity.work));
