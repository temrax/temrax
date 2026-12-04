// Claim 8 at the journal: every line read exactly, an unknown version refused, the valid twin read.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  createJournal,
  journalLine,
  JournalRefusal,
  loadJournal,
  readJournal,
  type JournalEntry,
} from '../src/index.ts';
import { temporaryFolder } from './support/world.ts';

const run = '0123456789abcdef0123456789abcdef';
const d = (letter: string) => letter.repeat(64);
const lines = (...entries: JournalEntry[]) => entries.map(journalLine).join('');
const header: JournalEntry = { entry: 'run', schemaVersion: 1, run };
const valid = () =>
  lines(
    header,
    { entry: 'start', sequence: 1, dispatch: d('a') },
    { entry: 'end', sequence: 1, dispatch: d('a'), record: d('b'), execution: d('c') },
    { entry: 'start', sequence: 2, dispatch: d('d') },
    { entry: 'interrupted', sequence: 2, dispatch: d('d'), execution: d('e') },
    { entry: 'start', sequence: 3, dispatch: d('f') },
  );

const refuses = (
  text: string,
  code: 'invalid_journal' | 'unsupported_version' = 'invalid_journal',
) =>
  assert.throws(
    () => readJournal(text, run),
    (error) => error instanceof JournalRefusal && error.code === code,
    JSON.stringify(text.slice(-120)),
  );

test('a journal reads exactly: terminals per start, a start without one is an interruption', () => {
  const journal = readJournal(valid(), run);
  assert.equal(journal.torn, false);
  assert.deepEqual(
    journal.dispatches.map((entry) => [entry.sequence, entry.terminal?.entry ?? null]),
    [
      [1, 'end'],
      [2, 'interrupted'],
      [3, null],
    ],
  );
  // A last line without its line end is a write the run did not finish: no entry.
  const torn = readJournal(valid() + '{"dispatch":"' + d('9'), run);
  assert.equal(torn.torn, true);
  assert.equal(torn.dispatches.length, 3);
});

test('an unknown journal version is refused; the supported twin reads', () => {
  refuses(valid().replace('"schemaVersion":1', '"schemaVersion":2'), 'unsupported_version');
  refuses(valid().replace('"schemaVersion":1', '"schemaVersion":1.0'));
  refuses(valid().replace('"schemaVersion":1', '"schemaVersion":0'));
  refuses(valid().replace(',"schemaVersion":1', ''));
  assert.equal(readJournal(valid(), run).run, run);
});

test('invalid content anywhere in a journal is refused', () => {
  const text = valid();
  const start = journalLine({ entry: 'start', sequence: 1, dispatch: d('a') });
  const cases: string[] = [
    '',
    '\n',
    text.replace(run, run.replace('0', '1')),
    text.replace('{"entry":"run"', '{ "entry":"run"'),
    // Keys out of canonical order, a duplicate key, a reserved key, an unknown key.
    text.replace(start, '{"sequence":1,"entry":"start","dispatch":"' + d('a') + '"}\n'),
    text.replace(start, start.replace('{', '{"dispatch":"' + d('a') + '",')),
    text.replace(start, start.replace('{', '{"__proto__":{},')),
    text.replace(start, start.replace('{', '{"at":"now",')),
    // Sequences out of order, a terminal before or without its start, two terminals, another dispatch.
    text.replace('"sequence":1', '"sequence":2'),
    lines(header, {
      entry: 'end',
      sequence: 1,
      dispatch: d('a'),
      record: d('b'),
      execution: d('c'),
    }),
    text + journalLine({ entry: 'interrupted', sequence: 1, dispatch: d('a'), execution: d('e') }),
    text + journalLine({ entry: 'interrupted', sequence: 3, dispatch: d('a'), execution: d('e') }),
    text.replace('"entry":"interrupted"', '"entry":"stopped"'),
    text.replace(d('b'), d('B')),
    text.replace(d('b'), 'b'.repeat(63)),
    text.replace('"sequence":3', '"sequence":3.5'),
    // A second header.
    text + journalLine(header),
  ];
  for (const bad of cases) refuses(bad);
});

test('the writer makes one journal per run and refuses a run that exists', (t) => {
  const root = join(temporaryFolder(t, 'journal'), 'runs');
  const writer = createJournal(root, run);
  writer.append({ entry: 'start', sequence: 1, dispatch: d('a') });
  assert.equal(loadJournal(root, run).dispatches.length, 1);
  assert.throws(() => createJournal(root, run));
  assert.throws(() => writer.append({ entry: 'start', sequence: 1.5, dispatch: d('a') }));
  assert.throws(() => createJournal('relative', run));
  // Bytes that are not UTF-8 text are no journal.
  const other = '00112233445566778899aabbccddeeff';
  mkdirSync(join(root, other));
  writeFileSync(join(root, other, 'journal'), Buffer.from([0xff, 0xfe, 0x0a]));
  assert.throws(() => loadJournal(root, other), JournalRefusal);
  assert.throws(() => loadJournal(root, 'f'.repeat(32)), JournalRefusal);
});

test('a line is written whole or the append fails, never half a line that counts', (t) => {
  const root = join(temporaryFolder(t, 'journal'), 'runs');
  // A writer that writes one byte per call still writes every line whole.
  const oneByte = createJournal(root, run, (fd, bytes, offset) => writeSync(fd, bytes, offset, 1));
  oneByte.append({ entry: 'start', sequence: 1, dispatch: d('a') });
  assert.equal(loadJournal(root, run).dispatches.length, 1);
  // A writer that stops after a part of the line: the append throws, and the part is no entry.
  const other = 'ffeeddccbbaa99887766554433221100';
  let calls = 0;
  const stalling = createJournal(root, other, (fd, bytes, offset, length) =>
    ++calls <= 2
      ? writeSync(fd, bytes, offset, length)
      : calls === 3
        ? writeSync(fd, bytes, offset, 5)
        : 0,
  );
  stalling.append({ entry: 'start', sequence: 1, dispatch: d('a') });
  assert.throws(
    () => stalling.append({ entry: 'start', sequence: 2, dispatch: d('b') }),
    /journal-write-incomplete/u,
  );
  const journal = loadJournal(root, other);
  assert.equal(journal.torn, true);
  assert.equal(journal.dispatches.length, 1);
  // A writer that claims more bytes than it was given fails too, at the header already.
  assert.throws(
    () => createJournal(root, '0f'.repeat(16), (_fd, _bytes, _offset, length) => length + 1),
    /journal-write-incomplete/u,
  );
});
