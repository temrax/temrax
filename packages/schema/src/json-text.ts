import { JsonDecimal, preserveDecimal } from './decimal.ts';
import { isRecord } from './schema.ts';

export type JsonTextRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';
export type Refuse = (code: JsonTextRefusalCode) => Error;

// Fixed recognizers cannot be removed by a layer, an effect level or a caller; the router applies
// them to every released blob and request too.
export const fixedSecretPatterns: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/iu,
];

export function hasFixedSecret(strings: readonly string[]): boolean {
  return strings.some((value) => fixedSecretPatterns.some((pattern) => pattern.test(value)));
}

// Syntax has already been checked by JSON.parse. Tokens retain all occurrences, including values
// that JSON.parse would otherwise discard after a duplicate key.
function checkKeysAndSecrets(text: string, refuse: Refuse): void {
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu) ?? [];
  const scopes: (Set<string> | null)[] = [];
  const strings: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"')) {
      const decoded: string = JSON.parse(token);
      strings.push(decoded);
      if (tokens[index + 1] !== ':') continue;
      const keys = scopes.at(-1);
      if (!keys || keys.has(decoded) || ['__proto__', 'constructor', 'prototype'].includes(decoded))
        throw refuse('invalid_document');
      keys.add(decoded);
    }
  }
  if (hasFixedSecret(strings)) throw refuse('secret_value');
}

/** Decodes JSON text with exact number tokens; refuses duplicate, reserved keys and secrets. */
export function decodeJsonText(text: string, maximumLength: number, refuse: Refuse): unknown {
  if (typeof text !== 'string') throw refuse('invalid_json');
  if (text.length > maximumLength) throw refuse('invalid_document');
  let document: unknown;
  try {
    document = JSON.parse(text, preserveDecimal);
  } catch (error) {
    if (error instanceof SyntaxError) throw refuse('invalid_json');
    if (error instanceof RangeError) throw refuse('invalid_document');
    throw error;
  }
  checkKeysAndSecrets(text, refuse);
  return document;
}

/**
 * Reads the exact integer `schemaVersion` token. Below 1 or not an integer is invalid; a positive
 * integer outside `supported` is unsupported. It is never rounded to, or read as, a known version.
 */
export function readSchemaVersion<V extends number>(
  document: unknown,
  supported: readonly V[],
  refuse: Refuse,
): V {
  return readVersionToken(document, 'schemaVersion', supported, refuse);
}

/** Reads the exact integer version token of `field` by the rules of `readSchemaVersion`. */
export function readVersionToken<V extends number>(
  document: unknown,
  field: string,
  supported: readonly V[],
  refuse: Refuse,
): V {
  if (!isRecord(document) || !Object.hasOwn(document, field)) throw refuse('invalid_document');
  const version = document[field];
  if (!(version instanceof JsonDecimal) || !version.isInteger() || version.compareTo(1) < 0)
    throw refuse('invalid_document');
  const known = supported.find((candidate) => version.compareTo(candidate) === 0);
  if (known === undefined) throw refuse('unsupported_version');
  return known;
}

const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?Z$/u;

/** A UTC timestamp whose date and time of day exist in the calendar (no leap second). */
export function isUtcTimestamp(value: string): boolean {
  const match = timestampPattern.exec(value);
  if (!match) return false;
  const seconds = match[1] + 'T' + match[2] + 'Z';
  const parsed = Date.parse(seconds);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) + 'Z' === seconds;
}

/** A calendar date in `YYYY-MM-DD` form that exists. */
export function isCalendarDate(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}
