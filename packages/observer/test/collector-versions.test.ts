// A version is a stored attribute only: it never decides whether two events with one id are the
// same. A source read again under another adapter or format version is a duplicate; an event whose
// id names other content is refused, the older reading stands, and the refusal is disclosed once
// however many runs follow. Every run writes its inbox files anew, as `temrax observe` does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { readEvents } from '../src/event-content.ts';
import { journalLines, readJournal, type CollectResult } from '../src/index.ts';
import { inboxFiles, intervention, observation, usage, world } from './support/world.ts';

const kinds = ['file', 'git-ref'] as const;

type Candidate = Record<string, unknown>;

/** A copy whose objects hold their keys in sorted order; JSON.stringify keeps that order. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Candidate;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortedKeys(record[key])]),
  );
}

/** The same object with its keys in reverse order, at every depth. */
function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Candidate;
  return Object.fromEntries(
    Object.keys(record)
      .reverse()
      .map((key) => [key, reversedKeys(record[key])]),
  );
}

/** The same candidate read by another adapter or format version, observed at another time. */
function reading(
  candidate: Candidate,
  versions: { adapterVersion?: number; formatVersion?: string },
  observedAt: string,
): Candidate {
  const source = candidate.source as Candidate;
  return { ...candidate, observedAt, source: { ...source, ...versions } };
}

const facts = (result: CollectResult) => ({
  status: result.status,
  appended: result.appended,
  duplicates: result.duplicates,
  refused: result.refused,
  olderReadingKept: result.olderReadingKept,
});

async function entriesOf(observer: ReturnType<typeof observation>) {
  return (await readJournal(observer.destination)).entries.map((entry) => entry.event);
}

for (const destination of kinds) {
  test(`${destination}: a journaled record read again by a newer adapter is the same event, on every run`, async (t) => {
    const observer = observation(world(t), { destination });
    const first = intervention();
    observer.emit(first);
    assert.equal((await observer.collect()).appended, 1);
    for (const run of [1, 2, 3]) {
      observer.emit(reading(first, { adapterVersion: 2 }, `2026-01-0${run + 2}T00:00:00Z`));
      assert.deepEqual(
        facts(await observer.collect()),
        { status: 'collected', appended: 0, duplicates: 1, refused: 0, olderReadingKept: 0 },
        `run ${run}`,
      );
      assert.deepEqual(inboxFiles(observer.inbox()), []);
    }
    const entries = await entriesOf(observer);
    assert.equal(entries.length, 1);
    // The journal keeps the attributes of the first reading.
    assert.deepEqual(entries[0]!.source, {
      adapter: 'toy-adapter',
      adapterVersion: 1,
      formatVersion: '1',
    });
  });

  test(`${destination}: one changed payload value under a newer adapter is refused and disclosed once over three runs`, async (t) => {
    const observer = observation(world(t), { destination });
    const first = intervention();
    observer.emit(first);
    await observer.collect();
    const changed = { ...first, payload: { class: 'clarification', count: 3 } };
    const results: CollectResult[] = [];
    for (const run of [1, 2, 3]) {
      observer.emit(reading(changed, { adapterVersion: 2 }, `2026-01-0${run + 2}T00:00:00Z`));
      results.push(await observer.collect());
    }
    assert.deepEqual(results.map(facts), [
      { status: 'collected', appended: 1, duplicates: 0, refused: 1, olderReadingKept: 1 },
      { status: 'collected', appended: 0, duplicates: 0, refused: 1, olderReadingKept: 1 },
      { status: 'collected', appended: 0, duplicates: 0, refused: 1, olderReadingKept: 1 },
    ]);
    const entries = await entriesOf(observer);
    assert.deepEqual(
      entries.map((event) => event.kind),
      ['intervention', 'gap'],
    );
    // The first record stands.
    assert.deepEqual(entries[0]!.payload, { class: 'clarification', count: 2 });
    assert.deepEqual(entries[1]!.payload, {
      dimension: 'source',
      reason: 'invalid_record',
      records: 1,
    });
    assert.equal(entries[1]!.source.adapter, 'observer-inbox');
  });
}

test('the same event under two format versions is one event, in one run and across runs', async (t) => {
  const observer = observation(world(t));
  const first = usage();
  observer.emit(first);
  observer.emit(reading(first, { formatVersion: '2' }, '2026-01-03T00:00:00Z'));
  assert.deepEqual(facts(await observer.collect()), {
    status: 'collected',
    appended: 1,
    duplicates: 1,
    refused: 0,
    olderReadingKept: 0,
  });
  observer.emit(reading(first, { formatVersion: '3', adapterVersion: 4 }, '2026-01-04T00:00:00Z'));
  assert.deepEqual(facts(await observer.collect()), {
    status: 'collected',
    appended: 0,
    duplicates: 1,
    refused: 0,
    olderReadingKept: 0,
  });
  const entries = await entriesOf(observer);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.source.formatVersion, '1');
});

test('in a fresh root the record is journaled with the new reading', async (t) => {
  const old = observation(world(t));
  const first = usage();
  old.emit(first);
  await old.collect();
  const fresh = observation(world(t));
  fresh.emit(reading(first, { formatVersion: '2', adapterVersion: 2 }, '2026-01-03T00:00:00Z'));
  assert.equal((await fresh.collect()).appended, 1);
  const [entry] = await entriesOf(fresh);
  assert.equal(entry!.eventId, first.eventId);
  assert.deepEqual(entry!.source, {
    adapter: 'toy-adapter',
    adapterVersion: 2,
    formatVersion: '2',
  });
  assert.equal(entry!.observedAt, '2026-01-03T00:00:00Z');
});

test('an event emitted by hand with a known id and other content is refused and disclosed once', async (t) => {
  const observer = observation(world(t));
  const first = usage();
  observer.emit(first);
  await observer.collect();
  const payload = first.payload as Candidate;
  const tokens = { input: 11, cachedInput: null, cacheWrite: null, output: 2, reasoning: null };
  const byHand = { ...first, payload: { ...payload, tokens } };
  observer.emit(byHand);
  observer.emit(byHand);
  const firstRun = await observer.collect();
  observer.emit(byHand);
  const secondRun = await observer.collect();
  assert.deepEqual(
    [facts(firstRun), facts(secondRun)],
    [
      { status: 'collected', appended: 1, duplicates: 0, refused: 2, olderReadingKept: 2 },
      { status: 'collected', appended: 0, duplicates: 0, refused: 1, olderReadingKept: 1 },
    ],
  );
  const entries = await entriesOf(observer);
  assert.deepEqual(
    entries.map((event) => event.kind),
    ['usage', 'gap'],
  );
  assert.deepEqual((entries[0]!.payload as Candidate).tokens, (payload as Candidate).tokens);
  // The disclosure's id is the event id and the compared content, never the inbox file: the
  // oracle builds it here from the documented parts, apart from the collector's code: the event
  // without observation time and versions, every object's keys in sorted order.
  const compared = JSON.stringify(
    sortedKeys({
      ...byHand,
      schemaVersion: null,
      observedAt: null,
      source: { adapter: 'toy-adapter', adapterVersion: null, formatVersion: null },
    }),
  );
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  assert.equal(
    entries[1]!.eventId,
    digest(`temrax-observer:inbox-conflict:v1\n${String(first.eventId)}\n${digest(compared)}`),
  );
});

test('a second different content under the same id is a second refusal, disclosed once more', async (t) => {
  const observer = observation(world(t));
  const first = intervention();
  observer.emit(first);
  await observer.collect();
  observer.emit({ ...first, payload: { class: 'clarification', count: 3 } });
  observer.emit({ ...first, payload: { class: 'clarification', count: 4 } });
  const result = await observer.collect();
  assert.deepEqual(facts(result), {
    status: 'collected',
    appended: 2,
    duplicates: 0,
    refused: 2,
    olderReadingKept: 2,
  });
  const entries = await entriesOf(observer);
  assert.deepEqual(
    entries.map((event) => event.kind),
    ['intervention', 'gap', 'gap'],
  );
  assert.notEqual(entries[1]!.eventId, entries[2]!.eventId);
});

test('the same sources collected twice give no entry and no gap on the second run', async (t) => {
  const observer = observation(world(t));
  const sources = [intervention(), intervention(), usage()];
  for (const candidate of sources) observer.emit(candidate);
  assert.equal((await observer.collect()).appended, 3);
  for (const candidate of sources) observer.emit(candidate);
  assert.deepEqual(facts(await observer.collect()), {
    status: 'collected',
    appended: 0,
    duplicates: 3,
    refused: 0,
    olderReadingKept: 0,
  });
  assert.equal((await entriesOf(observer)).length, 3);
});

test('a reading whose fields come in another order is the same event; a refused one is disclosed once', async (t) => {
  const observer = observation(world(t));
  const first = usage();
  observer.emit(first);
  await observer.collect();
  observer.emit(reversedKeys(reading(first, { adapterVersion: 2 }, '2026-01-03T00:00:00Z')));
  assert.deepEqual(facts(await observer.collect()), {
    status: 'collected',
    appended: 0,
    duplicates: 1,
    refused: 0,
    olderReadingKept: 0,
  });
  // Twin: a changed value, once in source order and once reordered, is one refusal disclosed once.
  const payload = first.payload as Candidate;
  const tokens = { input: 12, cachedInput: null, cacheWrite: null, output: 2, reasoning: null };
  const changed = { ...first, payload: { ...payload, tokens } };
  observer.emit(changed);
  const refusedOnce = await observer.collect();
  observer.emit(reversedKeys(changed));
  const refusedAgain = await observer.collect();
  assert.deepEqual(
    [facts(refusedOnce), facts(refusedAgain)],
    [
      { status: 'collected', appended: 1, duplicates: 0, refused: 1, olderReadingKept: 1 },
      { status: 'collected', appended: 0, duplicates: 0, refused: 1, olderReadingKept: 1 },
    ],
  );
  assert.deepEqual(
    (await entriesOf(observer)).map((event) => event.kind),
    ['usage', 'gap'],
  );
});

test('free text switched off after a note was journaled: a newer reading is still the same event', async (t) => {
  const root = world(t);
  const withNotes = observation(root, { freeText: true });
  const first = intervention({ note: 'asked about the toy rule' });
  withNotes.emit(first);
  await withNotes.collect();
  assert.equal(
    ((await entriesOf(withNotes))[0]!.payload as Candidate).note,
    'asked about the toy rule',
  );
  const without = observation(root, { freeText: false });
  for (const run of [1, 2]) {
    without.emit(reading(first, { adapterVersion: 2 }, `2026-01-0${run + 2}T00:00:00Z`));
    assert.deepEqual(
      facts(await without.collect()),
      { status: 'collected', appended: 0, duplicates: 1, refused: 0, olderReadingKept: 0 },
      `run ${run}`,
    );
  }
  // Twin: a changed value beside the dropped note is still a refusal, disclosed once.
  without.emit({ ...first, payload: { class: 'clarification', count: 5, note: 'asked again' } });
  assert.deepEqual(facts(await without.collect()), {
    status: 'collected',
    appended: 1,
    duplicates: 0,
    refused: 1,
    olderReadingKept: 1,
  });
  const entries = await entriesOf(without);
  assert.deepEqual(
    entries.map((event) => event.kind),
    ['intervention', 'gap'],
  );
  // The journal keeps the first reading, note included.
  assert.equal((entries[0]!.payload as Candidate).note, 'asked about the toy rule');
});

let placed = 0;
/** Writes a record into the inbox as an inbox file, without the emitter's own filter pass. */
function place(observer: ReturnType<typeof observation>, candidate: Candidate): void {
  placed += 1;
  const name = `${String(placed).padStart(16, '0')}-1-${String(placed).padStart(6, '0')}-0123456789abcdef.json`;
  writeFileSync(join(observer.inbox(), name), `${JSON.stringify(candidate)}\n`);
}

test('an inbox file read again unchanged is the same event, even where the filter would rewrite its stored form', async (t) => {
  const observer = observation(world(t));
  // Two UUID forms overlapping in one identifier: the filter's rewrite leaves another UUID form.
  // Built here, so no file holds an identifier of that form.
  const overlapping = [8, 4, 4, 4, 12, 4, 4, 4, 12].map((size) => '1'.repeat(size)).join('-');
  const first = usage();
  const record = { ...first, context: { run: overlapping } };
  observer.emit(intervention());
  await observer.collect();
  place(observer, record);
  assert.equal((await observer.collect()).appended, 1);
  for (const run of [1, 2]) {
    place(observer, reading(record, { adapterVersion: 2 }, `2026-01-0${run + 2}T00:00:00Z`));
    assert.deepEqual(
      facts(await observer.collect()),
      { status: 'collected', appended: 0, duplicates: 1, refused: 0, olderReadingKept: 0 },
      `run ${run}`,
    );
  }
  // Twin: the same file with a changed value is refused and disclosed once.
  const payload = first.payload as Candidate;
  const tokens = { input: 13, cachedInput: null, cacheWrite: null, output: 2, reasoning: null };
  for (const run of [1, 2]) {
    place(observer, { ...record, payload: { ...payload, tokens } });
    assert.deepEqual(
      facts(await observer.collect()),
      {
        status: 'collected',
        appended: run === 1 ? 1 : 0,
        duplicates: 0,
        refused: 1,
        olderReadingKept: 1,
      },
      `changed run ${run}`,
    );
  }
  assert.deepEqual(
    (await entriesOf(observer)).map((event) => event.kind),
    ['intervention', 'usage', 'gap'],
  );
});

test('mixed versions keep the first usage, ignore the client release and detect a changed measurement', async (t) => {
  const observer = observation(world(t, { repository: false }));
  const old: Candidate = {
    ...usage(),
    context: { client: 'codex', session: 'a'.repeat(64) },
    source: { adapter: 'codex-rollout', adapterVersion: 1, formatVersion: 'old' },
  };
  const current = {
    ...old,
    schemaVersion: 2,
    source: {
      adapter: 'codex-rollout',
      adapterVersion: 2,
      formatVersion: 'structure-1',
      clientVersion: 'new',
    },
    payload: {
      ...(old.payload as object),
      contextWindow: 200,
      contextTokens: 10,
      effort: 'high',
      cacheWriteTiers: null,
    },
  };
  const first = { ...current, eventId: 'c'.repeat(64) };
  observer.emit(old);
  observer.emit(first);
  assert.equal((await observer.collect()).appended, 2);
  const original = await readJournal(observer.destination);
  assert.deepEqual(
    original.entries.map((row) => [row.schemaVersion, row.event.source, row.event.payload]),
    [
      [1, old.source, old.payload],
      [2, first.source, first.payload],
    ],
  );
  observer.emit(current);
  observer.emit({ ...first, source: { ...first.source, clientVersion: null } });
  const twice = await observer.collect();
  assert.deepEqual([twice.duplicates, twice.refused, twice.appended], [2, 0, 0]);
  const journal = await readJournal(observer.destination);
  assert.deepEqual(journal, original);
  observer.emit({ ...first, payload: { ...first.payload, effort: 'low' } });
  assert.equal((await observer.collect()).olderReadingKept, 1);
});

test('the old verification stays unchanged when a new reading supplies the mode, base and tree', async (t) => {
  const observer = observation(world(t, { repository: false }));
  const old = {
    ...intervention(),
    kind: 'verification_outcome',
    context: { delivery: 'TOY.1', client: 'verify' },
    source: { adapter: 'verify-result', adapterVersion: 2, formatVersion: '1' },
    payload: {
      run: 'c'.repeat(64),
      candidate: 'd'.repeat(40),
      status: 'passed',
      complete: true,
      gateValid: null,
    },
  };
  observer.emit(old);
  assert.equal((await observer.collect()).appended, 1);
  observer.emit({
    ...old,
    schemaVersion: 2,
    source: { ...old.source, adapterVersion: 3, clientVersion: null },
    payload: { ...old.payload, mode: 'observing', base: 'b'.repeat(40), tree: 'a'.repeat(40) },
  });
  assert.equal((await observer.collect()).duplicates, 1);
  assert.deepEqual(await entriesOf(observer), [old]);
});

test('a version 1 reading cannot hide a conflict between two version 2 readings in any order', async (t) => {
  const old = usage();
  const current = (effort: string) => ({
    ...old,
    schemaVersion: 2,
    source: { ...(old.source as object), clientVersion: null },
    payload: {
      ...(old.payload as object),
      effort,
      contextTokens: null,
      contextWindow: null,
      cacheWriteTiers: null,
    },
  });
  const a = current('high');
  const b = current('low');
  for (const order of [
    [old, a, b],
    [a, old, b],
    [a, b, old],
    [old, b, a],
    [b, old, a],
    [b, a, old],
  ]) {
    const events = order.map((value) => readObserverEvent(JSON.stringify(value)));
    const { lines } = journalLines(null, events, events[0]!.observedAt, false);
    assert.deepEqual(readEvents(lines), { events: [], refused: 0, duplicates: 1, conflicting: 1 });

    const observer = observation(world(t, { repository: false }));
    for (const event of events) observer.emit(event);
    assert.deepEqual(facts(await observer.collect()), {
      status: 'collected',
      appended: 2,
      duplicates: 1,
      refused: 1,
      olderReadingKept: 1,
    });
    const [kept, disclosure] = await entriesOf(observer);
    assert.deepEqual(kept, events[0]);
    assert.equal(disclosure!.kind, 'gap');
  }
});
