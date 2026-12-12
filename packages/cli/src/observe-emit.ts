// The operation record is the projection of one command line. Only the fields below cross
// into the adapter. In particular the locations used to reach the inbox never do.
import { createHash } from 'node:crypto';
import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { isOperationSpan, MARK_SOURCE, OPERATION_SOURCE, SIZE_SOURCE } from '@temrax/observer';
import {
  parseObserverEvent,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { readTelemetryRecord, TelemetryRecordRefusal } from '@temrax/telemetry';
import type { ParsedOptions } from './options.ts';

const fields = [
  'kind',
  'name',
  'size',
  'delivery',
  'cut',
  'run',
  'role',
  'class',
  'count',
  'subject',
  'edge',
  'phase',
  'span',
  'wait-reason',
] as const;

export const OPERATION_OPTIONS = {
  ...Object.fromEntries(fields.map((name) => [`--${name}`, 'value'] as const)),
  '--format-version': 'value',
  '--at': 'value',
  '--no-spec': 'flag',
} as const;

type Operation = Readonly<Record<string, string>>;

// The compact projection fits in 4 KiB even with every identifier at its maximum length.
// Requiring the encoder's exact spelling also excludes duplicate member names.
function readOperation(record: TelemetryRecord): Operation {
  if (record.bytes.byteLength > 4 * 1024) throw new TelemetryRecordRefusal();
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(record.bytes);
  const value: unknown = JSON.parse(text);
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((field) => typeof field !== 'string') ||
    JSON.stringify(value) !== text
  )
    throw new TelemetryRecordRefusal();
  return value as Operation;
}

// The event reader checks the identifiers, classes, timestamps, edge and wait reason. Here
// we also require the attribution of each operation and reject fields of another kind.
function payloadOf(kind: string, args: Operation, assignmentRoles: readonly string[]) {
  const { delivery, cut, edge, span, phase } = args;
  const only = (...names: string[]) => {
    if (Object.keys(args).some((name) => !names.includes(name))) throw new TelemetryRecordRefusal();
  };
  switch (kind) {
    case 'mark':
      only('name');
      return { span: args.name, edge: 'start', phase: 'mark', activity: 'work', waitReason: null };
    case 'size':
      only('delivery', 'size');
      if (!args.size || !['S', 'M', 'L'].includes(args.size)) throw new TelemetryRecordRefusal();
      return {
        span: delivery,
        edge: 'start',
        phase: `size_${args.size.toLowerCase()}`,
        activity: 'work',
        waitReason: null,
      };
    case 'intervention':
      only('delivery', 'class', 'count');
      if (!delivery || !args.count || !/^[1-9][0-9]*$/u.test(args.count))
        throw new TelemetryRecordRefusal();
      return { class: args.class, count: Number(args.count) };
    case 'amendment':
      only('delivery', 'cut', 'class', 'subject');
      return { cut, subject: args.subject ?? 'amendment', class: args.class };
    case 'delivery_cut':
      only('delivery', 'cut', 'no-spec');
      if (args['no-spec'] === undefined) return { delivery, link: 'cut', cut };
      if (args['no-spec'] !== 'true' || cut !== undefined) throw new TelemetryRecordRefusal();
      return { delivery, link: 'no_spec', cut: null };
    case 'spec_run':
      only('cut', 'edge');
      return { cut, edge };
    case 'time_span': {
      only('delivery', 'cut', 'role', 'span', 'phase', 'edge', 'wait-reason');
      if ((!delivery && !cut) || !isOperationSpan(args.role, phase, assignmentRoles))
        throw new TelemetryRecordRefusal();
      const waitReason = args['wait-reason'] ?? null;
      return { span, edge, phase, activity: waitReason === null ? 'work' : 'wait', waitReason };
    }
    default:
      throw new TelemetryRecordRefusal();
  }
}

const adapterVersion = 1;

const sourceOf = (kind: string | undefined) =>
  kind === 'mark' ? MARK_SOURCE : kind === 'size' ? SIZE_SOURCE : OPERATION_SOURCE;

// Keep the host clock's millisecond spelling and any finer precision supplied by the caller.
// Leave the calendar fields intact for the schema reader, including impossible dates.
function canonicalTime(at: string): string {
  return at.replace(
    /(:\d{2})(?:\.(\d{1,9}))?Z$/u,
    (_, seconds: string, fraction = '') =>
      `${seconds}.${fraction.replace(/0+$/u, '').padEnd(3, '0')}Z`,
  );
}

function decode(
  record: TelemetryRecord,
  version: string,
  telemetry: TelemetryContext,
  assignmentRoles: readonly string[],
): string[] {
  const { formatVersion, at, kind, run, ...args } = readOperation(record);
  if (version !== '1' || formatVersion !== version || !kind || !at)
    throw new TelemetryRecordRefusal();
  const adapter = sourceOf(kind);
  const process = adapter !== OPERATION_SOURCE;
  if (process && run !== undefined) throw new TelemetryRecordRefusal();
  const context = process ? {} : { delivery: args.delivery, cut: args.cut, run, role: args.role };
  const payload = payloadOf(kind, args, assignmentRoles);
  const occurredAt = canonicalTime(at);
  const eventId = createHash('sha256')
    .update(JSON.stringify([adapter, kind, occurredAt, context, payload]))
    .digest('hex');
  return [
    JSON.stringify({
      schemaVersion: 1,
      kind: process ? 'time_span' : kind,
      eventId,
      occurredAt,
      observedAt: telemetry.observedAt,
      stream: telemetry.stream,
      source: { adapter, adapterVersion, formatVersion },
      context,
      payload,
    }),
  ];
}

function operationSource(
  adapter: string,
  assignmentRoles: readonly string[],
): VersionedTelemetrySource {
  return {
    adapter,
    adapterVersion,
    reading: 'versioned',
    formatVersions: Object.freeze(['1']),
    observeVersion(record: TelemetryRecord) {
      const { formatVersion } = readOperation(record);
      // A gap may carry a version token, never arbitrary text supplied as the version.
      return formatVersion && /^[0-9]{1,16}$/u.test(formatVersion) ? formatVersion : null;
    },
    decode: (record, version, context) => decode(record, version, context, assignmentRoles),
  };
}

export function operationEvent(
  options: ParsedOptions,
  stream: ObservationStream,
  observedAt: string,
  assignmentRoles: readonly string[],
): ObserverEvent {
  const args = Object.fromEntries(fields.map((name) => [name, options.value(`--${name}`)]));
  const operation = {
    formatVersion: options.value('--format-version') ?? '1',
    at: options.value('--at') ?? observedAt,
    ...args,
    'no-spec': options.flag('--no-spec') ? 'true' : undefined,
  };
  const record = { bytes: new TextEncoder().encode(JSON.stringify(operation)) };
  const source = operationSource(sourceOf(args.kind), assignmentRoles);
  const read = (context: TelemetryContext['context']) =>
    readTelemetryRecord(source, record, { stream, observedAt, context })[0]!;
  let line: string;
  try {
    line = read(
      source.adapter === OPERATION_SOURCE
        ? { delivery: args.delivery, cut: args.cut, role: args.role, run: args.run }
        : {},
    );
  } catch (error) {
    // The reader rejects a malformed caller context before decoding. The same invalid record
    // without attribution still yields a gap, without copying the bad identifier into it.
    if (!(error instanceof TypeError)) throw error;
    line = read({});
  }
  const event = parseObserverEvent(line);
  // The reader copies the caller's attribution onto gaps. The rejected role may itself be text.
  if (event.kind === 'gap' && event.context.role !== undefined) {
    const { delivery, cut, run } = event.context;
    return { ...event, context: { delivery, cut, run } };
  }
  return event;
}

// The inbox has additional privacy checks. If one refuses the event, no part of the
// attribution can be trusted to pass it, even on the gap.
export function refusedOperation(event: ObserverEvent): ObserverEvent {
  return {
    schemaVersion: 1,
    kind: 'gap',
    eventId: createHash('sha256')
      .update(`${event.source.adapter}\nrefused\n${event.eventId}`)
      .digest('hex'),
    occurredAt: null,
    observedAt: event.observedAt,
    stream: event.stream,
    source: event.source,
    context: {},
    payload: { dimension: 'source', reason: 'invalid_record', records: 1 },
  };
}
