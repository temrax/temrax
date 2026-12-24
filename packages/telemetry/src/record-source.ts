import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { gapLine, type RecordFrame } from './event-line.ts';
import { readJsonObject, schemaVersionOf, sha256, TelemetryRecordRefusal } from './record.ts';

export const recordLimit = 8 * 1024 * 1024;
export const numberedVersion = (record: TelemetryRecord) =>
  schemaVersionOf(readJsonObject(record, recordLimit));

/** Explicit versions never fall through to the named reading of an unnumbered record. */
export function recordSource(
  adapter: string,
  format: string,
  decode: (record: TelemetryRecord, frame: RecordFrame) => string[],
  version: (record: TelemetryRecord) => string | null = numberedVersion,
): VersionedTelemetrySource {
  return Object.freeze<VersionedTelemetrySource>({
    adapter,
    adapterVersion: 1,
    reading: 'versioned',
    formatVersions: Object.freeze([format]),
    observeVersion: version,
    decode(record, formatVersion, telemetry) {
      if (formatVersion !== format) throw new TelemetryRecordRefusal();
      return decode(record, {
        schemaVersion: 2,
        adapter,
        adapterVersion: 1,
        formatVersion,
        recordDigest: sha256(record.bytes),
        telemetry,
      });
    },
  });
}

/** Also usable when there are no bytes to put through the generic reader. */
export function recordGap(
  adapter: string,
  telemetry: TelemetryContext,
  identity: string,
  reason: 'missing_source' | 'invalid_record' | 'unknown_format_version',
  dimension: 'source' | 'attribution' = 'source',
) {
  return gapLine(
    {
      schemaVersion: 2,
      adapter,
      adapterVersion: 1,
      formatVersion: null,
      recordDigest: sha256(identity),
      telemetry,
    },
    dimension + '-' + reason,
    { dimension, reason, records: 1 },
  );
}

export function exactObject(
  value: unknown,
  fields: string,
): asserts value is Record<string, unknown> {
  const keys = fields.split(' ');
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new TelemetryRecordRefusal();
}

export function checkRecord(condition: boolean): asserts condition {
  if (!condition) throw new TelemetryRecordRefusal();
}

export const repositoryName =
  /^(?=.{1,200}$)[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u;
export const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
