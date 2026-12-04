// The one byte form of every record verification writes or names by digest: JSON with object keys
// sorted by UTF-16 code units and no white space. A digest names exactly these bytes.
import { createHash } from 'node:crypto';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type VerifyRecordKind,
  type VerifyRecords,
} from '@temrax/schema/verify';
import { VerifyRefusal } from './refusal.ts';

function canonicalValue(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('Records hold safe integers only');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalValue).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const record = value as Record<string, unknown>;
    return (
      '{' +
      keys.map((key) => JSON.stringify(key) + ':' + canonicalValue(record[key])).join(',') +
      '}'
    );
  }
  throw new TypeError('Records hold JSON values only');
}

/** The canonical text of any JSON value made of null, booleans, strings, safe integers, arrays and objects. */
export function canonicalJson(value: unknown): string {
  return canonicalValue(value);
}

/** The canonical text of a record. */
export function canonicalText(record: VerifyRecords[VerifyRecordKind]): string {
  return canonicalValue(record);
}

export function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** SHA-256 of the canonical text of a record. */
export function recordDigest(record: VerifyRecords[VerifyRecordKind]): string {
  return sha256(canonicalText(record));
}

/**
 * Reads a record of the named kind from text that must already be canonical: the schema reader
 * first, then the byte form. Any refusal of the reader is `invalid_plan`; a record that reads but
 * is not canonical is `forged_record`, since its digest would name other bytes.
 */
export function readCanonicalRecord<K extends VerifyRecordKind>(
  text: string,
  kind: K,
): VerifyRecords[K] {
  let record: VerifyRecords[K];
  try {
    record = parseVerifyRecord(text, kind);
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) throw new VerifyRefusal('invalid_plan');
    throw error;
  }
  if (canonicalText(record) !== text) throw new VerifyRefusal('forged_record');
  return record;
}

/** Builds a record through the schema reader, so nothing leaves that the reader would refuse. */
export function checkedRecord<K extends VerifyRecordKind>(
  record: VerifyRecords[K],
  kind: K,
): VerifyRecords[K] {
  return readCanonicalRecord(canonicalText(record), kind);
}
