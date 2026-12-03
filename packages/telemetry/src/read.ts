import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import {
  ObserverEventRefusal,
  parseObserverEvent,
  type EventContext,
  type GapPayload,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { buildEventLine, type RecordFrame } from './event-line.ts';
import { sha256 } from './record.ts';

// The attribution the caller gave; an adapter may add its own client, and its record's own session
// pseudonym where the caller named none, but never change these.
const attributionKeys = ['delivery', 'cut', 'run', 'role'] as const;

function parsed(line: unknown): ObserverEvent | null {
  if (typeof line !== 'string') return null;
  try {
    return parseObserverEvent(line);
  } catch (error) {
    if (error instanceof ObserverEventRefusal) return null;
    throw error;
  }
}

const sameAttribution = (event: EventContext, caller: EventContext): boolean =>
  attributionKeys.every((key) => event[key] === caller[key]) &&
  (caller.session === undefined || event.session === caller.session);

// A line counts only when it is a valid event of exactly this adapter, version and read.
function isAdmitted(
  event: ObserverEvent | null,
  source: TelemetrySource,
  version: string,
  telemetry: TelemetryContext,
): event is ObserverEvent {
  return (
    event !== null &&
    event.source.adapter === source.adapter &&
    event.source.adapterVersion === source.adapterVersion &&
    event.source.formatVersion === version &&
    event.stream === telemetry.stream &&
    event.observedAt === telemetry.observedAt &&
    sameAttribution(event.context, telemetry.context)
  );
}

// A gap of the reader itself. A version token the event schema refuses is reported as unknown.
function readerGap(frame: RecordFrame, place: string, payload: GapPayload): string {
  const line = buildEventLine(frame, 'gap', place, payload);
  if (parsed(line) !== null) return line;
  return buildEventLine({ ...frame, formatVersion: null }, 'gap', place, payload);
}

// An independent, frozen copy of the caller's context: the adapter reads it and cannot change the
// attribution the reader checks its lines against, nor the caller's own object.
function snapshotOf(telemetry: TelemetryContext): TelemetryContext {
  return Object.freeze({
    stream: telemetry.stream,
    observedAt: telemetry.observedAt,
    context: Object.freeze({ ...telemetry.context }),
  });
}

function checkedFrame(
  source: TelemetrySource,
  record: TelemetryRecord,
  telemetry: TelemetryContext,
) {
  const frame: RecordFrame = {
    adapter: source.adapter,
    adapterVersion: source.adapterVersion,
    formatVersion: null,
    recordDigest: sha256(record.bytes),
    telemetry,
  };
  // The caller's adapter, stream, time and attribution must form a valid event before any read.
  const probe = parsed(
    buildEventLine(frame, 'gap', 'probe', {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    }),
  );
  if (probe === null || !sameAttribution(probe.context, telemetry.context))
    throw new TypeError('invalid telemetry source or context');
  return frame;
}

/**
 * Reads one record through a versioned adapter (REQ-OBS-005, REQ-CORE-011, claims 8 and 13). A
 * version the adapter cannot observe or does not list, a record it refuses, a throwing decoder
 * and every line that is not a valid event of this adapter and read become a `gap` event. Nothing
 * is ever read as zero, and nothing here blocks: the result is a list of valid event lines.
 * Throws `TypeError` only for an invalid caller context, before the record is read.
 */
export function readTelemetryRecord(
  source: TelemetrySource,
  record: TelemetryRecord,
  caller: TelemetryContext,
): readonly string[] {
  if (!(record?.bytes instanceof Uint8Array)) throw new TypeError('invalid telemetry record');
  const telemetry = snapshotOf(caller);
  const frame = checkedFrame(source, record, telemetry);
  let version: string | null;
  try {
    version = source.observeVersion(record);
  } catch {
    return [
      readerGap(frame, 'record', { dimension: 'source', reason: 'invalid_record', records: 1 }),
    ];
  }
  if (typeof version !== 'string' || !source.formatVersions.includes(version))
    return [
      readerGap(
        { ...frame, formatVersion: typeof version === 'string' ? version : null },
        'version',
        { dimension: 'source', reason: 'unknown_format_version', records: 1 },
      ),
    ];
  const known = { ...frame, formatVersion: version };
  let lines: unknown;
  try {
    lines = source.decode(record, version, telemetry);
  } catch {
    return [
      readerGap(known, 'record', { dimension: 'source', reason: 'invalid_record', records: 1 }),
    ];
  }
  if (!Array.isArray(lines))
    return [
      readerGap(known, 'record', { dimension: 'source', reason: 'invalid_record', records: 1 }),
    ];
  return lines.map((line: unknown, index) =>
    isAdmitted(parsed(line), source, version, telemetry)
      ? (line as string)
      : readerGap(known, `line-${index}`, {
          dimension: 'source',
          reason: 'invalid_record',
          records: 1,
        }),
  );
}
