import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  readJournalEntryV4,
  readObserverEventV4,
  readTeamEntry,
  readTeamReport,
  type TeamEvent,
} from '@temrax/schema/observer-event';
import { defaultPredicate, streamLayout } from '../src/index.ts';
import { admitFact } from '../src/team-facts.ts';
import { teamRef } from '../src/git-ref-destination.ts';
import { teamJournal } from '../src/team-journal.ts';
import { teamReport } from '../src/team-report.ts';
import { git, intervention, settings, world } from './support/world.ts';

const stream = 'operational';
const at = '2030-01-01T00:00:00Z';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const deliveryId = (id: string) => hash(JSON.stringify(['team', 'delivery', id]));
const tokens = { input: 5, cachedInput: null, cacheWrite: null, output: 2, reasoning: null };
const context = {
  account: 'First',
  delivery: deliveryId('one'),
  role: hash('role'),
  client: null,
  session: null,
};
const event = {
  context,
  occurredAt: at,
  stream,
  eventId: hash('first-one'),
  kind: 'usage',
  payload: {
    tokens,
    method: 'exact',
    minNano: '2000000000',
    maxNano: '2000000000',
    superseded: false,
  },
} as const;
const envelope = { schemaVersion: 1, sequence: 0, recordedAt: at, previous: null, event };
const scopeAt = (mergedAt: string) =>
  ({
    observedAt: at,
    stream,
    predicate: defaultPredicate,
    deliveries: ['one', 'two'].map((delivery) => ({
      delivery,
      merges: [
        { delivery, commit: 'a'.repeat(40), tree: 'b'.repeat(40), mergedAt, pullRequest: 1 },
      ],
    })),
  }) as const;

test('the private envelope binds the exact older reading and never substitutes a missing account', () => {
  const observation = intervention({ note: 'private note' });
  const wrapped = { schemaVersion: 4, context: { account: 'First' }, observation };
  const entry = { ...envelope, schemaVersion: 4, event: wrapped };
  const text = JSON.stringify(entry);
  assert.deepEqual(readJournalEntryV4(text, { freeText: true }), entry);
  assert.throws(() => readJournalEntryV4(text));
  assert.throws(() => readTeamEntry(text));
  assert.throws(() => readObserverEventV4(JSON.stringify({ ...wrapped, context: {} })));
  for (const bad of [
    text.replace('"schemaVersion":1', '"schemaVersion":1.00000000000000001'),
    text.replace('"schemaVersion":1', '"schemaVersion":7'),
    text.replace('"count":2', '"count":2.00000000000000001'),
    text.replace('"account":', '"account":"Second","account":'),
  ])
    assert.throws(() => readJournalEntryV4(bad, { freeText: true }));
});

test('only a personal account can select a team ref', (t) => {
  const layout = streamLayout(world(t, { repository: false }), settings(), stream);
  assert.equal(
    teamRef(layout, 'First.2'),
    'refs/temrax/observation/operational/team/person-first.2',
  );
  for (const value of [
    '',
    ' a',
    'a..b',
    'a.LOCK',
    'a.',
    'a/b',
    'a[b]',
    'example-app[bot]',
    'a[bot]x',
    'a\n',
    'A'.repeat(101),
  ])
    assert.throws(() => teamRef(layout, value));
});

// The oracle compares written fields to hand-built objects. It uses neither a
// production validator nor its schema to decide what should have been accepted.
const note = 'private free text';
const future = { ...event, payload: { ...event.payload, tokens: { ...tokens, future: 7 } } };
const withNote = { ...event, context: { ...context, note } };
function privacyOracle(write: (candidate: typeof event) => unknown) {
  assert.deepEqual(write(event), event);
  for (const bad of [future, withNote]) {
    const actual = write(bad) as TeamEvent;
    assert.deepEqual(actual, {
      eventId: actual.eventId,
      kind: 'gap',
      stream,
      occurredAt: null,
      context: { account: 'First', delivery: null, client: null, session: null, role: null },
      payload: { dimension: 'source', reason: 'invalid_record', records: 1 },
    });
    assert.match(actual.eventId, /^[a-f0-9]{64}$/u);
  }
}

test('closed team fields catch an unknown member, a note and two in-memory writer mutations', () => {
  const write = (item: typeof event) => admitFact(JSON.stringify(item), 'First', stream, at);
  privacyOracle(write);
  assert.throws(
    () => privacyOracle((item) => ('note' in item.context ? write(item) : item)),
    assert.AssertionError,
  );
  assert.throws(
    () => privacyOracle((item) => ('note' in item.context ? item : write(item))),
    assert.AssertionError,
  );
  const line = JSON.stringify(envelope);
  assert.deepEqual(readTeamEntry(line), envelope);
  for (const bad of [
    line.replace('"schemaVersion":1', '"schemaVersion":2'),
    line.replace('"method":', '"extra":null,"method":'),
    line.replace('"input":5', '"input":5.00000000000000001'),
    line.replace('2000000000', '3000000000'),
    line.replace('"session":null', '"session":"raw-session"'),
  ])
    assert.throws(() => readTeamEntry(bad));
});

const exact = (total: string, deliveries: number, perDelivery: string) => ({
  state: 'known',
  deliveries,
  total: { minUsd: total, maxUsd: total },
  perDelivery: { minUsd: perDelivery, maxUsd: perDelivery },
});

test('two journal refs share the predicate and one denominator per delivery, with a missing-person twin', async (t) => {
  const root = world(t);
  const layout = streamLayout(root, settings(), stream);
  const verifiedAt = '2029-12-31T23:59:59.999Z';
  const facts = ['one', 'two'].flatMap((delivery) => {
    const base = {
      context: { ...context, delivery: deliveryId(delivery) },
      stream,
      occurredAt: at,
    };
    return [
      {
        ...base,
        kind: 'review_outcome',
        eventId: hash(delivery + '-review'),
        payload: {
          origin: 'router',
          result: hash(delivery),
          assignment: null,
          round: null,
          approved: true,
        },
      },
      {
        ...base,
        occurredAt: verifiedAt,
        kind: 'verification_outcome',
        eventId: hash(delivery + '-run'),
        payload: { status: 'passed', complete: true, gateValid: true },
      },
    ];
  });
  const other = {
    ...event,
    context: { ...context, delivery: deliveryId('two') },
    eventId: hash('first-two'),
    payload: { ...event.payload, minNano: '4000000000', maxNano: '4000000000' },
  };
  const second = {
    ...event,
    context: { ...context, account: 'Second' },
    eventId: hash('second-one'),
    payload: { ...event.payload, minNano: '5000000000', maxNano: '5000000000' },
  };
  const first = [event, other, ...facts].map((item) => JSON.stringify(item));
  await teamJournal(layout, at, 'First', [], first);
  const journal = await teamJournal(layout, at, 'Second', [], [JSON.stringify(second)]);
  // Shared outcomes carry no decision. Only an earlier second establishes the order.
  assert.deepEqual(teamReport(journal, scopeAt(verifiedAt)).team, {
    state: 'unknown',
    deliveries: 0,
    total: null,
    perDelivery: null,
  });
  const scope = scopeAt(at);
  const report = teamReport(journal, scope);
  assert.deepEqual(report.team, exact('11.000000000', 2, '5.500000000'));
  assert.deepEqual(
    report.people.map((person) => person.figure),
    [exact('6.000000000', 2, '3.000000000'), exact('5.000000000', 1, '5.000000000')],
  );
  assert.deepEqual(readTeamReport(JSON.stringify(report)), report);
  assert.throws(() => readTeamReport(JSON.stringify({ ...report, schemaVersion: 3 })));
  const observed = await teamJournal(
    layout,
    at,
    'First',
    ['third'],
    [...first, JSON.stringify(withNote), JSON.stringify(future)],
  );
  const tip = git(
    root,
    'show',
    'refs/temrax/observation/operational/team/person-first:entries.jsonl',
  );
  assert.doesNotMatch(tip, /private free text|future/u);
  const appended = tip
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line).event);
  assert.deepEqual(
    appended.map((item) => item.kind),
    ['gap', 'gap'],
  );
  const partial = teamReport(observed, scope);
  assert.equal(partial.team.state, 'partial');
  assert.deepEqual(partial.team.total, report.team.total);
  const missing = partial.people.find((row) => row.account === 'third')!;
  const missingOracle = (row: unknown) =>
    assert.deepEqual(row, {
      account: 'third',
      gaps: [{ dimension: 'source', reason: 'missing_source', records: 1 }],
      figure: { state: 'unknown', deliveries: 0, total: null, perDelivery: null },
    });
  missingOracle(missing);
  assert.throws(
    () => missingOracle({ ...missing, figure: exact('0.000000000', 1, '0.000000000') }),
    assert.AssertionError,
  );
  git(root, 'update-ref', 'refs/temrax/observation/operational/team/person-broken', 'HEAD');
  const replay = await teamJournal(layout, at, null, [], []);
  const broken = teamReport(replay, scope).people.find((row) => row.account === 'broken')!;
  assert.equal(broken.figure.total, null);
  assert.ok(broken.gaps.length);
  assert.deepEqual(teamReport(replay, scope).team.total, report.team.total);
  assert.equal(replay.people.get('first')?.facts.size, 8);
  assert.equal(replay.people.get('second')?.facts.size, 1);
});
