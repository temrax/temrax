import { createHash } from 'node:crypto';
import type { TelemetryRecord } from '@temrax/core/observation';

/**
 * An adapter's refusal of a record it cannot read: not UTF-8, not JSON, too large, a duplicate or
 * reserved key, or a document its format contract refuses. The reader turns it into a gap.
 */
export class TelemetryRecordRefusal extends Error {
  readonly code = 'invalid_record';

  constructor() {
    super('invalid_record');
    this.name = 'TelemetryRecordRefusal';
  }
}

export const sha256 = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);

// JSON.parse keeps the last of two equal keys; a record that relies on that is not read. Syntax
// has already been checked by JSON.parse, so the tokens are well formed.
function hasDuplicateOrReservedKey(text: string): boolean {
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu) ?? [];
  const scopes: (Set<string> | null)[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const key: string = JSON.parse(token);
      const keys = scopes.at(-1);
      if (!keys || keys.has(key) || reservedKeys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** Strict UTF-8 text of a record no larger than `maximumBytes`; a byte order mark is refused. */
export function recordText(record: TelemetryRecord, maximumBytes: number): string {
  const { bytes } = record;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > maximumBytes)
    throw new TelemetryRecordRefusal();
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new TelemetryRecordRefusal();
  }
}

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One JSON object per record, read closed: no duplicate or reserved key at any depth. */
export function readJsonObject(
  record: TelemetryRecord,
  maximumBytes: number,
): {
  readonly text: string;
  readonly document: Record<string, unknown>;
} {
  const text = recordText(record, maximumBytes);
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new TelemetryRecordRefusal();
  }
  if (!isPlainObject(document) || hasDuplicateOrReservedKey(text))
    throw new TelemetryRecordRefusal();
  return { text, document };
}

/**
 * The integer `schemaVersion` of a JSON record as an exact version string, `null` when the record
 * has none (another format), and a refusal for a version that is no positive integer.
 */
export function schemaVersionOf(document: Record<string, unknown>): string | null {
  if (!Object.hasOwn(document, 'schemaVersion')) return null;
  const version = document.schemaVersion;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)
    throw new TelemetryRecordRefusal();
  return String(version);
}
