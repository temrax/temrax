import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ObserverEventRefusal,
  parseObserverEvent,
  parseJournalEntry,
  readObserverEvent,
  readJournalEntry,
} from '@temrax/schema/observer-event';

const json = JSON.stringify;
const v1 = (kind: string) =>
  JSON.parse(
    readFileSync(
      new URL('./fixtures/observer-event-v1/' + kind + '.json', import.meta.url),
      'utf8',
    ),
  );
const time = '2030-01-01T00:00:00Z';
const digest = 'a'.repeat(64);
const commit = 'b'.repeat(40);
const envelope = {
  schemaVersion: 2,
  eventId: digest,
  occurredAt: null,
  observedAt: time,
  stream: 'operational',
  source: { adapter: 'router-result', adapterVersion: 3, formatVersion: '1', clientVersion: null },
  context: { client: 'router' },
};
const review = {
  ...envelope,
  kind: 'review_outcome',
  payload: {
    operation: 'review',
    status: 'finished',
    result: digest,
    verdict: 'approve',
    findings: { blocker: 0, major: 0, minor: 0 },
    round: null,
    binding: null,
    record: null,
    profile: null,
    roleState: null,
  },
};
const entry = (event: object) => ({
  schemaVersion: 2,
  sequence: 0,
  recordedAt: time,
  previous: null,
  event,
});

function refused(event: object) {
  assert.throws(() => readObserverEvent(json(event)), { code: 'invalid_document' });
  assert.throws(() => readJournalEntry(json(entry(event))), { code: 'invalid_document' });
}

test('a router outcome may come from version 3 but never from work or an unknown format', () => {
  const from = (formatVersion: string) => ({
    ...review,
    source: { ...review.source, formatVersion },
  });
  assert.deepEqual(readObserverEvent(json(from('3'))), from('3'));
  assert.deepEqual(readJournalEntry(json(entry(from('3')))), entry(from('3')));
  refused(from('2'));
  refused(from('4'));
  refused({ ...from('3'), context: { client: 'other' } });
});

test('version 1 remains frozen and its readers signal an unknown-version gap on version 2', () => {
  const bytes = readFileSync(new URL('../observer-event-v1.schema.json', import.meta.url));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'ce4710f96db7fd06572332112cf022142ad26fe53327c87663f61f25e0751938',
  );
  assert.deepEqual(readObserverEvent(json(review)), review);
  assert.deepEqual(readJournalEntry(json(entry(review))), entry(review));
  for (const [reader, line] of [
    [parseObserverEvent, json(review)],
    [parseJournalEntry, json(entry(review))],
  ] as const) {
    assert.throws(
      () => reader(line),
      (error) => error instanceof ObserverEventRefusal && error.code === 'unsupported_version',
    );
  }
  for (const [event, schemaVersion] of [
    [review, 1],
    [v1('usage'), 2],
  ] as const)
    assert.throws(() => readJournalEntry(json({ ...entry(event), schemaVersion })), {
      code: 'invalid_document',
    });
});

test('versions and counts are judged by the exact tokens, including the nested version', () => {
  const text = json(review);
  assert.deepEqual(
    readObserverEvent(text.replace('"schemaVersion":2', '"schemaVersion":20e-1')),
    review,
  );
  assert.throws(() => readObserverEvent(text.replace('"minor":0', '"minor":1.00000000000000001')), {
    code: 'invalid_document',
  });
  assert.throws(
    () =>
      readObserverEvent(text.replace('"schemaVersion":2', '"schemaVersion":2.00000000000000001')),
    { code: 'invalid_document' },
  );
  assert.throws(() => readJournalEntry(json(entry({ ...review, schemaVersion: 4 }))), {
    code: 'unsupported_version',
  });
  assert.throws(
    () => readObserverEvent(text.replace('"round":null', '"round":null,"round":null')),
    { code: 'invalid_document' },
  );
  assert.throws(() => readObserverEvent(text + ' '.repeat(65536)), { code: 'invalid_document' });
  assert.throws(
    () =>
      readObserverEvent(
        json({
          ...review,
          source: { ...review.source, clientVersion: ['sk', 'invented'.repeat(5)].join('-') },
        }),
      ),
    { code: 'secret_value' },
  );
});

test('claim 8: a verdict and findings belong together and only to a finished review', () => {
  for (const operation of ['review', 'qa', 'role']) {
    for (const status of ['finished', 'blocked']) {
      for (const verdict of [null, 'approve', 'request_changes']) {
        for (const findings of [null, review.payload.findings]) {
          const line = {
            ...review,
            payload: { ...review.payload, operation, status, verdict, findings },
          };
          const needed = operation === 'review' && status === 'finished';
          if ((verdict !== null) === needed && (findings !== null) === needed)
            assert.deepEqual(readJournalEntry(json(entry(line))).event, line);
          else refused(line);
        }
      }
    }
  }
});

test('an assignment can finish with a blocked role state and no review verdict', () => {
  const binding = { repository: digest, pullRequest: 1, base: commit, head: commit };
  const profile = {
    id: 'example',
    provider: 'example',
    model: 'example-1',
    family: 'example',
    effort: 'low',
  };
  const payload = {
    ...review.payload,
    operation: 'qa',
    record: digest,
    binding,
    profile,
    round: 1,
    roleState: 'blocked',
    verdict: null,
    findings: null,
  };
  const role = {
    ...review,
    source: { ...review.source, adapter: 'role-result' },
    context: { delivery: 'TOY.1', role: 'qa' },
    payload,
  };
  assert.deepEqual(readObserverEvent(json(role)), role);
  for (const fields of [
    { round: 0 },
    { round: null },
    { record: null },
    { profile: null },
    { roleState: null },
    { status: 'blocked' },
    { binding: { ...binding, head: digest } },
    { profile: { ...profile, model: 'has/a/path' } },
  ])
    refused({ ...role, payload: { ...payload, ...fields } });
  refused({ ...role, context: { ...role.context, cut: 'plan' } });
  refused({ ...role, source: { ...role.source, adapter: 'review-verdict' } });
});

test('claim 8: a fresh receipt needs its timestamp and no original record', () => {
  const payload = {
    run: digest,
    candidate: commit,
    record: digest,
    step: digest,
    class: 'build',
    origin: 'fresh',
    outcome: 'failed',
    attempt: 2,
    original: null,
  };
  const event = {
    ...envelope,
    kind: 'verification_step',
    occurredAt: time,
    source: { ...envelope.source, adapter: 'verify-step' },
    context: { delivery: 'TOY.1', client: 'verify' },
    payload,
  };
  assert.deepEqual(readObserverEvent(json(event)), event);
  refused({ ...event, occurredAt: null });
  refused({ ...event, payload: { ...payload, original: digest } });
  refused({ ...event, payload: { ...payload, step: 'raw-step' } });
  refused({ ...event, source: { ...event.source, clientVersion: '1' } });
});

test('unchanged kinds keep their closed payloads and free text policy in both versions', () => {
  for (const kind of [
    'intervention',
    'time_span',
    'cost',
    'gap',
    'spec_run',
    'amendment',
    'delivery_cut',
  ]) {
    const original = v1(kind);
    const event = {
      ...original,
      schemaVersion: 2,
      source: { ...original.source, clientVersion: null },
    };
    assert.deepEqual(readObserverEvent(json(original)), original);
    assert.deepEqual(readObserverEvent(json(event)), event);
    refused({ ...event, payload: { ...event.payload, extra: 1 } });
    if (kind === 'intervention' || kind === 'amendment') {
      const noted = { ...event, payload: { ...event.payload, note: 'toy note' } };
      assert.throws(() => readObserverEvent(json(noted)), { code: 'free_text_refused' });
      assert.deepEqual(readJournalEntry(json(entry(noted)), { freeText: true }).event, noted);
    }
  }
});
