import type { TelemetryContext } from '@temrax/core/observation';
import type { EventContext, GapPayload, ObserverEvent } from '@temrax/schema/observer-event';
import { sha256 } from './record.ts';

type Kind = ObserverEvent['kind'];
export type PayloadOf<K extends Kind> = Extract<ObserverEvent, { kind: K }>['payload'];

/** What every event read from one record shares. */
export interface RecordFrame {
  readonly adapter: string;
  readonly adapterVersion: number;
  /** The observed format version; `null` only for a gap whose version is unknown. */
  readonly formatVersion: string | null;
  /** SHA-256 of the record's bytes: the stable identity of the source record. */
  readonly recordDigest: string;
  readonly telemetry: TelemetryContext;
  /** The adapter's own client key; it replaces any client the caller named. */
  readonly client?: string;
}

/**
 * The event id: SHA-256 over the adapter, the record digest, the kind and the event's place in the
 * record. Adapter and format versions are left out, so a record read again keeps its ids.
 */
export function eventId(frame: RecordFrame, kind: Kind, place: string): string {
  return sha256([frame.adapter, frame.recordDigest, kind, place].join('\n'));
}

function contextOf(frame: RecordFrame): EventContext {
  return frame.client === undefined
    ? { ...frame.telemetry.context }
    : { ...frame.telemetry.context, client: frame.client };
}

/** One observer event of schema version 1 as a JSON line. Neither record carries a time. */
export function eventLine<K extends Kind>(
  frame: RecordFrame,
  kind: K,
  place: string,
  payload: PayloadOf<K>,
): string {
  return JSON.stringify({
    schemaVersion: 1,
    kind,
    eventId: eventId(frame, kind, place),
    occurredAt: null,
    observedAt: frame.telemetry.observedAt,
    stream: frame.telemetry.stream,
    source: {
      adapter: frame.adapter,
      adapterVersion: frame.adapterVersion,
      formatVersion: frame.formatVersion,
    },
    context: contextOf(frame),
    payload,
  });
}

export const gapLine = (frame: RecordFrame, place: string, payload: GapPayload): string =>
  eventLine(frame, 'gap', place, payload);
