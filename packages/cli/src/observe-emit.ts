// The operation record is the projection of one command line. Only the fields below cross
// into the adapter. In particular the locations used to reach the inbox never do.
import { createHash } from 'node:crypto';
import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import {
  parseObserverEvent,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { readTelemetryRecord, TelemetryRecordRefusal } from '@temrax/telemetry';
import type { ParsedOptions } from './options.ts';

const fields = [
  'kind',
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
function payloadOf(kind: string, args: Operation) {
  const { delivery, cut, edge, span, phase } = args;
  const only = (...names: string[]) => {
    if (Object.keys(args).some((name) => !names.includes(name))) throw new TelemetryRecordRefusal();
  };
  switch (kind) {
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
      if ((!delivery && !cut) || !args.role) throw new TelemetryRecordRefusal();
      const waitReason = args['wait-reason'] ?? null;
      return { span, edge, phase, activity: waitReason === null ? 'work' : 'wait', waitReason };
    }
    default:
      throw new TelemetryRecordRefusal();
  }
}

const adapter = 'observe-emit';
const adapterVersion = 1;

function decode(record: TelemetryRecord, version: string, telemetry: TelemetryContext): string[] {
  const { formatVersion, at, kind, run, ...args } = readOperation(record);
  if (version !== '1' || formatVersion !== version || !kind || !at)
    throw new TelemetryRecordRefusal();
  const context = { delivery: args.delivery, cut: args.cut, run, role: args.role };
  const payload = payloadOf(kind, args);
  const eventId = createHash('sha256')
    .update(JSON.stringify([adapter, kind, at, context, payload]))
    .digest('hex');
  return [
    JSON.stringify({
      schemaVersion: 1,
      kind,
      eventId,
      occurredAt: at,
      observedAt: telemetry.observedAt,
      stream: telemetry.stream,
      source: { adapter, adapterVersion, formatVersion },
      context,
      payload,
    }),
  ];
}

const operationSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['1']),
  observeVersion(record: TelemetryRecord) {
    const { formatVersion } = readOperation(record);
    // A gap may carry a version token, never arbitrary text supplied as the version.
    return formatVersion && /^[0-9]{1,16}$/u.test(formatVersion) ? formatVersion : null;
  },
  decode,
});

export function operationEvent(
  options: ParsedOptions,
  stream: ObservationStream,
  observedAt: string,
): ObserverEvent {
  const args = Object.fromEntries(fields.map((name) => [name, options.value(`--${name}`)]));
  const operation = {
    formatVersion: options.value('--format-version') ?? '1',
    at: options.value('--at') ?? observedAt,
    ...args,
    'no-spec': options.flag('--no-spec') ? 'true' : undefined,
  };
  const record = { bytes: new TextEncoder().encode(JSON.stringify(operation)) };
  const read = (context: TelemetryContext['context']) =>
    readTelemetryRecord(operationSource, record, { stream, observedAt, context })[0]!;
  let line: string;
  try {
    line = read({ delivery: args.delivery, cut: args.cut, role: args.role, run: args.run });
  } catch (error) {
    // The reader rejects a malformed caller context before decoding. The same invalid record
    // without attribution still yields a gap, without copying the bad identifier into it.
    if (!(error instanceof TypeError)) throw error;
    line = read({});
  }
  return parseObserverEvent(line);
}

// The inbox has additional privacy checks. If one refuses the event, no part of the
// attribution can be trusted to pass it, even on the gap.
export function refusedOperation(event: ObserverEvent): ObserverEvent {
  return {
    schemaVersion: 1,
    kind: 'gap',
    eventId: createHash('sha256').update(`${adapter}\nrefused\n${event.eventId}`).digest('hex'),
    occurredAt: null,
    observedAt: event.observedAt,
    stream: event.stream,
    source: event.source,
    context: {},
    payload: { dimension: 'source', reason: 'invalid_record', records: 1 },
  };
}
