// Handwritten wire examples. Neither the writer nor the schema supplies the expected fields.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readJournalEntry,
  readJournalEntryThroughV2,
  readObserverEvent,
  readObserverEventThroughV2,
} from '@temrax/schema/observer-event';
import { readInboxEvent } from '../src/collector.ts';
import { readEvents } from '../src/event-content.ts';
import { readJournal } from '../src/index.ts';
import { observation, world } from './support/world.ts';

const edge = {
  schemaVersion: 3,
  stream: 'operational',
  kind: 'time_span',
  eventId: 'a'.repeat(64),
  observedAt: '2030-01-01T12:00:00Z',
  occurredAt: '2030-01-01T11:00:00Z',
  context: { client: 'claude-code', session: 'b'.repeat(64), worktree: 'c'.repeat(64) },
  source: { adapter: 'claude-hook', adapterVersion: 1, formatVersion: '2', clientVersion: null },
  payload: {
    span: 'd'.repeat(64),
    phase: 'turn',
    edge: 'start',
    activity: 'work',
    waitReason: null,
  },
};
const entry = (event: object, schemaVersion = 3) =>
  JSON.stringify({
    schemaVersion,
    sequence: 0,
    recordedAt: edge.observedAt,
    previous: null,
    event,
  });

test('the v3 inbox requires a closed context and a present, nullable digest', () => {
  const json = JSON.stringify(edge);
  assert.deepEqual(readInboxEvent(json), edge);
  const vacant = { ...edge, context: { ...edge.context, worktree: null } };
  assert.deepEqual(readObserverEvent(JSON.stringify(vacant)), vacant);
  for (const context of [
    { ...edge.context, cwd: 'never keep this' },
    { ...edge.context, worktree: undefined },
    { ...edge.context, worktree: '/example/location' },
    { ...edge.context, session: undefined },
    { ...edge.context, client: 'codex' },
  ])
    assert.equal(readInboxEvent(JSON.stringify({ ...edge, context })), 'invalid_record');
  for (const change of [
    { source: { ...edge.source, adapter: 'other' } },
    { source: { ...edge.source, clientVersion: undefined } },
    { payload: { ...edge.payload, answer: 'never keep this' } },
    { occurredAt: '2030-02-30T10:00:00Z' },
    { schemaVersion: 2 },
  ])
    assert.equal(readInboxEvent(JSON.stringify({ ...edge, ...change })), 'invalid_record');
  assert.equal(
    readInboxEvent(json.replace('"schemaVersion":3', '"schemaVersion":3.00000000000000001')),
    'invalid_record',
  );
  assert.equal(
    readInboxEvent(json.replace('"worktree":', '"worktree":null,"worktree":')),
    'invalid_record',
  );
});

test('the previous reader refuses v3 before interpreting either envelope', () => {
  assert.equal(
    readInboxEvent(JSON.stringify(edge), readObserverEventThroughV2),
    'unknown_format_version',
  );
  assert.throws(() => readJournalEntryThroughV2(entry(edge)), { code: 'unsupported_version' });
  assert.throws(() => readJournalEntryThroughV2(entry(edge, 2)), { code: 'unsupported_version' });
  assert.deepEqual(readJournalEntry(entry(edge)).event, edge);
  assert.throws(() => readJournalEntry(entry(edge, 2)), { code: 'invalid_document' });
  assert.throws(() => readJournalEntry(entry({ ...edge, schemaVersion: 2 })), {
    code: 'invalid_document',
  });
  const { worktree, ...context } = edge.context;
  const prior = { ...edge, schemaVersion: 2, context };
  assert.deepEqual(readObserverEventThroughV2(JSON.stringify(prior)), prior);
  assert.throws(() => readObserverEventThroughV2(JSON.stringify(edge)), {
    code: 'unsupported_version',
  });
});

test('a prior reading wins and cannot hide conflicting v3 context in a batch', async (t) => {
  const { worktree, ...context } = edge.context;
  const prior = { ...edge, schemaVersion: 2, context };
  const changed = { ...edge, context: { ...edge.context, worktree: 'e'.repeat(64) } };
  const observed = observation(world(t, { repository: false }));
  for (const event of [
    prior,
    edge,
    { ...edge, source: { ...edge.source, clientVersion: 'next' } },
    changed,
  ])
    assert.equal(observed.emit(event).status, 'written');
  const result = await observed.collect();
  assert.deepEqual([result.duplicates, result.olderReadingKept, result.appended], [2, 1, 2]);
  assert.deepEqual(
    (await readJournal(observed.destination)).entries.map((item) => item.schemaVersion),
    [2, 2],
  );
  assert.equal(readEvents([entry(prior, 2), entry(edge), entry(changed)]).conflicting, 1);
});
