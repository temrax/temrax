// What makes two events with one id the same event. A version is a stored attribute only: it never
// decides identity or acceptance into the journal. So the comparison leaves out the time an event
// was observed and every version attribute: the event schema version, the adapter's version and the
// source's format and client versions. A source read again under another version is the same event, and the
// journal keeps the attributes of its first reading. The content is written with the keys of every
// object in sorted order, so the order in which a source or a reader wrote them never counts.
import {
  ObserverEventRefusal,
  readJournalEntry,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';
import { isText, readList } from './read-list.ts';

// Compare UTC instants at the same precision as the telemetry attribution.
export const instant = (at: string) =>
  at.replace(/(?:\.(\d+))?Z$/u, (_, fraction = '') => `.${fraction.padEnd(9, '0')}Z`);

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// A version 1 reading cannot contradict facts its schema could not express.
function originalPayload(event: ObserverEvent) {
  if (event.schemaVersion === 1) return event.payload;
  switch (event.kind) {
    case 'usage': {
      const { provider, model, billing, tokens } = event.payload;
      return { provider, model, billing, tokens };
    }
    case 'review_outcome': {
      const { operation, status, verdict, findings, result } = event.payload;
      return { operation, status, verdict, findings, result };
    }
    case 'verification_outcome': {
      const { run, candidate, status, complete, gateValid } = event.payload;
      return { run, candidate, status, complete, gateValid };
    }
    case 'merge': {
      const { delivery, commit } = event.payload;
      return { delivery, commit };
    }
    default:
      return event.payload;
  }
}

/** Preserve the original canonical form for existing disclosure IDs. */
export function comparableContent(
  event: ObserverEvent,
  version: ObserverEvent['schemaVersion'] = event.schemaVersion,
): string {
  const context =
    version !== 3 && event.schemaVersion === 3
      ? Object.fromEntries(Object.entries(event.context).filter(([key]) => key !== 'worktree'))
      : event.context;
  return canonical({
    ...event,
    context,
    schemaVersion: null,
    observedAt: null,
    source: { adapter: event.source.adapter, adapterVersion: null, formatVersion: null },
    payload: version === 1 ? originalPayload(event) : event.payload,
  });
}

// Facts of a usage that an earlier reader did not know: whose answer it was, and how it was paid.
// What only one of two readings knows does not contradict the other.
function sharedFacts(event: ObserverEvent, other: ObserverEvent): ObserverEvent {
  if (event.kind !== 'usage' || other.kind !== 'usage') return event;
  const { role, ...context } = event.context;
  const billing = other.payload.billing === null ? null : event.payload.billing;
  return {
    ...event,
    context: other.context.role === undefined ? context : event.context,
    payload: { ...event.payload, billing },
  } as ObserverEvent;
}

export function sameContent(a: ObserverEvent, b: ObserverEvent): boolean {
  const shared = a.schemaVersion < b.schemaVersion ? a.schemaVersion : b.schemaVersion;
  return (
    comparableContent(sharedFacts(a, b), shared) === comparableContent(sharedFacts(b, a), shared)
  );
}

/** Whether a reading of the same event knows a fact that this one does not. */
export const addsFacts = (known: ObserverEvent, event: ObserverEvent) =>
  known.kind === 'usage' &&
  event.kind === 'usage' &&
  ((known.context.role === undefined && event.context.role !== undefined) ||
    (known.payload.billing === null && event.payload.billing !== null));

// Every entry is read with the journal reader; an event repeated with the same content (an emitter
// that sent it twice, or a source read again under another version) is read once, and an id that
// names different content apart from the version attributes is left out whole.
export function readEvents(
  given: readonly string[],
  stream?: ObservationStream,
  excludeAdapter?: string,
  readEntry: EntryReader = readJournalEntry,
) {
  const lines = readList(given, isText, 'journalLines');
  const first: ObserverEvent[] = [];
  const places = new Map<string, number>();
  const comparisons = new Map<string, ObserverEvent>();
  const conflicting = new Set<string>();
  let refused = 0;
  let duplicates = 0;
  for (const line of lines) {
    let event: ObserverEvent;
    try {
      event = readEntry(line).event;
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      refused += 1;
      continue;
    }
    if (stream !== undefined && event.stream !== stream) continue;
    if (event.source.adapter === excludeAdapter) continue;
    const earlier = comparisons.get(event.eventId);
    if (earlier === undefined) {
      places.set(event.eventId, first.length);
      first.push(event);
      comparisons.set(event.eventId, event);
    } else if (sameContent(earlier, event)) {
      // The collector appended a fuller reading of the same event. It takes the first one's place.
      if (addsFacts(earlier, event)) {
        first[places.get(event.eventId)!] = event;
        comparisons.set(event.eventId, event);
        continue;
      }
      duplicates += 1;
      // Compare subsequent readings against the richest matching one.
      if (event.schemaVersion > earlier.schemaVersion) comparisons.set(event.eventId, event);
    } else conflicting.add(event.eventId);
  }
  const events = first.filter((item) => !conflicting.has(item.eventId));
  return { events, refused, duplicates, conflicting: conflicting.size };
}
