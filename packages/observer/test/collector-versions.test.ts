// A version is a stored attribute only: it never decides whether two events with one id are the
// same. A source read again under another adapter or format version is a duplicate; an event whose
// id names other content is refused, the older reading stands, and the refusal is disclosed once
// however many runs follow. Every run writes its inbox files anew, as `temrax observe` does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { readJournal, type CollectResult } from '../src/index.ts';
import { inboxFiles, intervention, observation, usage, world } from './support/world.ts';

const kinds = ['file', 'git-ref'] as const;

type Candidate = Record<string, unknown>;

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
  // oracle builds it here from the documented parts, apart from the collector's code.
  const compared = JSON.stringify({
    ...byHand,
    schemaVersion: null,
    observedAt: null,
    source: { adapter: 'toy-adapter', adapterVersion: null, formatVersion: null },
  });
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
