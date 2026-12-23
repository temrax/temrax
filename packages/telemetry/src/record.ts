import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { TelemetryFile, TelemetryRecord } from '@temrax/core/observation';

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

const piecesOf = (record: TelemetryRecord | TelemetryFile) =>
  'bytes' in record ? [record.bytes] : record.pieces();

/** The SHA-256 of a record's bytes. */
export function digestOf(record: TelemetryRecord | TelemetryFile): string {
  const hash = createHash('sha256');
  for (const piece of piecesOf(record)) hash.update(piece);
  return hash.digest('hex');
}

/** A longer line is not held in memory. It counts as a line that is no JSON object. */
const LINE_BYTES = 8 * 1024 * 1024;

export interface TextLine {
  /** Without its line end. `null`: longer than a line may be. */
  readonly text: string | null;
  /** `false` for what follows the last line feed: a line that is still being written, or nothing. */
  readonly ended: boolean;
}

/** The lines of a record in strict UTF-8. Only one line of it is in memory at a time. */
export function* textLines(record: TelemetryRecord | TelemetryFile): Generator<TextLine> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decode = (bytes: Uint8Array, stream: boolean) => {
    try {
      return decoder.decode(bytes, { stream });
    } catch {
      throw new TelemetryRecordRefusal();
    }
  };
  let held: Uint8Array[] = [];
  let size = 0;
  let blank = true;
  const hold = (bytes: Uint8Array) => {
    held.push(bytes);
    size += bytes.length;
    // One more byte can be the carriage return of the line end.
    if (size <= LINE_BYTES + 1) return;
    for (const part of held) blank = decode(part, true).trim() === '' && blank;
    held = [];
  };
  const finish = (): string | null => {
    const long = size > LINE_BYTES + 1;
    const rest = decode(held.length === 1 ? held[0]! : Buffer.concat(held), false);
    const text = rest.endsWith('\r') ? rest.slice(0, -1) : rest;
    const fits = !long && size - (rest.length - text.length) <= LINE_BYTES;
    if (long) blank = rest.trim() === '' && blank;
    else blank = text.trim() === '';
    const line = blank ? '' : fits ? text : null;
    [held, size, blank] = [[], 0, true];
    return line;
  };
  for (const piece of piecesOf(record)) {
    let from = 0;
    for (let end = piece.indexOf(0x0a); end >= 0; end = piece.indexOf(0x0a, from)) {
      hold(piece.subarray(from, end));
      yield { text: finish(), ended: true };
      from = end + 1;
    }
    if (from < piece.length) hold(piece.subarray(from));
  }
  // The file can end inside a character of the line that is still being written.
  if (size > LINE_BYTES + 1) yield { text: blank ? '' : null, ended: false };
  else yield { text: new TextDecoder().decode(Buffer.concat(held)), ended: false };
}

export interface JsonLine {
  /** Zero-based line number in the record. */
  readonly index: number;
  /** The line read closed, or `null` when it is no JSON object or too long. */
  readonly json: JsonRecord | null;
}

/**
 * Gives every complete line of a JSON-lines record that is not blank to `take`, read closed. A last
 * line without its line feed is still being written: it is not read, and the answer is `true`.
 */
export function readJsonLines(
  record: TelemetryRecord | TelemetryFile,
  take: (line: JsonLine) => void,
): boolean {
  let index = 0;
  for (const { text, ended } of textLines(record)) {
    if (!ended) return text === null || text.trim() !== '';
    if (text !== '') take({ index, json: text === null ? null : jsonOf(text) });
    index++;
  }
  return false;
}

function jsonOf(text: string): JsonRecord | null {
  try {
    return parseJsonObject(text);
  } catch (error) {
    if (error instanceof TelemetryRecordRefusal) return null;
    throw error;
  }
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
