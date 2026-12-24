// Privacy filter (REQ-OBS-006, REQ-OBS-009, claim 20). It runs before any record is written: in
// the emitter before the inbox, and again in the collector before the journal. The event schema
// already has no field for a prompt, answer, path or transcript; the filter treats the three
// places where private data can still arrive: the session identifier, the free-text note and
// what the note mentions.
import {
  ObserverEventRefusal,
  readObserverEvent,
  type ObserverEvent,
  type ObserverEventRefusalCode,
} from '@temrax/schema/observer-event';
import type { ObservationSettings } from '@temrax/core/observation';
import { pseudonym } from './digest.ts';

export type FilterSettings = Pick<ObservationSettings, 'freeText' | 'paths'>;

/** What happened to the optional free-text note. */
export type NoteTreatment =
  'absent' | 'kept' | 'rewritten' | 'dropped_free_text' | 'dropped_secret' | 'dropped_shape';

export interface FilterChanges {
  readonly session: 'absent' | 'kept' | 'pseudonymized';
  readonly note: NoteTreatment;
  /** Paths in the note that were shortened or pseudonymized. */
  readonly paths: number;
  /** Identifiers of the UUID form in the note that were pseudonymized. */
  readonly identifiers: number;
}

export type FilterRefusalReason = ObserverEventRefusalCode | 'not_an_object';

export type FilterOutcome =
  | {
      readonly status: 'kept';
      /** The exact line that `readObserverEvent` accepted; this is what gets written. */
      readonly line: string;
      readonly event: ObserverEvent;
      readonly changes: FilterChanges;
    }
  | { readonly status: 'refused'; readonly reason: FilterRefusalReason };

// A note longer than this is not shortened; it is dropped.
const noteInputLimit = 4096;
const noteOutputLimit = 256;
// Control characters and line or paragraph separators: a note is one line of plain text.
const lineBreakOrControl = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0)!;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
  });

// Secret shapes: the reader's fixed recognizers and more. None is anchored at a word boundary,
// because an underscore or a hyphen in front of a token (`run_<token>`) is no boundary; a shape
// only must not continue a letter or digit. In a note a hit drops the whole note (a partial
// redaction could leave the rest behind); anywhere else in the record it refuses the record.
const notAfterAlphanumeric = '(?<![A-Za-z0-9])';
const secretShapes: readonly RegExp[] = [
  // Assignments to secret-named keys, as in configuration files and command lines.
  new RegExp(
    `${notAfterAlphanumeric}(?:pass(?:word|wd|phrase)?|secret|token|api[_\\s-]?key|access[_\\s-]?key|private[_\\s-]?key|client[_\\s-]?secret|credential|auth(?:orization)?|cookie|session[_\\s-]?key)s?\\s*["']?\\s*[:=]`,
    'iu',
  ),
  // JSON Web Tokens.
  new RegExp(`${notAfterAlphanumeric}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.`, 'u'),
  // Key blocks of any kind.
  /-----BEGIN [A-Z0-9 ]+-----/u,
  // Vendor token prefixes, the reader's fixed ones included.
  new RegExp(
    `${notAfterAlphanumeric}(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{16,}|[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,})`,
    'u',
  ),
  // Bearer tokens.
  /Bearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
  // Locations that carry credentials or a query.
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*(?:@|\?\S*=)/u,
  // Mail addresses.
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/u,
];
// Checked after paths and identifiers are replaced: a long token that mixes letters and digits is a
// key, a hash or an opaque token.
const longToken =
  /(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_=-]*[0-9])(?=[A-Za-z0-9+/_=-]*[A-Za-z])[A-Za-z0-9+/_=-]{32,}/u;
// Anything left that looks like part of a path after the replacement: a drive start, any
// backslash, or a rooted or home path with a second segment. The ellipsis of a shortened path
// counts as part of a word, so a shortened path is never taken for a path again.
// This check has no exemption by context: whatever the recognition below missed, a word with two
// or more slashes, any backslash or a drive start drops the note. Recognition only decides whether
// a path is replaced and the note kept.
function pathLeft(text: string): boolean {
  if (text.includes('\\') || /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/u.test(text)) return true;
  return text.split(/\s+/u).some((word) => word.split('/').length > 2);
}
// Every substring of the UUID form, whatever surrounds it (an underscore or a letter included).
const uuid = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/gu;

// Where a path may begin: a location with a scheme, a drive, a network share, a home folder or a
// root. The character before it decides whether it is a start or a separator inside a word: a
// rooted or home path starts after anything but a letter or digit of any script. After the
// ellipsis it starts only when more than one segment follows, so a shortened path (`…/name`) is
// never shortened again.
const pathStart = /[A-Za-z][A-Za-z0-9+.-]*:\/\/|[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?=\S)/gu;
const trailing = new Set([...'.,;:!?)]}>"\'`']);

function startsPath(text: string, index: number, match: string): boolean {
  const before = index === 0 ? '' : text[index - 1]!;
  if (match.startsWith('/') || match.startsWith('~')) {
    if (before === '') return true;
    if (/[\p{L}\p{N}]/u.test(before)) return false;
    if (before === '…') return /[\\/]/u.test(text.slice(index + 1, wordEnd(text, index + 1)));
    return true;
  }
  if (match.startsWith('\\')) return before === '' || !/[A-Za-z0-9]/u.test(before);
  return before === '' || !/[A-Za-z0-9+.-]/u.test(before);
}

function findPathStart(text: string, from: number): number {
  pathStart.lastIndex = from;
  for (let match = pathStart.exec(text); match; match = pathStart.exec(text)) {
    if (startsPath(text, match.index, match[0])) return match.index;
    pathStart.lastIndex = match.index + 1;
  }
  return -1;
}

const whitespace = /\s/u;
function wordEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && !whitespace.test(text[end]!)) end++;
  return end;
}

// A path may hold spaces of any kind, and words without a separator may stand between its
// segments (`Acme Corp Inc/plan`). So a path reaches up to the last word that holds a separator
// before the next word that begins a path of its own, or before the end of the note. Taking too
// much only replaces more text; taking too little would leave segments of the path behind.
function pathEnd(text: string, start: number): number {
  let end = wordEnd(text, start);
  for (let scan = end; ;) {
    let next = scan;
    while (next < text.length && whitespace.test(text[next]!)) next++;
    if (next >= text.length) break;
    const after = wordEnd(text, next);
    const word = text.slice(next, after);
    if (findPathStart(word, 0) === 0) break;
    if (/[\\/]/u.test(word)) end = after;
    scan = after;
  }
  while (end > start + 1 && trailing.has(text[end - 1]!)) end--;
  return end;
}

function replacePath(path: string, treatment: FilterSettings['paths']): string {
  if (treatment === 'pseudonymize') return `path-${pseudonym('path', path).slice(0, 12)}`;
  const segments = path.split(/[\\/]+/u).filter((segment) => segment !== '');
  const last = segments.at(-1) ?? '';
  return /^[A-Za-z][A-Za-z0-9+.-]*:$/u.test(last) || last === '~' ? '…' : `…/${last}`;
}

function replacePaths(
  note: string,
  treatment: FilterSettings['paths'],
): { text: string; count: number } {
  let text = '';
  let count = 0;
  let index = 0;
  for (let start = findPathStart(note, 0); start >= 0; start = findPathStart(note, index)) {
    const end = pathEnd(note, start);
    text += note.slice(index, start) + replacePath(note.slice(start, end), treatment);
    count++;
    index = end;
  }
  return { text: text + note.slice(index), count };
}

interface NoteResult {
  readonly note?: string;
  readonly treatment: Exclude<NoteTreatment, 'absent' | 'dropped_free_text'>;
  readonly paths: number;
  readonly identifiers: number;
}

/** Filters one admitted note; a note that cannot be made safe is dropped, never cut. */
export function filterNote(note: string, treatment: FilterSettings['paths']): NoteResult {
  const dropped = (reason: 'dropped_secret' | 'dropped_shape'): NoteResult => ({
    treatment: reason,
    paths: 0,
    identifiers: 0,
  });
  if (note.length === 0 || note.length > noteInputLimit || lineBreakOrControl(note))
    return dropped('dropped_shape');
  if (secretShapes.some((shape) => shape.test(note))) return dropped('dropped_secret');
  const replaced = replacePaths(note, treatment);
  let identifiers = 0;
  const text = replaced.text.replace(uuid, (value) => {
    identifiers++;
    return `id-${pseudonym('identifier', value.toLowerCase()).slice(0, 12)}`;
  });
  if (longToken.test(text)) return dropped('dropped_secret');
  if (pathLeft(text) || text.length > noteOutputLimit || text.trim() === '')
    return dropped('dropped_shape');
  return {
    note: text,
    treatment: replaced.count + identifiers === 0 ? 'kept' : 'rewritten',
    paths: replaced.count,
    identifiers,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function copy(candidate: unknown): Record<string, unknown> | FilterRefusalReason {
  let text: string | undefined;
  try {
    text = JSON.stringify(candidate);
  } catch {
    return 'invalid_document';
  }
  if (text === undefined) return 'not_an_object';
  const value: unknown = JSON.parse(text);
  return isObject(value) ? value : 'not_an_object';
}

type Parsed =
  | { readonly line: string; readonly event: ObserverEvent }
  | { readonly refusal: ObserverEventRefusalCode };

function parse(record: Record<string, unknown>, freeText: boolean): Parsed {
  const line = JSON.stringify(record);
  try {
    return { line, event: readObserverEvent(line, { freeText }) };
  } catch (error) {
    if (error instanceof ObserverEventRefusal) return { refusal: error.code };
    throw error;
  }
}

function collectStrings(value: unknown, into: string[], skipKey?: string): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
  else if (isObject(value))
    for (const [key, item] of Object.entries(value))
      if (key !== skipKey) collectStrings(item, into);
}

// Identifier fields may carry a value of the UUID form, the form client session and thread
// identifiers take; it is replaced by a pseudonym that is still a valid identifier.
function pseudonymizeIdentifiers(
  value: unknown,
  skipKey?: string,
): { value: unknown; count: number } {
  if (typeof value === 'string') {
    let count = 0;
    const replaced = value.replace(uuid, (found) => {
      count++;
      return `id-${pseudonym('identifier', found.toLowerCase()).slice(0, 12)}`;
    });
    return { value: replaced, count };
  }
  if (!isObject(value)) return { value, count: 0 };
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (key === skipKey) continue;
    const result = pseudonymizeIdentifiers(item);
    value[key] = result.value;
    count += result.count;
  }
  return { value, count };
}

/**
 * Makes a candidate observer event safe to write, then validates it with `readObserverEvent`.
 * The candidate is never changed. Order: copy, session pseudonym, identifiers of the UUID form,
 * free-text gate, note filter, validation; a fixed secret shape the reader finds in an admitted
 * note drops the note and the record is validated again without it. A candidate's
 * `context.session` is always the client's raw identifier: it is always replaced, whatever its
 * shape.
 */
export function filterEvent(candidate: unknown, settings: FilterSettings): FilterOutcome {
  return filter(candidate, settings, true);
}

/**
 * The collector's second pass over a record the emitter already filtered: the same steps, except
 * that `context.session` already holds the pseudonym and stays as it is.
 */
export function filterStored(event: ObserverEvent, settings: FilterSettings): FilterOutcome {
  return filter(event, settings, false);
}

/**
 * Whether the filter keeps a valid event with a session pseudonym as it is, whatever the settings:
 * it has no note, and no string of it has the shape of a secret or of an identifier. `clean` takes
 * the strings without such a shape, because the events of one run repeat most of them.
 */
export function staysAsItIs(event: ObserverEvent, clean: Set<string>): boolean {
  if (Object.hasOwn(event.payload, 'note')) return false;
  const values: string[] = [];
  collectStrings(event, values);
  return values.every((value) => {
    if (clean.has(value)) return true;
    if (value.search(uuid) >= 0 || secretShapes.some((shape) => shape.test(value))) return false;
    clean.add(value);
    return true;
  });
}

function filter(candidate: unknown, settings: FilterSettings, rawSession: boolean): FilterOutcome {
  // Fail closed on the switches: free text only when exactly true, paths shortened only when asked.
  const freeText = settings?.freeText === true;
  const paths = settings?.paths === 'shorten' ? 'shorten' : 'pseudonymize';
  const record = copy(candidate);
  if (typeof record === 'string') return { status: 'refused', reason: record };

  let session: FilterChanges['session'] = 'absent';
  const context = record.context;
  if (isObject(context) && typeof context.session === 'string') {
    session = 'kept';
    if (rawSession) {
      context.session = pseudonym('session', context.session);
      session = 'pseudonymized';
    }
  }

  const payload = record.payload;
  if (record.schemaVersion === 5 && isObject(payload) && Object.hasOwn(payload, 'note'))
    return { status: 'refused', reason: 'invalid_document' };
  const note = isObject(payload) && Object.hasOwn(payload, 'note') ? payload.note : undefined;
  // Outside the note no value can be dropped without changing the record: a secret shape in any
  // string of it (envelope, source, context, payload) refuses it.
  const values: string[] = [];
  for (const [key, value] of Object.entries(record))
    if (key === 'payload') collectStrings(value, values, 'note');
    else collectStrings(value, values);
  if (values.some((value) => secretShapes.some((shape) => shape.test(value))))
    return { status: 'refused', reason: 'secret_value' };
  let identifiers =
    pseudonymizeIdentifiers(context).count + pseudonymizeIdentifiers(payload, 'note').count;

  let treatment: NoteTreatment = 'absent';
  let replacedPaths = 0;
  let noteIdentifiers = 0;
  if (isObject(payload) && Object.hasOwn(payload, 'note')) {
    if (!freeText) {
      delete payload.note;
      treatment = 'dropped_free_text';
    } else if (typeof note === 'string') {
      const result = filterNote(note, paths);
      replacedPaths = result.paths;
      noteIdentifiers = result.identifiers;
      treatment = result.treatment;
      if (result.note === undefined) delete payload.note;
      else payload.note = result.note;
    }
  }

  let parsed = parse(record, freeText);
  if (
    'refusal' in parsed &&
    parsed.refusal === 'secret_value' &&
    isObject(payload) &&
    Object.hasOwn(payload, 'note')
  ) {
    delete payload.note;
    treatment = 'dropped_secret';
    replacedPaths = 0;
    noteIdentifiers = 0;
    parsed = parse(record, freeText);
  }
  if ('refusal' in parsed) return { status: 'refused', reason: parsed.refusal };
  identifiers += noteIdentifiers;
  return {
    status: 'kept',
    line: parsed.line,
    event: parsed.event,
    changes: { session, note: treatment, paths: replacedPaths, identifiers },
  };
}
