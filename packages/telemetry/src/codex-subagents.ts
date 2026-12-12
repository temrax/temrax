import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';

// Only pseudonyms and marker facts survive the reading of one rollout. A collection may
// encounter the child first, or read copies of a thread in several folders.
export interface Activity {
  readonly frame: RecordFrame;
  readonly turn: string;
  readonly child: string;
  readonly item: string;
  readonly kind: 'started' | 'interacted' | 'interrupted' | 'completed';
  readonly at: string;
}

interface Link {
  readonly frame: RecordFrame;
  readonly parent: string;
}

const instant = (at: string) =>
  at.replace(/(?:\.(\d+))?Z$/u, (_, fraction = '') => `.${fraction.padEnd(9, '0')}Z`);

const sameMarker = (a: Activity, b: Activity) =>
  a.turn === b.turn && a.child === b.child && a.kind === b.kind && a.at === b.at;

// A simultaneous start cannot prove that another child has already ended. Judge ties
// the same way regardless of the order in which the folders were read.
function markerOrder(a: Activity, b: Activity) {
  const byTime = instant(a.at).localeCompare(instant(b.at));
  return byTime || Number(b.kind === 'started') - Number(a.kind === 'started');
}

// A second child inside an open interval puts both starts in doubt, including a nested
// pair. When several are already open they have all been marked.
function interleaved(markers: readonly Activity[]): Set<Activity> {
  const affected = new Set<Activity>();
  for (const turn of Map.groupBy(markers, (marker) => marker.turn).values()) {
    const open = new Map<string, Activity>();
    for (const marker of turn.sort(markerOrder)) {
      const { kind, child } = marker;
      if (open.size > 0 && !open.has(child)) {
        affected.add(marker);
        if (open.size === 1) affected.add(open.values().next().value!);
      }
      if (kind === 'started') open.set(child, marker);
      if (kind === 'completed' || kind === 'interrupted') open.delete(child);
    }
  }
  return affected;
}

function pairOf(markers: readonly Activity[], parent: string | undefined) {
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
    turn.some((marker) => marker.kind === 'interrupted') ||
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

function missingTime(frame: RecordFrame, child: string) {
  return gapLine({ ...frame, clientVersion: null }, `subagent\n${child}`, {
    dimension: 'time',
    reason: 'missing_time',
    records: 1,
  });
}

export class CodexSubagents {
  private readonly links = new Map<string, Link>();
  private readonly items = new Map<string, Activity>();
  private readonly markers: Activity[] = [];
  private readonly completed = new WeakMap<RecordFrame, Set<string>>();
  private readonly ambiguous = new Set<string>();
  private readonly invalid = new Set<string>();

  link(frame: RecordFrame, parent: string) {
    const child = frame.recordDigest;
    const existing = this.links.get(child);
    if (existing && existing.parent !== parent) this.ambiguous.add(child);
    else this.links.set(child, { frame, parent });
  }

  // The individual refused line already accounts for this gap. Do not accept a different
  // copy of the same child's evidence in its place.
  refuse(child: string) {
    this.invalid.add(child);
  }

  add(marker: Activity) {
    // A single file has a physical order. Check every copy before folding duplicates.
    // Across files there is no such order, so only the timestamps can order the pair.
    const completed = this.completed.get(marker.frame);
    if (marker.kind === 'completed')
      this.completed.set(marker.frame, (completed ?? new Set()).add(marker.child));
    if (marker.kind === 'started' && completed?.has(marker.child)) this.ambiguous.add(marker.child);
    const other = this.items.get(marker.item);
    if (other) {
      if (sameMarker(other, marker)) return;
      this.ambiguous.add(other.child);
      this.ambiguous.add(marker.child);
    } else this.items.set(marker.item, marker);
    this.markers.push(marker);
  }

  lines(): string[] {
    const mixed = interleaved(this.markers);
    const children = Map.groupBy(this.markers, (marker) => marker.child);
    const lines: string[] = [];
    for (const [child, activity] of children) {
      if (this.invalid.has(child)) continue;
      const link = this.links.get(child);
      const pair = pairOf(activity, link?.parent);
      if (!pair || this.ambiguous.has(child) || mixed.has(pair.start)) {
        lines.push(missingTime(activity[0]!.frame, child));
        continue;
      }
      lines.push(edgeLine(pair.start, 'start'), edgeLine(pair.end, 'end'));
    }
    for (const [child, link] of this.links)
      if (!children.has(child) && !this.invalid.has(child))
        lines.push(missingTime(link.frame, child));
    return lines;
  }
}
