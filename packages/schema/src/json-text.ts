import { JsonDecimal, preserveDecimal } from './decimal.ts';
import { isRecord } from './schema.ts';

export type JsonTextRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';
export type JsonProblem =
  | { syntax: SyntaxError }
  | { duplicate: (string | number)[] }
  | { field: string; expected: 'object' | 'required' | 'positive integer'; value: unknown };
export type Refuse = (code: JsonTextRefusalCode, problem?: JsonProblem) => Error;

// Fixed recognizers cannot be removed by a layer, an effect level or a caller; the router applies
// them to every released blob and request too.
export const fixedSecretPatterns: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
  // Try a possible scheme once per run of scheme characters, even on a long compiler line.
  // The first letter starts the scheme. A leading digit or punctuation cannot hide it.
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s/@]+@/iu,
];

export function hasFixedSecret(strings: readonly string[]): boolean {
  return strings.some((value) => fixedSecretPatterns.some((pattern) => pattern.test(value)));
}

type EventName = 'pull_request' | 'merge_group' | 'workflow_dispatch';

/** Only the fields that bind the revision can leave the webhook decoder.
 * Unrelated prose is never part of a binding, even in future payload fields. */
function bindingFields(payload: unknown, event: EventName, refuse: Refuse) {
  function object(value: unknown) {
    if (!isRecord(value)) throw refuse('invalid_document');
    return value;
  }
  function field(value: unknown) {
    if (value !== undefined && typeof value !== 'string') throw refuse('invalid_document');
    return value;
  }
  const root = object(payload);
  const repository =
    root['repository'] === undefined
      ? undefined
      : { full_name: field(object(root['repository'])['full_name']) };
  if (event === 'workflow_dispatch') return { repository };
  const item = object(root[event]);
  if (event === 'merge_group')
    return {
      repository,
      merge_group: {
        base_ref: field(item['base_ref']),
        head_sha: field(item['head_sha']),
        base_sha: field(item['base_sha']),
      },
    };
  return {
    repository,
    pull_request: {
      base: { ref: field(object(item['base'])['ref']) },
      head: item['head'] === undefined ? undefined : { sha: field(object(item['head'])['sha']) },
    },
  };
}

/** Check every original key, including escaped duplicates, before trusting decoded members. */
function checkKeys(text: string, refuse: Refuse): void {
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu) ?? [];
  const scopes: { keys: Set<string> | null; member: string | number }[] = [];
  for (const [index, token] of tokens.entries()) {
    const scope = scopes.at(-1);
    if (token === '{') scopes.push({ keys: new Set(), member: '' });
    else if (token === '[') scopes.push({ keys: null, member: 0 });
    else if (token === '}' || token === ']') scopes.pop();
    else if (token === ',' && scope && typeof scope.member === 'number') scope.member++;
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const decoded: string = JSON.parse(token);
      if (!scope?.keys || ['__proto__', 'constructor', 'prototype'].includes(decoded))
        throw refuse('invalid_document');
      scope.member = decoded;
      if (scope.keys.has(decoded))
        throw refuse('invalid_document', { duplicate: scopes.map((item) => item.member) });
      scope.keys.add(decoded);
    }
  }
}

function checkStrings(root: unknown, refuse: Refuse) {
  const pending = [root];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (hasFixedSecret([value])) throw refuse('secret_value');
    } else if (Array.isArray(value)) {
      for (const child of value) pending.push(child);
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (hasFixedSecret([key])) throw refuse('secret_value');
        pending.push(child);
      }
    }
  }
}

/** Decodes JSON text with exact number tokens; refuses duplicate, reserved keys and secrets. */
export function decodeJsonText(text: string, maximumLength: number, refuse: Refuse): unknown {
  return decode(text, maximumLength, refuse);
}

export function decodeTeamEvent(
  text: string,
  maximumLength: number,
  refuse: Refuse,
  event: EventName,
): unknown {
  return decode(text, maximumLength, refuse, event);
}

function decode(text: string, maximumLength: number, refuse: Refuse, event?: EventName): unknown {
  if (typeof text !== 'string') throw refuse('invalid_json');
  if (text.length > maximumLength) throw refuse('invalid_document');
  let document: unknown;
  try {
    document = JSON.parse(text, preserveDecimal);
  } catch (error) {
    if (error instanceof SyntaxError) throw refuse('invalid_json', { syntax: error });
    if (error instanceof RangeError) throw refuse('invalid_document');
    throw error;
  }
  checkKeys(text, refuse);
  if (event) document = bindingFields(document, event, refuse);
  checkStrings(document, refuse);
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
  if (!isRecord(document))
    throw refuse('invalid_document', { field, expected: 'object', value: document });
  if (!Object.hasOwn(document, field))
    throw refuse('invalid_document', { field, expected: 'required', value: document });
  const version = document[field];
  if (!(version instanceof JsonDecimal) || !version.isInteger() || version.compareTo(1) < 0)
    throw refuse('invalid_document', { field, expected: 'positive integer', value: version });
  const known = supported.find((candidate) => version.compareTo(candidate) === 0);
  if (known === undefined) throw refuse('unsupported_version');
  return known;
}

export function describeJsonValue(value: unknown): string {
  if (typeof value === 'string') return 'string of length ' + value.length;
  if (Array.isArray(value)) return 'array of length ' + value.length;
  if (value === null) return 'null';
  if (value instanceof JsonDecimal) return 'number';
  return typeof value;
}

// V8 gives an offset for most syntax errors, but sometimes only quotes the unexpected token.
// Skip complete tokens to locate that token without copying the parser's excerpt into a refusal.
export function syntaxOffset(text: string, error: SyntaxError): number | undefined {
  const offset = / at position (\d+)(?: \(line \d+ column \d+\))?$/u.exec(error.message);
  if (offset) return Number(offset[1]);
  if (error.message === 'Unexpected end of JSON input') return text.length;
  let previous = '';
  for (const { 0: token, index } of text.matchAll(
    /"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[^ \t\r\n]/gu,
  )) {
    if (/^[^\d{}\[\],:]$/u.test(token)) {
      for (const literal of ['true', 'false', 'null']) {
        if (!literal.startsWith(token)) continue;
        let n = 1;
        while (n < literal.length && text[index + n] === literal[n]) n++;
        return index + n;
      }
      return index;
    }
    if ((previous === ':' || previous === ',') && [':', ',', ']', '}'].includes(token))
      return index;
    if (previous === '[' && [':', ',', '}'].includes(token)) return index;
    if (!previous && [',', ':', ']', '}'].includes(token)) return index;
    previous = token;
  }
  return;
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
