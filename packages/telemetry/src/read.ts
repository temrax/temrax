import type {
  OutsideReading,
  TelemetryContext,
  TelemetryFile,
  TelemetryRecord,
  TelemetrySource,
} from '@temrax/core/observation';
import {
  ObserverEventRefusal,
  readObserverEvent,
  type EventContext,
  type GapPayload,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { buildEventLine, CALLED_ROLES, eventId, type RecordFrame } from './event-line.ts';
import { digestOf, sha256, TelemetryRecordRefusal } from './record.ts';

// The attribution the caller gave; an adapter may add its own client, and its record's own session
// pseudonym where the caller named none, but never change these.
const attributionKeys = ['delivery', 'cut', 'run', 'role'] as const;

function parsed(line: unknown): ObserverEvent | null {
  if (typeof line !== 'string') return null;
  try {
    return readObserverEvent(line);
  } catch (error) {
    if (error instanceof ObserverEventRefusal) return null;
    throw error;
  }
}

// An adapter never attributes its events. It only says which answers of a session were not its own.
const callerContext = ({ kind, context }: ObserverEvent, caller: EventContext): EventContext => {
  const { role, ...rest } = context;
  const called = kind === 'usage' && caller.role === undefined && CALLED_ROLES.has(role ?? '');
  return called ? rest : context;
};
const sameAttribution = (event: EventContext, caller: EventContext): boolean =>
  attributionKeys.every((key) => event[key] === caller[key]) &&
  (caller.session === undefined || event.session === caller.session);

// A line counts only when it is a valid event of exactly this adapter and read, and, for a
// versioned format, of exactly the version observed. A structure reading compares no version: the
// client version is the attribute of each line.
function isAdmitted(
  event: ObserverEvent | null,
  source: TelemetrySource,
  version: string | null,
  telemetry: TelemetryContext,
): event is ObserverEvent {
  return (
    event !== null &&
    event.source.adapter === source.adapter &&
    event.source.adapterVersion === source.adapterVersion &&
    (version === null || event.source.formatVersion === version) &&
    event.stream === telemetry.stream &&
    event.observedAt === telemetry.observedAt &&
    sameAttribution(callerContext(event, telemetry.context), telemetry.context)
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

// Only a gap of the reader itself needs the digest, so a whole file is not read for it before.
function checkedFrame(
  source: TelemetrySource,
  digest: () => string,
  telemetry: TelemetryContext,
): RecordFrame {
  let known: string | undefined;
  const { adapter, adapterVersion } = source;
  const shared = { adapter, adapterVersion, formatVersion: null, telemetry };
  const frame = {
    ...shared,
    get recordDigest() {
      return (known ??= digest());
    },
  };
  // The caller's adapter, stream, time and attribution must form a valid event before any read.
  const probe = parsed(
    buildEventLine({ ...shared, recordDigest: sha256('') }, 'gap', 'probe', {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    }),
  );
  if (probe === null || !sameAttribution(probe.context, telemetry.context))
    throw new TypeError('invalid telemetry source or context');
  return frame;
}

const gapOf = (frame: RecordFrame, place: string) =>
  readerGap(frame, place, { dimension: 'source', reason: 'invalid_record', records: 1 });

// Every line of the decoder that is not a valid event of this adapter and read becomes a gap.
function admitted(
  lines: unknown,
  source: TelemetrySource,
  version: string | null,
  frame: RecordFrame,
) {
  if (!Array.isArray(lines)) return { lines: [gapOf(frame, 'record')], accepted: false };
  let accepted = true;
  const checked = lines.map((line: unknown, index) => {
    if (isAdmitted(parsed(line), source, version, frame.telemetry)) return line as string;
    accepted = false;
    return gapOf(frame, `line-${index}`);
  });
  return { lines: checked, accepted };
}

/** A caller's context that also learns what a reading has read completely. */
export interface ReadingContext extends TelemetryContext {
  /**
   * Takes the ids of gaps that an older reader left for what is read now: for a versioned record its
   * version gap, for a structure reading the gaps that its adapter names.
   */
  readonly readable?: Set<string>;
}

// Apply the same boundary to individual records and to events formed across records.
// Only a complete, admitted reading may contribute evidence to another reading.
export function readStructureEvents(
  source: Extract<TelemetrySource, { reading: 'structure' }>,
  digest: () => string,
  caller: ReadingContext,
  decode: (telemetry: ReadingContext, report: OutsideReading) => string[],
  outside?: OutsideReading,
) {
  const frame = checkedFrame(source, digest, snapshotOf(caller));
  const readable = new Set<string>();
  const names: (readonly string[])[] = [];
  let result;
  try {
    const decoded = decode(Object.freeze({ ...frame.telemetry, readable }), (members) => {
      names.push(Array.isArray(members) ? members.filter((name) => typeof name === 'string') : []);
    });
    result = admitted(decoded, source, null, frame);
  } catch (error) {
    // A file that is refused as a whole, in the middle of it, says nothing about its lines.
    if (error instanceof TelemetryRecordRefusal) names.length = 0;
    result = { lines: [gapOf(frame, 'record')], accepted: false };
  }
  if (outside !== undefined) for (const members of names) outside(members);
  if (result.accepted) for (const id of readable) caller.readable?.add(id);
  return result;
}

const isFile = (record: TelemetryRecord | TelemetryFile): record is TelemetryFile =>
  typeof (record as Partial<TelemetryFile> | null)?.pieces === 'function';

/**
 * Reads one record through an adapter (REQ-OBS-005, REQ-OBS-018, REQ-CORE-011, claims 8 and 13).
 * For a versioned format, a version the adapter cannot observe or does not list is a gap; a
 * structure reading compares no version. A record the adapter refuses, a throwing decoder and every
 * line that is not a valid event of this adapter and read become a `gap` event. Nothing is ever
 * read as zero, and nothing here blocks: the result is a list of valid event lines. `outside`
 * learns, for a structure reading, the member names of each line outside it. Throws `TypeError`
 * only for an invalid caller context, before the record is read.
 */
export function readTelemetryRecord(
  source: TelemetrySource,
  record: TelemetryRecord | TelemetryFile,
  caller: ReadingContext,
  outside?: OutsideReading,
): readonly string[] {
  if (!isFile(record) && !(record?.bytes instanceof Uint8Array))
    throw new TypeError('invalid telemetry record');
  const digest = () => digestOf(record);
  if (source.reading === 'structure')
    return readStructureEvents(
      source,
      digest,
      caller,
      (context, report) => source.decode(record, context, report),
      outside,
    ).lines;
  if (isFile(record)) throw new TypeError('invalid telemetry record');
  const telemetry = snapshotOf(caller);
  const frame = checkedFrame(source, digest, telemetry);
  if (source.reading !== 'versioned') return [gapOf(frame, 'record')];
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
    return [gapOf(known, 'record')];
  }
  const result = admitted(lines, source, version, known);
  if (result.accepted) caller.readable?.add(eventId(frame, 'gap', 'version'));
  return result.lines;
}
