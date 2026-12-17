import type { ObserverEvent } from '@temrax/schema/observer-event';
import { activityGap, activityReadings } from './architect-events.ts';
import { instant } from './event-content.ts';
import { OPERATION_SOURCE } from './operation.ts';

type Span = Extract<ObserverEvent, { kind: 'time_span' }>;
type Interval = { start: bigint; end: bigint };
type Window = Interval & { delivery: string };
type Visit = {
  session: string;
  start: bigint;
  end: bigint;
  turns: Interval[];
  file: boolean;
};

function time(at: string) {
  const normalized = instant(at);
  return (
    BigInt(Date.parse(normalized.slice(0, 19) + 'Z')) * 1000000n + BigInt(normalized.slice(20, 29))
  );
}
const compare = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const includes = (range: Interval, at: bigint) => range.start <= at && at < range.end;
function group<K, T>(map: Map<K, T[]>, key: K, value: T) {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

// A matching root proves place only. Never extend a file interval beyond its
// last response, or carry a turn through a session boundary or an unknown root.
function visitsOf(events: readonly ObserverEvent[], places: ReadonlyMap<string, boolean | null>) {
  const sessions = new Map<string, ObserverEvent[]>();
  for (const event of events) {
    if (!event.context.session || !event.occurredAt) continue;
    if (
      event.schemaVersion === 3 ||
      ((event.kind === 'usage' || places.has(event.eventId)) &&
        ['claude-transcript', 'codex-rollout'].includes(event.source.adapter))
    )
      group(sessions, event.context.session, event);
  }
  const visits: Visit[] = [];
  for (const [session, items] of sessions) {
    const ordered = items
      .map((event) => ({ event, at: time(event.occurredAt!) }))
      .sort((a, b) => compare(a.at, b.at));
    let hooks = false;
    let primary = false;
    let visit: Visit | undefined;
    let turn: { span: string; start: bigint } | undefined;
    for (let i = 0; i < ordered.length;) {
      const at = ordered[i]!.at;
      const same: ObserverEvent[] = [];
      while (ordered[i]?.at === at) same.push(ordered[i++]!.event);
      const markers = same.filter((event) => event.schemaVersion === 3);
      if (!markers.length) {
        if (hooks) continue;
        const known = same.filter((event) => places.has(event.eventId));
        if (known.length) primary = known.every((event) => places.get(event.eventId) === true);
        if (!primary) visit = undefined;
        else if (same.some((event) => event.kind === 'usage')) {
          if (!visit) {
            visit = { session, start: at, end: at, turns: [], file: true };
            visits.push(visit);
          }
          visit.end = at;
        }
        continue;
      }
      if (!hooks || markers.some((event) => event.payload.phase === 'session')) {
        visit = undefined;
        turn = undefined;
      }
      hooks = true;
      if (
        markers.some(
          (event) =>
            places.get(event.eventId) !== true ||
            (event.payload.phase === 'session' && event.payload.edge === 'end'),
        )
      ) {
        visit = undefined;
        turn = undefined;
        continue;
      }
      if (!visit) {
        visit = { session, start: at, end: at, turns: [], file: false };
        visits.push(visit);
      }
      visit.end = at;
      const edges = markers.filter((event) => event.payload.phase === 'turn');
      if (!edges.length) continue;
      const edge = edges.length === 1 ? edges[0]!.payload : undefined;
      if (edge?.edge === 'end' && turn && turn.span === edge.span && turn.start < at)
        visit.turns.push({ start: turn.start, end: at });
      turn = edge?.edge === 'start' ? { span: edge.span, start: at } : undefined;
    }
  }
  return visits;
}

function explicitWindows(events: readonly ObserverEvent[]) {
  const windows = new Map<string, Interval[]>();
  const spans = new Map<string, Span[]>();
  for (const event of events) {
    if (
      event.kind !== 'time_span' ||
      event.source.adapter !== OPERATION_SOURCE ||
      !event.context.delivery ||
      event.context.role !== 'architect' ||
      event.payload.activity !== 'work' ||
      !event.occurredAt
    )
      continue;
    group(
      spans,
      JSON.stringify([
        event.context.delivery,
        event.context.cut,
        event.context.run,
        event.payload.span,
        event.payload.phase,
      ]),
      event,
    );
  }
  for (const edges of spans.values()) {
    if (edges.length !== 2) continue;
    const start = edges.find((edge) => edge.payload.edge === 'start');
    const end = edges.find((edge) => edge.payload.edge === 'end');
    if (start && end)
      group(windows, start.context.delivery!, {
        start: time(start.occurredAt!),
        end: time(end.occurredAt!),
      });
  }
  return windows;
}

// Coalesce first. Two overlapping sources for A must not give A two shares.
function partition(windows: Window[]) {
  const merged: Window[] = [];
  const last = new Map<string, Window>();
  for (const window of windows.sort((a, b) => compare(a.start, b.start))) {
    const prior = last.get(window.delivery);
    if (prior && prior.end >= window.start) {
      if (prior.end < window.end) prior.end = window.end;
    } else {
      last.set(window.delivery, window);
      merged.push(window);
    }
  }
  const boundaries = [...new Set(merged.flatMap((w) => [w.start, w.end]))].sort(compare);
  const slices: Window[] = [];
  for (let i = 1; i < boundaries.length; i++) {
    let start = boundaries[i - 1]!;
    const active = merged
      .filter((w) => includes(w, start))
      .sort((a, b) => compare(a.start, b.start) || (a.delivery < b.delivery ? -1 : 1));
    if (!active.length) continue;
    const length = boundaries[i]! - start;
    const count = BigInt(active.length);
    for (const [index, { delivery }] of active.entries()) {
      const end = start + length / count + (BigInt(index) < length % count ? 1n : 0n);
      if (end > start) slices.push({ delivery, start, end });
      start = end;
    }
  }
  return slices;
}

export function architectWindows(
  events: readonly ObserverEvent[],
  workers: Iterable<{ delivery: string; start: string; end: string }>,
  pulls: readonly { delivery: string; start: string; end: string }[] = [],
) {
  const { points, places, gaps, resolved } = activityReadings(events);
  const bySession = new Map<string, Window[]>();
  if (points.length || pulls.length) {
    const visits = visitsOf(events, places);
    const eligibleAt = (at: bigint) =>
      visits.filter((visit) =>
        visit.file
          ? visit.start < at && at < visit.end
          : visit.turns.some((turn) => includes(turn, at)),
      );

    const addWithin = (visit: Visit, delivery: string, range: Interval, bound: Interval) => {
      const start = range.start < bound.start ? bound.start : range.start;
      const end = range.end > bound.end ? bound.end : range.end;
      if (start < end) group(bySession, visit.session, { delivery, start, end });
    };
    const addVisit = (visit: Visit, delivery: string, range: Interval) => {
      if (visit.file) addWithin(visit, delivery, range, visit);
      else for (const turn of visit.turns) addWithin(visit, delivery, range, turn);
    };
    for (const pull of pulls) {
      const start = time(pull.start);
      const eligible = eligibleAt(start);
      if (eligible.length === 1)
        addVisit(eligible[0]!, pull.delivery, { start, end: time(pull.end) });
    }
    const manual = explicitWindows(events);
    const times = new Map<string, bigint[]>();
    const anchors = new Map<Visit, Map<string, typeof points>>();
    for (const point of points) {
      const at = time(point.occurredAt);
      const delivery = point.context.delivery;
      if (point.payload.action !== 'contract' && point.payload.action !== 'confirmation') {
        group(times, delivery, at);
        continue;
      }
      const eligible = eligibleAt(at);
      if (eligible.length !== 1) {
        gaps.push(activityGap(point, point.eventId, 'missing_source'));
        continue;
      }
      group(times, delivery, at);
      const visit = eligible[0]!;
      const bound = anchors.get(visit) ?? new Map<string, typeof points>();
      group(bound, delivery, point);
      anchors.set(visit, bound);
    }
    for (const { delivery, start, end } of workers) {
      group(times, delivery, time(start));
      group(times, delivery, time(end));
    }
    for (const [visit, bindings] of anchors) {
      for (const [delivery, proof] of bindings) {
        const add = (range: Interval) => addWithin(visit, delivery, range, visit);
        const own = times
          .get(delivery)!
          .filter((at) => at >= visit.start && at <= visit.end)
          .sort(compare);
        if (visit.file) {
          const start = own[0]!,
            end = own.at(-1)!;
          if (start < end) add({ start, end });
          else gaps.push(activityGap(proof[0]!, proof[0]!.eventId, 'missing_time'));
        } else {
          for (const turn of visit.turns) if (own.some((at) => includes(turn, at))) add(turn);
        }
        for (const extra of manual.get(delivery) ?? []) addVisit(visit, delivery, extra);
      }
    }
    for (const [session, windows] of bySession) bySession.set(session, partition(windows));
  }
  return {
    gaps,
    resolved,
    delivery(session: string, at: string) {
      const slices = bySession.get(session);
      if (!slices) return;
      const stamp = time(at);
      return slices.find((slice) => includes(slice, stamp))?.delivery;
    },
  };
}
