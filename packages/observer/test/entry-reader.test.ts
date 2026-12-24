// The parts of one report share the entries of the journal. Every name and value is invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import { readJournalEntry, type JournalEntry } from '@temrax/schema/observer-event';
import { createInbox, endAtLanding, entryReader, readJournal, selectStream } from '../src/index.ts';
import { event, journal } from './support/events.ts';
import { intervention, observation, world } from './support/world.ts';

const recorded = readFileSync(new URL('fixtures/recorded-journal.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter((line) => line !== '');

test('a line is validated once, and its entry is the one that the journal reader gives', () => {
  const seen = new Map<string, JournalEntry>();
  const read = entryReader(seen);
  for (const line of recorded) {
    assert.deepEqual(read(line), readJournalEntry(line));
    assert.equal(read(line), read(`${line}`));
  }
  assert.equal(seen.size, new Set(recorded).size);
  // Another reader of this run goes on with them.
  assert.equal(entryReader(seen)(recorded[0]!), read(recorded[0]!));
});

test('nobody can change an entry that others read as well', () => {
  const read = entryReader(new Map());
  const { event: shared } = read(recorded[0]!) as any;
  for (const part of [shared, shared.context, shared.payload, shared.source])
    assert.throws(() => (part.added = 1), TypeError);
});

test('a refused line stays refused, also when the collector admitted its note', async (t) => {
  const observer = observation(world(t, { repository: false }), { freeText: true });
  const settings = { ...observationDefaults, freeText: true };
  createInbox({ root: observer.root, settings }).emit(intervention({ note: 'An invented note' }));
  await observer.collect();
  const seen = new Map<string, JournalEntry>();
  const { entries } = await readJournal(observer.destination, { seen });
  assert.equal(entries.length, 1);
  const read = entryReader(seen);
  const [noted] = seen.keys();
  for (const line of [noted!, 'no entry', recorded[0]!.replace('"schemaVersion":', '"version":')])
    for (const _ of [1, 2]) {
      let code: unknown;
      assert.throws(
        () => readJournalEntry(line),
        (error: any) => ((code = error.code), true),
      );
      assert.throws(() => read(line), { code });
    }
});

test('the parts of a report give the same with shared entries', () => {
  const window = (edge: 'start' | 'end', at: string) =>
    event(
      'time_span',
      { span: 'a'.repeat(64), phase: 'work', edge, activity: 'work', waitReason: null } as any,
      { adapter: 'git-work-window', at, context: { delivery: 'TOY.1', session: 'b'.repeat(64) } },
    );
  const lines = [
    ...journal([window('start', '2026-01-02T08:00:00Z'), window('end', '2026-01-02T12:00:00Z')]),
    ...recorded,
    'no entry',
  ];
  const landed = [{ delivery: 'TOY.1', merges: [{ mergedAt: '2026-01-02T10:00:00.000Z' }] }];
  const read = entryReader(new Map());
  for (const stream of ['operational', 'evaluation'] as const) {
    const alone = selectStream(lines, stream);
    assert.deepEqual(selectStream(lines, stream, read), alone);
    assert.deepEqual(endAtLanding(alone.lines, landed, read), endAtLanding(alone.lines, landed));
  }
  assert.notDeepEqual(endAtLanding(lines, landed), lines);
});
