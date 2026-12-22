import type { ObserverEvent } from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';

type Gap = Extract<ObserverEvent, { kind: 'gap' }>;
const WORK = 'router-work-result';
const places = ['binding', 'attempt-0-cost'] as const;
const gapId = (adapter: string, digest: string, place: string) =>
  sha256([adapter, digest, 'gap', place].join('\n'));

const isVersionGap = (event: ObserverEvent): event is Gap =>
  event.kind === 'gap' &&
  event.payload.dimension === 'source' &&
  event.payload.reason === 'unknown_format_version';
const readLaterId = (gap: ObserverEvent) => gapId(gap.source.adapter, gap.eventId, 'version');

/**
 * The notes that a record with a version gap in the journal has been read since. `readable` holds
 * the ids that the gaps of the records read now would have, each from the SHA-256 of its bytes. A
 * note repeats the gap with the gap's own id as its record identity, so it names that one record.
 */
export function readLaterNotes(
  events: readonly ObserverEvent[],
  readable: ReadonlySet<string>,
  observedAt: string,
): Gap[] {
  return events
    .filter((event) => isVersionGap(event) && readable.has(event.eventId))
    .map((gap) => ({ ...(gap as Gap), eventId: readLaterId(gap), observedAt }));
}

/** The version gaps with such a note, and the notes themselves. Nothing of them is missing now. */
export function readLater(events: readonly ObserverEvent[]): Set<string> {
  const gaps = events.filter(isVersionGap);
  const ids = new Set(gaps.map((gap) => gap.eventId));
  return new Set(
    gaps.flatMap((gap) => (ids.has(readLaterId(gap)) ? [gap.eventId, readLaterId(gap)] : [])),
  );
}

// A journal has no field for the original file digest. Where the v1 reader
// already recorded a version gap, its ID identifies that exact file. Link the
// new, more specific disclosure to it without changing any measurement ID.
function versionGaps(events: readonly ObserverEvent[]) {
  return events.filter(
    (event) =>
      event.source.adapter === 'router-result' &&
      event.source.formatVersion === '2' &&
      isVersionGap(event),
  );
}

function workGap(event: ObserverEvent) {
  const { run } = event.context;
  if (event.source.adapter !== WORK || event.kind !== 'gap' || !run) return;
  if (
    event.payload.dimension === 'attribution' &&
    event.payload.reason === 'missing_source' &&
    !event.context.delivery
  )
    return { run, place: 'binding' };
  if (event.payload.dimension === 'cost' && event.context.delivery)
    return { run, place: 'attempt-0-cost' };
}

function versionLinks(gaps: readonly ObserverEvent[]) {
  const links = new Map<string, { version: string; place: string }>();
  for (const { eventId: version } of gaps)
    for (const place of places) links.set(gapId(WORK, version, place), { version, place });
  return links;
}

// Each old file has its own gap, even if two files serialize the same job.
// Remember a prior link on subsequent reads that no longer have the original bytes.
export function workGapLinks(
  events: readonly ObserverEvent[],
  records: ReadonlyMap<string, string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const ids = new Map<string, Set<string>>();
  const gaps = versionGaps(events);
  const previous = new Set(gaps.map((event) => event.eventId));
  if (!previous.size) return ids;
  for (const [digest, run] of records) {
    const version = gapId('router-result', digest, 'version');
    if (!previous.has(version)) continue;
    for (const place of places) {
      const job = gapId(WORK, run, place);
      const links = ids.get(job) ?? new Set<string>();
      links.add(gapId(WORK, version, place));
      ids.set(job, links);
    }
  }
  const linked = versionLinks(gaps);
  for (const event of events) {
    const gap = workGap(event);
    if (!gap || linked.get(event.eventId)?.place !== gap.place) continue;
    const job = gapId(WORK, gap.run, gap.place);
    if (!ids.has(job)) ids.set(job, new Set([event.eventId]));
  }
  return ids;
}

// Count the current disclosure once per job and place. Only a matching
// successor can retire a version gap. Unrelated files stay visible.
export function resolvedVersions(events: readonly ObserverEvent[]): Set<string> {
  const resolved = new Set<string>();
  const links = versionLinks(versionGaps(events));
  if (!links.size) return resolved;
  const seen = new Set<string>();
  for (const event of events) {
    const gap = workGap(event);
    if (!gap) continue;
    const job = gapId(WORK, gap.run, gap.place);
    const link = links.get(event.eventId);
    if (link?.place === gap.place) resolved.add(link.version);
    else if (event.eventId !== job) continue;
    if (seen.has(job)) resolved.add(event.eventId);
    seen.add(job);
  }
  return resolved;
}
