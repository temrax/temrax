// Claims 8 and 20. Examples from the wire formats, independent of the observer's writers.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ObserverEventRefusal,
  readJournalEntryV4,
  readJournalEntryV6,
  readObserverEventV4,
  readObserverEventV6,
  readPrivateJournalEntry,
  readTeamEntry,
  readTeamReport,
} from '@temrax/schema/observer-event';
import gap from './fixtures/observer-event-v1/gap.json' with { type: 'json' };

const at = '2026-01-02T03:04:06Z';
const stream = 'operational';
const account = 'example';
const context = { account, delivery: 'b'.repeat(64), role: null, client: null, session: null };
const header = { recordedAt: at, sequence: 0, previous: null };
const common = { stream, occurredAt: null, eventId: 'a'.repeat(64), context };

type Reader = (text: string) => unknown;

function refused(read: Reader, record: object, code: 'invalid_document' | 'unsupported_version') {
  assert.throws(
    () => read(JSON.stringify(record)),
    (error) => error instanceof ObserverEventRefusal && error.code === code,
  );
}

function check(read: Reader, valid: object, malformed: object, future: number) {
  assert.deepEqual(read(JSON.stringify(valid)), valid);
  refused(read, malformed, 'invalid_document');
  refused(read, { ...valid, schemaVersion: future }, 'unsupported_version');
}

test('a team entry keeps the pseudonyms but excludes paths and raw sessions', () => {
  const entries = [
    { schemaVersion: 1, event: { ...common, kind: 'gap', payload: gap.payload } },
    { schemaVersion: 2, event: { ...common, kind: 'timing', payload: { gap: 'ci_unavailable' } } },
  ];
  for (const { schemaVersion, event } of entries) {
    const entry = { ...header, schemaVersion, event };
    const withContext = (extra: object) => ({
      ...entry,
      event: { ...event, context: { ...context, ...extra } },
    });
    check(readTeamEntry, entry, withContext({ path: 'private.txt' }), 3);
    refused(readTeamEntry, withContext({ session: 'raw-session' }), 'invalid_document');
  }
});

test('a team report rejects free text and distinguishes missing timing from an unknown version', () => {
  const sample = {
    stream,
    observedAt: at,
    people: [],
    gaps: [],
    team: { state: 'unknown', deliveries: 0, total: null, perDelivery: null },
  };
  const missing = { seconds: null, covered: 0, expected: null, gap: 'missing_time' };
  const timing = {
    deliveries: [],
    totals: {
      review: missing,
      review_wait: missing,
      queue: missing,
      gate: missing,
      group_ci: missing,
    },
  };
  for (const report of [
    { ...sample, schemaVersion: 1 },
    { ...sample, schemaVersion: 2, timing },
  ]) {
    check(readTeamReport, report, { ...report, note: 'private text' }, 3);
  }
  refused(readTeamReport, { ...sample, schemaVersion: 2 }, 'invalid_document');
});

const activity = {
  schemaVersion: 5,
  kind: 'delivery_activity',
  eventId: 'c'.repeat(64),
  occurredAt: at,
  observedAt: at,
  stream,
  source: {
    adapter: 'architect-window',
    adapterVersion: 1,
    formatVersion: '1',
    clientVersion: null,
  },
  context: { delivery: 'TOY.1' },
  payload: { action: 'review', record: 'd'.repeat(64) },
};

for (const [version, observation, readEvent, readEntry] of [
  [4, gap, readObserverEventV4, readJournalEntryV4],
  [6, activity, readObserverEventV6, readJournalEntryV6],
] as const) {
  test(`private wrapper ${version} checks both version boundaries and cannot enter the team ref`, () => {
    const event = { schemaVersion: version, context: { account }, observation };
    const extra = { ...event, context: { account, prompt: 'private text' } };
    const future = { ...event, observation: { ...observation, schemaVersion: 99 } };
    check(readEvent, event, extra, 7);
    refused(readEvent, future, 'unsupported_version');

    const entry = { ...header, schemaVersion: version, event };
    for (const read of [readEntry, readPrivateJournalEntry]) {
      check(read, entry, { ...entry, event: extra }, 7);
      refused(read, { ...entry, event: future }, 'unsupported_version');
    }
    refused(readTeamEntry, entry, 'unsupported_version');
  });
}
