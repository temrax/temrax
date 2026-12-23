import type { ObserverEvent, ObservationStream } from '@temrax/schema/observer-event';
import { pseudonym, sha256 } from './digest.ts';
import type { SessionPlace } from './work-windows.ts';

// Normalize the fraction without throwing away sub-millisecond switches.
export const instant = (at: string) =>
  at.replace(/(?:\.(\d+))?Z$/u, (_, part = '') => `.${part.padEnd(9, '0')}Z`);

type Point = { readonly at: string; readonly folder: string | null; readonly hook?: string };
type Timeline = { readonly session: string; readonly files: Point[]; readonly markers: Point[] };

// Within a visit the first published position fixes its opening, even if a marker
// stamped earlier was still reading stdin. Walk backwards in time to see whether a
// later point was published first. Never skip a switch or conflicting evidence.
function orderedMarkers(markers: readonly Point[]): Point[] {
  const sorted = markers.map((point, order) => ({ ...point, order })).sort(byTime);
  const kept: Point[] = [];
  let firstPublished = Infinity;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const point = sorted[i]!;
    const next = sorted[i + 1];
    const previous = sorted[i - 1];
    if (
      !point.hook ||
      point.hook !== next?.hook ||
      byTime(point, next) === 0 ||
      (previous && byTime(previous, point) === 0)
    )
      firstPublished = Infinity;
    if (point.order > firstPublished) continue;
    firstPublished = point.order;
    kept.push(point);
  }
  return kept.reverse();
}

/** A file names its starting folder. Once markers are available only they can prove a visit. */
export function sessionVisits(
  files: readonly SessionPlace[],
  roots: ReadonlyMap<string, string | null>,
  events: readonly ObserverEvent[],
  stream: ObservationStream,
) {
  const timelines = new Map<string, Timeline>();
  for (const file of files) {
    const key = pseudonym('session', file.session);
    const timeline: Timeline = timelines.get(key) ?? {
      session: file.session,
      files: [],
      markers: [],
    };
    timeline.files.push({ at: file.since, folder: file.worktree });
    timelines.set(key, timeline);
  }
  for (const event of events) {
    if (event.stream !== stream || event.schemaVersion !== 3) continue;
    const { session, worktree } = event.context;
    const timeline: Timeline = timelines.get(session) ?? { session, files: [], markers: [] };
    const end = event.payload.phase === 'session' && event.payload.edge === 'end';
    timeline.markers.push(
      end || worktree === null
        ? { at: event.occurredAt, folder: null }
        : { at: event.occurredAt, folder: roots.get(worktree) ?? null, hook: worktree },
    );
    timelines.set(session, timeline);
  }
  const visits: SessionPlace[] = [];
  const switches = new Map<string, Point[]>();
  let unplaced = 0;
  for (const [stored, { session, files: starts, markers }] of timelines) {
    const ordered = orderedMarkers(markers);
    const first = ordered[0];
    const changes: Point[] = [];
    if (first) switches.set(stored, changes);
    const earlier = starts
      .filter((point) => !first || instant(point.at) < instant(first.at))
      .sort(byTime);
    const points = [...earlier, ...ordered];
    let open: Point | undefined;
    const close = (until: string | null) => {
      if (!open?.folder) return;
      visits.push({
        session: open.hook ? stored : session,
        worktree: open.folder,
        since: open.at,
        until,
        ...(open.hook ? { hook: open.hook } : {}),
      });
    };
    for (let index = 0; index < points.length;) {
      const next = points[index++]!;
      let conflict = false;
      while (index < points.length && byTime(next, points[index]!) === 0) {
        const equal = points[index++]!;
        if (equal.folder !== next.folder || equal.hook !== next.hook) conflict = true;
      }
      if (first && instant(next.at) >= instant(first.at)) {
        const change = conflict ? { at: next.at, folder: null } : next;
        if (!changes.length || changes.at(-1)?.hook !== change.hook) changes.push(change);
      }
      if (!conflict && open && open.folder === next.folder && open.hook === next.hook) continue;
      close(next.at);
      if (conflict || next.folder === null) {
        if (conflict || next.hook) unplaced++;
        open = undefined;
      } else open = next;
    }
    close(null);
  }
  return { visits, unplaced, switches };
}

const byTime = (a: Point, b: Point) => instant(a.at).localeCompare(instant(b.at));

export const visitSpan = (session: string, digest: string, start: string) =>
  sha256(['git-work-window', session, digest, instant(start)].join('\n'));

export const markSpan = (session: string, delivery: string | undefined, start: string) =>
  sha256(['git-mark-window', session, delivery ?? '', instant(start)].join('\n'));

type Edge = Extract<ObserverEvent, { kind: 'time_span' }>;

// Marks made this window when its name says so, also when the marks themselves are gone.
const isMarkWindow = ({ context: { session, delivery }, occurredAt, payload }: Edge) =>
  !!session && payload.span === markSpan(session, delivery, occurredAt!);

/** The work windows of the journal: their starts, and when each one ends so far. */
function journaledWindows(events: readonly ObserverEvent[]) {
  const windows = events.filter(
    (event): event is Edge =>
      event.kind === 'time_span' &&
      event.source.adapter === 'git-work-window' &&
      event.occurredAt !== null,
  );
  const ends = new Map<string, string>();
  for (const edge of windows) {
    if (edge.payload.edge !== 'end') continue;
    const { span } = edge.payload;
    const end = instant(edge.occurredAt!);
    if (!ends.has(span) || end < ends.get(span)!) ends.set(span, end);
  }
  return { starts: windows.filter((edge) => edge.payload.edge === 'start'), ends };
}

const closing = (edge: Edge, until: string, observedAt: string) =>
  ({
    ...edge,
    occurredAt: until,
    observedAt,
    eventId: sha256(['git-work-window', edge.payload.span, 'end', until].join('\n')),
    payload: { ...edge.payload, edge: 'end' },
  }) as ObserverEvent;

/** Ends what other evidence says about a session where its marks begin to decide. */
export function closuresAtMarks(
  events: readonly ObserverEvent[],
  since: ReadonlyMap<string, string>,
  observedAt: string,
): ObserverEvent[] {
  if (!since.size) return [];
  const { starts, ends } = journaledWindows(events);
  return starts.flatMap((edge) => {
    const limit = since.get(edge.context.session ?? '');
    if (limit === undefined || isMarkWindow(edge)) return [];
    const start = edge.occurredAt!;
    const until = instant(start) < instant(limit) ? limit : start;
    const end = ends.get(edge.payload.span);
    return end !== undefined && end <= instant(until) ? [] : [closing(edge, until, observedAt)];
  });
}

// A switch can arrive after the source file or the previous worktree has disappeared.
// Shorten a previously journaled interval by appending its missing boundary. Never
// extend it. In particular a late, contradictory marker cannot keep an old window open.
export function priorClosures(
  events: readonly ObserverEvent[],
  switches: ReadonlyMap<string, readonly Point[]>,
  observedAt: string,
): ObserverEvent[] {
  if (!switches.size) return [];
  const { starts, ends } = journaledWindows(events);
  const closures: ObserverEvent[] = [];
  for (const edge of starts) {
    if (edge.schemaVersion !== 1 || isMarkWindow(edge)) continue;
    const { session, client } = edge.context;
    const changes = session && switches.get(session);
    if (!changes) continue;
    const start = edge.occurredAt!;
    const { span } = edge.payload;
    let until: string | undefined;
    if (client === 'claude-code') {
      const index = changes.findLastIndex((point) => instant(point.at) <= instant(start));
      const digest = changes[index]?.hook;
      until = digest && visitSpan(session, digest, start) === span ? changes[index + 1]?.at : start;
    } else {
      const first = changes[0]!.at;
      until = instant(start) < instant(first) ? first : start;
    }
    if (!until || (ends.has(span) && ends.get(span)! <= instant(until))) continue;
    closures.push(closing(edge, until, observedAt));
  }
  return closures;
}
