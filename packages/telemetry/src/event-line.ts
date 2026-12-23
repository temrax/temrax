import type { TelemetryContext } from '@temrax/core/observation';
import { hasFixedSecret } from '@temrax/schema/json-text';
import version2 from '@temrax/schema/observer-event-v2.schema.json' with { type: 'json' };
import {
  ObserverEventRefusal,
  readObserverEvent,
  type EventContext,
  type GapPayload,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { sha256 } from './record.ts';

export { pseudonym } from './record.ts';

type Kind = ObserverEvent['kind'];
export type PayloadOf<K extends Kind> = Extract<ObserverEvent, { kind: K }>['payload'];

// Source formats admit wider effort strings. Only the added fact can be lost here.
const key = new RegExp(version2.$defs.key.pattern, 'u');
export function usageEffort(value: string | null): string | null {
  return value !== null && key.test(value) && !hasFixedSecret([value]) ? value : null;
}

/** What every event read from one record shares. */
export interface RecordFrame {
  /** Writers opt in together with the payload and source changes. */
  readonly schemaVersion?: 2 | 3;
  readonly worktree?: string | null;
  readonly clientVersion?: string | null;
  readonly adapter: string;
  readonly adapterVersion: number;
  /** The observed format version; `null` only for a gap whose version is unknown. */
  readonly formatVersion: string | null;
  /**
   * The stable identity of the source record: the SHA-256 of a whole file's bytes, or of the
   * session a growing file belongs to, so that a record read again keeps its event ids.
   */
  readonly recordDigest: string;
  readonly telemetry: TelemetryContext;
  /** The adapter's own client key; it replaces any client the caller named. */
  readonly client?: string;
  /** The record's own session pseudonym; used only where the caller named no session. */
  readonly session?: string;
}

/**
 * The event id: SHA-256 over the adapter, the record identity, the kind and the event's place in
 * the record. Adapter and format versions are left out, so a record read again keeps its ids.
 */
export function eventId(frame: RecordFrame, kind: Kind, place: string): string {
  return sha256([frame.adapter, frame.recordDigest, kind, place].join('\n'));
}

function contextOf(frame: RecordFrame): EventContext {
  const caller = frame.telemetry.context;
  return {
    ...caller,
    ...(caller.session === undefined && frame.session !== undefined
      ? { session: frame.session }
      : {}),
    ...(frame.client === undefined ? {} : { client: frame.client }),
  };
}

/** Whom a session can call inside its own work. Only the client's file tells them apart from it. */
export const CALLED_ROLES: ReadonlySet<string> = new Set(['advisor', 'helper']);

/**
 * The frame for what such a role did. The session still says which change the work was for. A role
 * that the caller gives the whole record stays.
 */
export const withRole = (frame: RecordFrame, role: 'advisor' | 'helper'): RecordFrame => ({
  ...frame,
  telemetry: { ...frame.telemetry, context: { role, ...frame.telemetry.context } },
});

/** One event as a JSON line, not yet checked; `occurredAt` is the source's own time or `null`. */
export function buildEventLine<K extends Kind>(
  frame: RecordFrame,
  kind: K,
  place: string,
  payload: PayloadOf<K>,
  occurredAt: string | null = null,
): string {
  return JSON.stringify({
    schemaVersion: frame.schemaVersion ?? 1,
    kind,
    eventId: eventId(frame, kind, place),
    occurredAt,
    observedAt: frame.telemetry.observedAt,
    stream: frame.telemetry.stream,
    source: {
      adapter: frame.adapter,
      adapterVersion: frame.adapterVersion,
      formatVersion: frame.formatVersion,
      ...(frame.schemaVersion !== undefined ? { clientVersion: frame.clientVersion ?? null } : {}),
    },
    context:
      frame.schemaVersion === 3
        ? { ...contextOf(frame), worktree: frame.worktree ?? null }
        : contextOf(frame),
    payload,
  });
}

export function isValidEvent(line: string): boolean {
  try {
    readObserverEvent(line);
    return true;
  } catch (error) {
    if (error instanceof ObserverEventRefusal) return false;
    throw error;
  }
}

/**
 * One event as a JSON line that `readObserverEvent` reads. A value the
 * schema refuses (a path in a model name, free text in a catalogue name) never leaves an adapter:
 * the line becomes a gap `source`/`invalid_record` at the same place. Only a context that cannot
 * form any valid event is a `TypeError`.
 */
export function eventLine<K extends Kind>(
  frame: RecordFrame,
  kind: K,
  place: string,
  payload: PayloadOf<K>,
  occurredAt: string | null = null,
): string {
  const line = buildEventLine(frame, kind, place, payload, occurredAt);
  if (isValidEvent(line)) return line;
  const gap = buildEventLine(frame, 'gap', place, {
    dimension: 'source',
    reason: 'invalid_record',
    records: 1,
  });
  if (isValidEvent(gap)) return gap;
  throw new TypeError('invalid telemetry context');
}

export const gapLine = (frame: RecordFrame, place: string, payload: GapPayload): string =>
  eventLine(frame, 'gap', place, payload);
