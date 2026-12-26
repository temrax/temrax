import { eventId, eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import type { ReadingContext } from './read.ts';

// Only pseudonyms and marker facts survive the reading of one rollout.
export interface Activity {
  readonly frame: RecordFrame;
  readonly turn: string;
  readonly child: string;
  readonly item: string;
  readonly kind: 'started' | 'interacted' | 'interrupted' | 'completed';
  readonly at: string;
}

type GapFrame = Omit<RecordFrame, 'recordDigest'>;

/** An answer of the client's own reviewer, as the thread under review repeats it. */
interface Repeated {
  readonly frame: RecordFrame;
  readonly place: string;
  readonly response: string;
}

const instant = (at: string) =>
  at.replace(/(?:\.(\d+))?Z$/u, (_, fraction = '') => `.${fraction.padEnd(9, '0')}Z`);

const rank = { started: 0, interacted: 1, interrupted: 2, completed: 3 };
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function markerOrder(a: Activity, b: Activity) {
  return (
    compare(instant(a.at), instant(b.at)) ||
    rank[a.kind] - rank[b.kind] ||
    compare(a.child, b.child) ||
    compare(a.turn, b.turn) ||
    compare(a.item, b.item) ||
    compare(a.at, b.at)
  );
}

// All markers at an instant see the intervals ending there. An arbitrary order of two
// simultaneous completions cannot prove that one sibling was already gone.
function interleaved(markers: readonly Activity[]): Set<Activity> {
  const affected = new Set<Activity>();
  for (const turn of Map.groupBy(markers, (marker) => marker.turn).values()) {
    const open = new Map<string, Activity>();
    for (const simultaneous of Map.groupBy(turn, (marker) => instant(marker.at)).values()) {
      for (const marker of simultaneous) {
        const { child } = marker;
        if (open.size > 0 && !open.has(child)) {
          affected.add(marker);
          // When several are already open, all have been marked.
          if (open.size === 1) affected.add(open.values().next().value!);
        }
        if (marker.kind === 'started') open.set(child, marker);
      }
      for (const { child, kind } of simultaneous)
        if (kind === 'completed' || kind === 'interrupted') open.delete(child);
    }
  }
  return affected;
}

function pairOf(markers: readonly Activity[], parent: string | null | undefined) {
  const starts = markers.filter((marker) => marker.kind === 'started');
  const start = starts[0];
  if (!start || starts.length !== 1 || start.frame.recordDigest !== parent) return null;
  const turn = markers.filter((marker) => marker.turn === start.turn);
  const ends = turn.filter((marker) => marker.kind === 'completed');
  const end = ends[0];
  if (
    !end ||
    ends.length !== 1 ||
    instant(start.at) >= instant(end.at) ||
    turn.some(
      (marker) => marker.kind === 'interrupted' || instant(marker.at) < instant(start.at),
    ) ||
    markers.some((marker) => marker.turn !== start.turn && instant(marker.at) <= instant(end.at))
  )
    return null;
  return { start, end };
}

function edgeLine(marker: Activity, edge: 'start' | 'end') {
  const { frame, child, at } = marker;
  const span = pseudonym('codex-subagent', frame.recordDigest, child);
  return eventLine(
    frame,
    'time_span',
    `subagent-${edge}\n${child}`,
    { span, edge, phase: 'subagent', activity: 'work', waitReason: null },
    at,
  );
}

function childGap(frame: GapFrame, child: string, reason: 'missing_time' | 'invalid_record') {
  return gapLine(
    { ...frame, recordDigest: child, session: child, clientVersion: null },
    `subagent\n${reason}`,
    { dimension: 'time', reason, records: 1 },
  );
}

// Stage each file separately until the reader has admitted it.
export class RolloutActivity {
  link?: { child: string; parent: string };
  readonly markers: Activity[] = [];
  readonly invalid = new Set<string>();
  readonly repeated: Repeated[] = [];
  /** The answers whose tokens this file itself records. */
  readonly responses = new Set<string>();

  add(marker: Activity) {
    this.markers.push(marker);
  }
}

export class CodexSubagents {
  // A null parent records conflicting claims, even if a later copy repeats one of them.
  private readonly links = new Map<string, string | null>();
  private readonly invalid = new Set<string>();
  private readonly markers: Activity[] = [];
  private readonly repeated: Repeated[] = [];
  /** The answers that the files of each helper record. */
  private readonly answered = new Map<string, Set<string>>();

  include(record: RolloutActivity) {
    if (record.link) {
      const { child, parent } = record.link;
      const existing = this.links.get(child);
      this.links.set(child, existing === undefined || existing === parent ? parent : null);
      this.answered.set(child, record.responses.union(this.answered.get(child) ?? new Set()));
    }
    for (const answer of record.repeated) this.repeated.push(answer);
    for (const child of record.invalid) this.invalid.add(child);
    for (const marker of record.markers) this.markers.push(marker);
  }

  private distinctMarkers() {
    const distinct: Activity[] = [];
    const ambiguous = new Set<string>();
    for (const copies of Map.groupBy(this.markers, (marker) => marker.item).values()) {
      const first = copies[0]!;
      if (copies.some((marker) => markerOrder(first, marker) !== 0)) {
        for (const marker of copies) {
          ambiguous.add(marker.child);
          distinct.push(marker);
        }
      } else {
        // Copies establish one fact. Only a shared attribute can be displayed on it.
        const clientVersion = copies.every(
          (copy) => copy.frame.clientVersion === first.frame.clientVersion,
        )
          ? first.frame.clientVersion
          : null;
        distinct.push({ ...first, frame: { ...first.frame, clientVersion } });
      }
    }
    return { markers: distinct.sort(markerOrder), ambiguous };
  }

  /**
   * The answers of a reviewer that none of the thread's own helpers records. Their tokens stand only in
   * the copy, so each is a gap of the thread under review. An answer that a helper records counts there.
   */
  private lost(readable: Set<string> | undefined): string[] {
    const lines: string[] = [];
    const recorded = new Map<string, Set<string>>();
    for (const [child, parent] of this.links)
      if (parent !== null)
        recorded.set(
          parent,
          this.answered.get(child)!.union(recorded.get(parent) ?? new Set<string>()),
        );
    for (const { frame, place, response } of this.repeated)
      if (recorded.get(frame.recordDigest)?.has(response))
        readable?.add(eventId(frame, 'gap', place));
      else
        lines.push(
          gapLine(frame, place, { dimension: 'usage', reason: 'invalid_record', records: 1 }),
        );
    return lines;
  }

  lines(frame: GapFrame): string[] {
    const { markers, ambiguous } = this.distinctMarkers();
    const mixed = interleaved(markers);
    const children = Map.groupBy(markers, (marker) => marker.child);
    const lines = this.lost((frame.telemetry as ReadingContext).readable);
    const missing = new Set(this.links.keys());
    for (const [child, activity] of children) {
      const pair = pairOf(activity, this.links.get(child));
      if (!pair || ambiguous.has(child) || mixed.has(pair.start)) {
        missing.add(child);
        continue;
      }
      missing.delete(child);
      if (!this.invalid.has(child))
        lines.push(edgeLine(pair.start, 'start'), edgeLine(pair.end, 'end'));
    }
    for (const child of [...missing].sort())
      if (!this.invalid.has(child)) lines.push(childGap(frame, child, 'missing_time'));
    for (const child of [...this.invalid].sort())
      lines.push(childGap(frame, child, 'invalid_record'));
    return lines;
  }
}
