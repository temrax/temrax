import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import type { VerificationOutcomePayload } from '@temrax/schema/observer-event';
import { eventLine, gapLine, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  readJsonObject,
  schemaVersionOf,
  sha256,
  TelemetryRecordRefusal,
} from './record.ts';

const adapter = 'verify-result';
const adapterVersion = 1;
// The recorded verify-result format carries no version of its own; it is known by its exact key
// set. A record with a `schemaVersion` is a later format this adapter version does not read.
const recordedFormat = 'recorded-1';
const maximumRecordBytes = 1024 * 1024;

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

// Every key of the recorded format with the shape it must have; a key of another shape refuses the
// whole record. The five containers `selection`, `steps`, `window`, `selected_tests` and
// `process` hold the producing verifier's own plan, step list and working state: they are opaque
// to this adapter, checked for their JSON type only, never read and never carried, so no output
// depends on their content.
const recordedFields: Readonly<Record<string, FieldCheck>> = {
  main: (value) => typeof value === 'boolean',
  run: isText,
  scope: isText,
  verdict: (value) => typeof value === 'string' && Object.hasOwn(verdicts, value),
  gate: isNullOr((value) => typeof value === 'boolean'),
  seconds: isNullOr(isCount),
  base_count: isNullOr(isCount),
  selection: isNullOr(isPlainObject),
  steps: Array.isArray,
  window: isNullOr(isPlainObject),
  selected_tests: isNullOr(Array.isArray),
  candidate: isNullOr(isCommit),
  tree: isNullOr(isCommit),
  base_sha: isNullOr(isCommit),
  branch: isNullOr(isText),
  delivery: isNullOr(isText),
  process: isNullOr(isPlainObject),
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

function decodeVerification(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion !== recordedFormat) throw new TelemetryRecordRefusal();
  const verification = readRecorded(record);
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: sha256(record.bytes),
    telemetry,
    client: 'verify',
  };
  // An exit record written without Git context names no candidate and cannot be attributed.
  if (verification.candidate === null)
    return [
      gapLine(frame, 'candidate', {
        dimension: 'attribution',
        reason: 'missing_source',
        records: 1,
      }),
    ];
  return [
    eventLine(frame, 'verification_outcome', 'outcome', {
      run: sha256(`verify-run\n${verification.run}`),
      status: verdicts[verification.verdict],
      // The exit record of a verify that ended before its plan ran has no base count.
      complete: verification.base_count !== null,
      gateValid: verification.gate,
      candidate: verification.candidate,
    }),
  ];
}

/**
 * A recorded verify result (the record verify wrote before Temrax's own verify exists; live
 * verify is a named gap of this phase) as one `verification_outcome`. Only the verdict, the gate
 * state, whether verify ran its plan (a base count present) and the candidate commit are read; the
 * run id leaves only as a SHA-256 pseudonym. Nothing else leaves the record.
 */
export const verifyResultSource: TelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  formatVersions: Object.freeze([recordedFormat]),
  observeVersion,
  decode: decodeVerification,
});
