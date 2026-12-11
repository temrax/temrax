// What makes two events with one id the same event. A version is a stored attribute only: it never
// decides identity or acceptance into the journal. So the comparison leaves out the time an event
// was observed and every version attribute: the event schema version, the adapter's version and the
// source's format version. A source read again under another version is the same event, and the
// journal keeps the attributes of its first reading.
import type { ObserverEvent } from '@temrax/schema/observer-event';

/** The event's content as compared between two readings: no observation time, no version. */
export function comparableContent(event: ObserverEvent): string {
  return JSON.stringify({
    ...event,
    schemaVersion: null,
    observedAt: null,
    source: { ...event.source, adapterVersion: null, formatVersion: null },
  });
}
