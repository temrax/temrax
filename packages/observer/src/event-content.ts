// What makes two events with one id the same event. A version is a stored attribute only: it never
// decides identity or acceptance into the journal. So the comparison leaves out the time an event
// was observed and every version attribute: the event schema version, the adapter's version and the
// source's format version. A source read again under another version is the same event, and the
// journal keeps the attributes of its first reading. The content is written with the keys of every
// object in sorted order, so the order in which a source or a reader wrote them never counts.
import type { ObserverEvent } from '@temrax/schema/observer-event';

function canonical(value: unknown): string {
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

/** The event's content as compared between two readings: no observation time, no version. */
export function comparableContent(event: ObserverEvent): string {
  return canonical({
    ...event,
    schemaVersion: null,
    observedAt: null,
    source: { ...event.source, adapterVersion: null, formatVersion: null },
  });
}
