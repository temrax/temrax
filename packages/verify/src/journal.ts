// The execution journal of one verification run (REQ-VERIFY-007, record 0004 decision 5): one
// append-only file per run, one canonical JSON entry per line. A dispatch is journalled before its
// command starts; its end entry names the step record (a recorded completion with a receipt) or
// says it was interrupted (no receipt). A start without an end is an interruption as well.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { canonicalJson } from './canonical.ts';

export const journalVersion = 1;
/** Largest journal file read: far above any run, small enough to read whole. */
export const maximumJournalBytes = 16 * 1024 * 1024;

export type JournalRefusalCode = 'invalid_journal' | 'unsupported_version';
export class JournalRefusal extends Error {
  readonly code: JournalRefusalCode;
  constructor(code: JournalRefusalCode) {
    super(code);
    this.name = 'JournalRefusal';
    this.code = code;
  }
}

export interface JournalHeader {
  readonly entry: 'run';
  readonly schemaVersion: 1;
  readonly run: string;
}
export interface StartEntry {
  readonly entry: 'start';
  readonly sequence: number;
  /** SHA-256 of the dispatch record, stored in the evidence store before this line. */
  readonly dispatch: string;
}
/** A recorded completion: the step record with its receipt and the execution record. */
export interface EndEntry {
  readonly entry: 'end';
  readonly sequence: number;
  readonly dispatch: string;
  readonly record: string;
  readonly execution: string;
}
/** A dispatch that ended without a recorded completion: its execution record, no receipt. */
export interface InterruptedEntry {
  readonly entry: 'interrupted';
  readonly sequence: number;
  readonly dispatch: string;
  readonly execution: string;
}
export type JournalEntry = JournalHeader | StartEntry | EndEntry | InterruptedEntry;

/** One journalled dispatch: its start and, when one was written, its terminal entry. */
export interface JournalledDispatch {
  readonly sequence: number;
  readonly dispatch: string;
  readonly terminal: EndEntry | InterruptedEntry | null;
}
export interface Journal {
  readonly run: string;
  readonly dispatches: readonly JournalledDispatch[];
  /** A last line without its line end: a write the run did not finish; it is not an entry. */
  readonly torn: boolean;
}

const digestPattern = /^[0-9a-f]{64}$/u;
const runPattern = /^[0-9a-f]{32}$/u;
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);
const invalid = () => new JournalRefusal('invalid_journal');
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && digestPattern.test(value);
const isSequence = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasReservedKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasReservedKey);
  if (typeof value !== 'object' || value === null) return false;
  return Object.keys(value).some(
    (key) => reservedKeys.has(key) || hasReservedKey((value as Record<string, unknown>)[key]),
  );
}

/** Whether `text` is the canonical form of `value`; a number that is no safe integer has none. */
function isCanonical(value: unknown, text: string): boolean {
  try {
    return canonicalJson(value) === text;
  } catch {
    return false;
  }
}

/** One line read exactly: JSON, no reserved key, canonical bytes; the structure is checked later. */
function readLine(line: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw invalid();
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  if (hasReservedKey(value)) throw invalid();
  // Canonical bytes only: a duplicate key, white space, another number form or key order differs.
  if (!isCanonical(value, line)) throw invalid();
  return value as Record<string, unknown>;
}

function readHeader(line: string): JournalHeader {
  const value = readLine(line);
  if (value.entry !== 'run') throw invalid();
  // The version is read before the rest of the structure.
  if (!Object.hasOwn(value, 'schemaVersion') || !isSequence(value.schemaVersion)) throw invalid();
  if (value.schemaVersion !== journalVersion) throw new JournalRefusal('unsupported_version');
  if (!hasExactKeys(value, ['entry', 'schemaVersion', 'run'])) throw invalid();
  if (typeof value.run !== 'string' || !runPattern.test(value.run)) throw invalid();
  return value as unknown as JournalHeader;
}

function readEntry(line: string): StartEntry | EndEntry | InterruptedEntry {
  const value = readLine(line);
  const common = isSequence(value.sequence) && isDigest(value.dispatch);
  switch (value.entry) {
    case 'start':
      if (common && hasExactKeys(value, ['entry', 'sequence', 'dispatch']))
        return value as unknown as StartEntry;
      break;
    case 'end':
      if (
        common &&
        hasExactKeys(value, ['entry', 'sequence', 'dispatch', 'record', 'execution']) &&
        isDigest(value.record) &&
        isDigest(value.execution)
      )
        return value as unknown as EndEntry;
      break;
    case 'interrupted':
      if (
        common &&
        hasExactKeys(value, ['entry', 'sequence', 'dispatch', 'execution']) &&
        isDigest(value.execution)
      )
        return value as unknown as InterruptedEntry;
      break;
  }
  throw invalid();
}

/**
 * Reads a journal exactly. Its first line is the header of `run` (version 1; another version is
 * `unsupported_version`); then starts numbered 1, 2, 3… each with at most one terminal entry after
 * it, for the same dispatch. Anything else refuses `invalid_journal`. A last line without its line
 * end is a write the run did not finish: it is no entry and `torn` says so.
 */
export function readJournal(text: string, run: string): Journal {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumJournalBytes)
    throw invalid();
  const lines = text.split('\n');
  const tail = lines.pop()!;
  const torn = tail.length > 0;
  const header = lines.shift();
  if (header === undefined) throw invalid();
  if (readHeader(header).run !== run) throw invalid();
  const dispatches: {
    sequence: number;
    dispatch: string;
    terminal: EndEntry | InterruptedEntry | null;
  }[] = [];
  for (const line of lines) {
    const entry = readEntry(line);
    if (entry.entry === 'start') {
      if (entry.sequence !== dispatches.length + 1) throw invalid();
      dispatches.push({ sequence: entry.sequence, dispatch: entry.dispatch, terminal: null });
      continue;
    }
    const start = dispatches[entry.sequence - 1];
    if (start === undefined || start.dispatch !== entry.dispatch || start.terminal !== null)
      throw invalid();
    start.terminal = entry;
  }
  return { run, dispatches, torn };
}

/** The canonical line of an entry, read back through the reader's rules. */
export function journalLine(entry: JournalEntry): string {
  const line = canonicalJson(entry);
  if (entry.entry === 'run') readHeader(line);
  else readEntry(line);
  return line + '\n';
}

export interface JournalWriter {
  readonly file: string;
  /** Appends one entry and flushes it to disk before returning. */
  append(entry: StartEntry | EndEntry | InterruptedEntry): void;
  /** Closes the journal file; later appends throw. */
  close(): void;
}

/** How a journal line reaches the file: Node's `writeSync`, unless a test replaces it. */
export type JournalWrite = (
  descriptor: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => number;

/**
 * Creates the journal of a new run below `root` (an absolute folder): `<root>/<run>/journal`,
 * refused when the run's folder exists already. Every line reaches the disk whole before `append`
 * returns, so a start is on disk before its command can run; a line that cannot be written whole
 * throws, and the command does not start. Durability is that of the file's own flush: the folder
 * entries are not flushed, so a power loss may lose a new run's journal, never a part of a line
 * that `append` reported written.
 */
export function createJournal(
  root: string,
  run: string,
  writeBytes: JournalWrite = writeSync,
): JournalWriter {
  if (!isAbsolute(root) || !runPattern.test(run)) throw invalid();
  const folder = join(root, run);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(folder, { mode: 0o700 });
  const file = join(folder, 'journal');
  // One descriptor of the file this call created, for the whole run: every line goes to that file,
  // never to whatever its name points to later (a link or another file put in its place).
  let descriptor: number | null = openSync(file, 'wx', 0o600);
  // Every byte of the line is written before it is flushed; a write that makes no progress throws,
  // so `append` never returns with a part of a line on disk.
  const write = (line: string) => {
    if (descriptor === null) throw new Error('journal-closed');
    const bytes = Buffer.from(line, 'utf8');
    let written = 0;
    while (written < bytes.length) {
      const count = writeBytes(descriptor, bytes, written, bytes.length - written);
      if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - written)
        throw new Error('journal-write-incomplete');
      written += count;
    }
    fsyncSync(descriptor);
  };
  try {
    write(journalLine({ entry: 'run', schemaVersion: 1, run }));
  } catch (error) {
    closeSync(descriptor);
    descriptor = null;
    throw error;
  }
  return Object.freeze<JournalWriter>({
    file,
    append: (entry) => write(journalLine(entry)),
    close() {
      if (descriptor !== null) closeSync(descriptor);
      descriptor = null;
    },
  });
}

/** Reads the journal of `run` below `root`. */
export function loadJournal(root: string, run: string): Journal {
  return readJournal(loadJournalText(root, run), run);
}

/** Exact text, for comparing a second look at a run with the first. */
export function loadJournalText(root: string, run: string): string {
  if (!isAbsolute(root) || !runPattern.test(run)) throw invalid();
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(root, run, 'journal'));
  } catch {
    throw invalid();
  }
  if (bytes.length > maximumJournalBytes) throw invalid();
  const text = bytes.toString('utf8');
  // A journal is UTF-8 text; bytes that do not decode exactly are no journal.
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw invalid();
  return text;
}
