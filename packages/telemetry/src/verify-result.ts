import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import type { VerificationOutcomePayload } from '@temrax/schema/observer-event';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  readJsonObject,
  schemaVersionOf,
  sha256,
  TelemetryRecordRefusal,
} from './record.ts';

const adapter = 'verify-result';
// The journal version depends on the source format accepted by its frozen reader.
const adapterVersion = 3;
// The recorded verify-result format carries no version of its own; it is known by its exact key
// set. Versioned results go through the corresponding closed schema reader.
const recordedFormat = 'recorded-1';
const resultFormats = ['1', '2'];
const maximumRecordBytes = 1024 * 1024;

const verificationRun = (run: string) => pseudonym('verify-run', run);

const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const isText = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  !/[\u0000-\u001f]/u.test(value);
type FieldCheck = (value: unknown, token: string | undefined) => boolean;
// A count is judged by its source token: JSON.parse would round 0.99999999999999999 to 1.
const isCount: FieldCheck = (value, token) => typeof value === 'number' && isCountToken(token);
const isNullOr =
  (check: FieldCheck): FieldCheck =>
  (value, token) =>
    value === null || check(value, token);
const isCommit = (value: unknown) => typeof value === 'string' && commit.test(value);

const verdicts = {
  GREEN: 'passed',
  RED: 'failed',
  UNKNOWN: 'blocked',
} as const satisfies Record<string, VerificationOutcomePayload['status']>;

// Every key of the recorded format, each a scalar with the exact shape it must have; a key of
// another shape refuses the whole record. The format is the verifier-neutral core of the record a
// verify wrote: its own plan, step list, test selection, window and working state belong to that
// verifier and are not part of it, so a record that carries them is another format.
const recordedFields: Readonly<Record<string, FieldCheck>> = {
  main: (value) => typeof value === 'boolean',
  run: isText,
  verdict: (value) => typeof value === 'string' && Object.hasOwn(verdicts, value),
  gate: isNullOr((value) => typeof value === 'boolean'),
  seconds: isNullOr(isCount),
  base_count: isNullOr(isCount),
  candidate: isNullOr(isCommit),
  tree: isNullOr(isCommit),
  base_sha: isNullOr(isCommit),
};
const recordedKeys = Object.keys(recordedFields).sort();

const hasRecordedKeys = (document: Record<string, unknown>) => {
  const keys = Object.keys(document).sort();
  return (
    keys.length === recordedKeys.length && keys.every((key, index) => key === recordedKeys[index])
  );
};

function observeVersion(record: TelemetryRecord): string | null {
  const json = readJsonObject(record, maximumRecordBytes);
  const version = schemaVersionOf(json);
  if (version !== null) return version;
  return hasRecordedKeys(json.document) ? recordedFormat : null;
}

interface RecordedVerification {
  readonly run: string;
  readonly verdict: keyof typeof verdicts;
  readonly gate: boolean | null;
  readonly base_count: number | null;
  readonly candidate: string | null;
  readonly base_sha: string | null;
  readonly tree: string | null;
}

function readRecorded(record: TelemetryRecord): RecordedVerification {
  const { document, numberToken } = readJsonObject(record, maximumRecordBytes);
  if (
    !hasRecordedKeys(document) ||
    !Object.entries(recordedFields).every(([key, check]) =>
      check(document[key], numberToken(document, key)),
    )
  )
    throw new TelemetryRecordRefusal();
  return document as unknown as RecordedVerification;
}

/** A verify result of format versions 1 and 2, read by the format's own exact reader; anything else refuses. */
function readResult(record: TelemetryRecord) {
  try {
    return parseVerifyResult(new TextDecoder('utf-8', { fatal: true }).decode(record.bytes));
  } catch (error) {
    if (error instanceof VerifyResultRefusal || error instanceof TypeError)
      throw new TelemetryRecordRefusal();
    throw error;
  }
}

function decodeVerification(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion !== recordedFormat && !resultFormats.includes(formatVersion))
    throw new TelemetryRecordRefusal();
  const frame: RecordFrame = {
    schemaVersion: 2,
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: sha256(record.bytes),
    telemetry,
    client: 'verify',
  };
  const missingDelivery = () => [
    gapLine(frame, 'delivery', { dimension: 'attribution', reason: 'missing_source', records: 1 }),
  ];

  if (formatVersion !== recordedFormat) {
    const result = readResult(record);
    if (telemetry.context.delivery === undefined) return missingDelivery();
    // Journal v2 binds this event to source format 1 or recorded-1. Journal v1
    // carries all the common facts of a checkout refusal with its true source version.
    if (result.schemaVersion === 2) {
      const { schemaVersion: _version, ...common } = frame;
      return [
        eventLine(
          common,
          'verification_outcome',
          'outcome',
          {
            run: verificationRun(result.run),
            status: result.verdict,
            complete: result.plan.bound,
            gateValid: result.gateValid,
            candidate: result.candidate,
          },
          result.timing.endedAt,
        ),
      ];
    }
    return [
      eventLine(
        frame,
        'verification_outcome',
        'outcome',
        {
          // The result's run is already a pseudonym; it is pseudonymized once more like a recorded run.
          run: verificationRun(result.run),
          status: result.verdict,
          // Whether the run was bound to its approved plan: a run that stopped before is not complete.
          complete: result.plan.bound,
          gateValid: result.gateValid,
          candidate: result.candidate,
          // Keep the version 1 gate value when the reported mode contradicts it.
          mode: result.mode === 'observing' && result.gateValid !== null ? null : result.mode,
          base: result.base,
          tree: result.tree,
        },
        // When the run ended: the predicate places a verification before or after a merge by it.
        result.timing.endedAt,
      ),
    ];
  }
  const verification = readRecorded(record);
  // An exit record written without Git context names no candidate and cannot be attributed.
  if (verification.candidate === null)
    return [
      gapLine(frame, 'candidate', {
        dimension: 'attribution',
        reason: 'missing_source',
        records: 1,
      }),
    ];
  if (telemetry.context.delivery === undefined) return missingDelivery();
  const width = verification.candidate.length;
  return [
    eventLine(frame, 'verification_outcome', 'outcome', {
      run: verificationRun(verification.run),
      status: verdicts[verification.verdict],
      // The exit record of a verify that ended before its plan ran has no base count.
      complete: verification.base_count !== null,
      gateValid: verification.gate,
      candidate: verification.candidate,
      mode: null,
      base: verification.base_sha?.length === width ? verification.base_sha : null,
      tree: verification.tree?.length === width ? verification.tree : null,
    }),
  ];
}

/**
 * A verify result as one `verification_outcome`: Temrax's own verify result format versions 1 and 2
 * (read exactly by its reader: the verdict, the gate state, whether the run was bound, the
 * candidate; the run only as a pseudonym), or the recorded format `recorded-1` (the
 * verifier-neutral core of the record an earlier verify wrote: nine scalar keys, all checked; the
 * verdict, the gate state, whether verify ran its plan and the candidate commit are read, the run id
 * leaves only as a SHA-256 pseudonym). Nothing else leaves a record.
 */
export const verifyResultSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze([recordedFormat, ...resultFormats]),
  observeVersion,
  decode: decodeVerification,
});

// The outcome adapter has a closed set of event kinds. Time belongs to the same run,
// even when two files serialize the result differently or a step reuses earlier work.
export const verifyTimingSource = Object.freeze<VersionedTelemetrySource>({
  adapter: 'verify-timing',
  adapterVersion: 1,
  reading: 'versioned',
  formatVersions: verifyResultSource.formatVersions,
  observeVersion,
  decode(record, formatVersion, telemetry) {
    if (formatVersion !== recordedFormat && !resultFormats.includes(formatVersion))
      throw new TelemetryRecordRefusal();
    const result = formatVersion !== recordedFormat ? readResult(record) : readRecorded(record);
    const span = verificationRun(result.run);
    const frame: RecordFrame = {
      schemaVersion: 2,
      adapter: this.adapter,
      adapterVersion: this.adapterVersion,
      formatVersion,
      recordDigest: span,
      telemetry,
      client: 'verify',
    };
    if (result.candidate === null || telemetry.context.delivery === undefined)
      return [
        gapLine(frame, 'binding', {
          dimension: 'attribution',
          reason: 'missing_source',
          records: 1,
        }),
      ];
    if (!('timing' in result))
      return [gapLine(frame, 'timing', { dimension: 'time', reason: 'missing_time', records: 1 })];
    const { startedAt, endedAt } = result.timing;
    return (['start', 'end'] as const).map((edge) =>
      eventLine(
        frame,
        'time_span',
        edge,
        { span, edge, phase: 'verification', activity: 'work', waitReason: null },
        edge === 'start' ? startedAt : endedAt,
      ),
    );
  },
});
