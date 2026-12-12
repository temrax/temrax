import type { ObserverEvent } from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';

const WORK = 'router-work-result';
const places = ['binding', 'attempt-0-cost'] as const;
const gapId = (adapter: string, digest: string, place: string) =>
  sha256([adapter, digest, 'gap', place].join('\n'));

// A journal has no field for the original file digest. Where the v1 reader
// already recorded a version gap, its ID identifies that exact file. Link the
// new, more specific disclosure to it without changing any measurement ID.
function versionGaps(events: readonly ObserverEvent[]) {
  return events.filter(
    (event) =>
      event.source.adapter === 'router-result' &&
      event.source.formatVersion === '2' &&
      event.kind === 'gap' &&
      event.payload.dimension === 'source' &&
      event.payload.reason === 'unknown_format_version',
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
