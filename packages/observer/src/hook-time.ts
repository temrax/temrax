import type { ObserverEvent } from '@temrax/schema/observer-event';
import { instant } from './visits.ts';
import { WINDOW_SOURCE } from './work-windows.ts';

type Edge = Extract<ObserverEvent, { kind: 'time_span' }>;
interface Interval {
  readonly from: number;
  readonly until: number;
}
export interface HookActivity {
  readonly work: Interval[];
  readonly idle: Interval[];
  /** Whether a hook marked some of it. The client's own files are the other source. */
  hooked?: boolean;
  /** The work by the role that a session named, or by none. */
  readonly byRole?: Map<string, Interval[]>;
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

// The files of these clients name the start and the end of each turn.
const FILE_SOURCES: ReadonlySet<string> = new Set([
  'claude-transcript',
  'codex-rollout',
  'antigravity-transcript',
]);

/** The turns a client's own file recorded. Codex names no wait: it lasts until the next turn. */
function fileActivity(edges: readonly Edge[]): HookActivity {
  const waits = edges.filter((edge) => edge.payload.activity === 'wait');
  const turns = activityOf(edges.filter((edge) => edge.payload.activity === 'work'));
  if (edges[0]?.source.adapter === 'codex-rollout') return turns;
  const starts = new Map<string, number>();
  for (const { payload, occurredAt } of waits)
    if (payload.edge === 'start') starts.set(payload.span, Date.parse(occurredAt!));
  const idle = waits.flatMap(({ payload, occurredAt }) => {
    const from = starts.get(payload.span);
    return payload.edge === 'end' && from !== undefined
      ? [{ from, until: Date.parse(occurredAt!) }]
      : [];
  });
  return { work: turns.work, idle };
}

const clip = (activity: HookActivity, window: Interval): HookActivity => ({
  work: activity.work.flatMap((item) => intersect(item, window) ?? []),
  idle: activity.idle.flatMap((item) => intersect(item, window) ?? []),
});

// From the first turn a hook marked, only hooks count. Before it the file is the one witness.
// A job of `temrax route` times its turn itself, so the client's record of that time adds nothing.
function joined(file: readonly Edge[], hooks: Edge[], jobs: readonly Edge[]): HookActivity {
  const first = hooks
    .filter((edge) => edge.payload.phase === 'turn')
    .reduce((at, edge) => Math.min(at, Date.parse(edge.occurredAt!)), Infinity);
  const { work, idle } = clip(fileActivity(file), { from: -Infinity, until: first });
  const known = { work: uncovered(union(work), union(activityOf([...jobs]).work)), idle };
  if (first === Infinity) return known;
  const marked = activityOf(hooks);
  return {
    work: [...known.work, ...marked.work],
    idle: [...known.idle, ...marked.idle],
    hooked: true,
  };
}

function intersect(interval: Interval, window: Interval): Interval | null {
  const from = Math.max(interval.from, window.from);
  const until = Math.min(interval.until, window.until);
  return from < until ? { from, until } : null;
}

/** A turn can cross a worktree change. Only the intersecting part belongs to each delivery. */
export function hookActivity(events: readonly ObserverEvent[]): ReadonlyMap<string, HookActivity> {
  const edges = new Map<string, Edge[]>();
  const files = new Map<string, Edge[]>();
  const jobs = new Map<string, Edge[]>();
  const starts: Edge[] = [];
  const ends = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'time_span' || !event.context.session || event.occurredAt === null) continue;
    if (event.source.adapter === 'claude-hook' && ['session', 'turn'].includes(event.payload.phase))
      group(edges, event.context.session, event);
    if (FILE_SOURCES.has(event.source.adapter) && event.payload.phase === 'turn')
      group(files, event.context.session, event);
    if (event.source.adapter === 'router-work-result' && event.payload.phase === 'turn')
      group(jobs, event.context.session, event);
    if (event.source.adapter !== 'git-work-window' || !event.context.delivery) continue;
    const { span, edge } = event.payload;
    if (edge === 'start') starts.push(event);
    else ends.set(span, Math.min(ends.get(span) ?? Infinity, Date.parse(event.occurredAt)));
  }
  const bySession = new Map(
    [...new Set([...edges.keys(), ...files.keys()])].map((session) => [
      session,
      joined(files.get(session) ?? [], edges.get(session) ?? [], jobs.get(session) ?? []),
    ]),
  );
  const byDelivery = new Map<string, HookActivity>();
  for (const start of starts) {
    const activity = bySession.get(start.context.session!);
    if (!activity) continue;
    const delivery = start.context.delivery!;
    const window = {
      from: Date.parse(start.occurredAt!),
      until: ends.get(start.payload.span) ?? Infinity,
    };
    const held: HookActivity = byDelivery.get(delivery) ?? {
      work: [],
      idle: [],
      byRole: new Map(),
    };
    const role = start.context.role ?? '';
    for (const phase of ['work', 'idle'] as const)
      for (const interval of activity[phase]) {
        const part = intersect(interval, window);
        if (part) held[phase].push(part);
        if (part && phase === 'work') group(held.byRole!, role, part);
      }
    if (activity.hooked) held.hooked = true;
    if (held.work.length || held.idle.length) byDelivery.set(delivery, held);
  }
  // What the user did before the first turn for a change was no wait for that change. A hook shows
  // where the session stood meanwhile, a file does not. While one session works on the change, it
  // does not wait for the user, even if another session of it does.
  for (const activity of byDelivery.values()) {
    const first = activity.work.reduce((at, item) => Math.min(at, item.from), Infinity);
    const from = activity.hooked ? -Infinity : first;
    const { idle } = clip(activity, { from, until: Infinity });
    activity.idle.splice(0, activity.idle.length, ...uncovered(union(idle), union(activity.work)));
  }
  return byDelivery;
}

/** When a session first worked in each window: its first recorded answer or turn there. */
export function firstWork(events: readonly ObserverEvent[]): ReadonlyMap<string, number> {
  const times = new Map<string, number[]>();
  for (const { kind, context, occurredAt, ...event } of events) {
    if (!context.session || occurredAt === null) continue;
    const { payload } = event as Pick<Edge, 'payload'>;
    const starts =
      kind === 'time_span' &&
      payload.phase === 'turn' &&
      payload.activity === 'work' &&
      payload.edge === 'start';
    if (kind === 'usage' || starts) group(times, context.session, Date.parse(occurredAt));
  }
  for (const own of times.values()) own.sort((a, b) => a - b);
  const windows = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'time_span' || event.source.adapter !== WINDOW_SOURCE) continue;
    if (event.payload.edge !== 'start' || !event.context.session || !event.occurredAt) continue;
    const from = Date.parse(event.occurredAt);
    const first = times.get(event.context.session)?.find((at) => at >= from);
    if (first !== undefined) windows.set(event.payload.span, first);
  }
  return windows;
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

/** The working time of the sessions of each role. Two roles can work at the same time. */
export const turnSecondsByRole = (activity: HookActivity | undefined) =>
  Object.fromEntries(
    [...(activity?.byRole ?? [])].map(([role, work]) => [role, duration(union(work))]),
  );
