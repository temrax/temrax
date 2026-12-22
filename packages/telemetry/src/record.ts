import { Buffer } from 'node:buffer';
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

/** A SHA-256 pseudonym of a client's own identifier, in a namespace per kind of identifier. */
export const pseudonym = (namespace: string, ...parts: readonly string[]): string =>
  sha256([namespace, ...parts].join('\n'));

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

const largestCount = BigInt(Number.MAX_SAFE_INTEGER);
// Beyond this exponent no token can name a count; refusing it keeps the arithmetic small.
const largestShift = 32;

/**
 * The exact value of a JSON number token when it is an integer, else `null`. JSON.parse rounds
 * (`0.99999999999999999` becomes 1, `-1e-400` becomes 0), so counts and versions are judged by
 * their source token, as the schema readers judge them by exact decimal value.
 */
export function exactInteger(token: string | undefined): bigint | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(token ?? '');
  if (!match) return null;
  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = (whole! + fraction).replace(/^0+/u, '');
  const shift = Number(exponent) - fraction.length; // value = digits × 10^shift
  if (digits === '') return 0n;
  if (shift > largestShift) return null;
  let value: bigint;
  if (shift >= 0) value = BigInt(digits) * 10n ** BigInt(shift);
  else if (!/^0+$/u.test(digits.slice(shift))) return null;
  else value = BigInt(digits.slice(0, shift));
  return sign === '-' ? -value : value;
}

export const isCountToken = (token: string | undefined): boolean => {
  const value = exactInteger(token);
  return value !== null && value >= 0n && value <= largestCount;
};

export interface JsonRecord {
  readonly text: string;
  readonly document: Record<string, unknown>;
  /** The source token of a number member, for exact checks; `undefined` for other members. */
  numberToken(holder: object, key: string): string | undefined;
}

type SourceReviver = (
  this: object,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

/** One JSON object per record, read closed: no duplicate or reserved key at any depth. */
export function readJsonObject(record: TelemetryRecord, maximumBytes: number): JsonRecord {
  return parseJsonObject(recordText(record, maximumBytes));
}

/** One JSON object from text, read closed like `readJsonObject`; a refusal otherwise. */
export function parseJsonObject(text: string): JsonRecord {
  const tokens = new WeakMap<object, Map<string, string>>();
  const keepToken: SourceReviver = function (key, value, context) {
    if (typeof value === 'number' && context?.source !== undefined) {
      const members = tokens.get(this) ?? new Map<string, string>();
      tokens.set(this, members.set(key, context.source));
    }
    return value;
  };
  let document: unknown;
  try {
    document = JSON.parse(text, keepToken as Parameters<typeof JSON.parse>[1]);
  } catch {
    throw new TelemetryRecordRefusal();
  }
  if (!isPlainObject(document) || hasDuplicateOrReservedKey(text))
    throw new TelemetryRecordRefusal();
  return {
    text,
    document,
    numberToken: (holder, key) => tokens.get(holder)?.get(key),
  };
}

/**
 * The `schemaVersion` of a JSON record as an exact version string: `null` when the record has none
 * (another format), a refusal when its exact value is no positive integer.
 */
export function schemaVersionOf(json: JsonRecord): string | null {
  if (!Object.hasOwn(json.document, 'schemaVersion')) return null;
  const version = exactInteger(json.numberToken(json.document, 'schemaVersion'));
  if (version === null || version < 1n || version > largestCount)
    throw new TelemetryRecordRefusal();
  return String(version);
}

export interface JsonLine {
  /** Zero-based line number in the record. */
  readonly index: number;
  /** The line read closed, or `null` when it is no JSON object. */
  readonly json: JsonRecord | null;
}

/**
 * The lines of a JSON-lines record: strict UTF-8 within `maximumBytes`, each complete line at most
 * `maximumLineBytes` and read closed. A last line without its line feed is still being written and
 * is reported in `incompleteTail`, not read.
 */
export function readJsonLines(
  record: TelemetryRecord,
  bounds: { readonly maximumBytes: number; readonly maximumLineBytes: number },
): { readonly lines: readonly JsonLine[]; readonly incompleteTail: boolean } {
  const text = recordText(record, bounds.maximumBytes);
  const parts = text.split('\n');
  const tail = parts.pop() ?? '';
  const lines = parts.flatMap((raw, index): JsonLine[] => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') return [];
    if (Buffer.byteLength(line) > bounds.maximumLineBytes) return [{ index, json: null }];
    try {
      return [{ index, json: parseJsonObject(line) }];
    } catch (error) {
      if (error instanceof TelemetryRecordRefusal) return [{ index, json: null }];
      throw error;
    }
  });
  return { lines, incompleteTail: tail.trim() !== '' };
}

/** A string member of an object, or `null` when it is absent or no string. */
export const textOf = (holder: unknown, key: string): string | null =>
  isPlainObject(holder) && typeof holder[key] === 'string' ? holder[key] : null;

const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;

/** A UTC timestamp in the observer-event form that names a real calendar second. */
export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !utcTimestamp.test(value)) return false;
  const second = value.slice(0, 19);
  const date = new Date(`${second}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === second;
}
