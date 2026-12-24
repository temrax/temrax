// Synthetic recording of one work job. The times, token totals and price are invented.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  readTelemetryRecord,
  routerResultSource,
  workResultBinding,
  workResultSourceFor,
  type WorkTimes,
} from '../src/index.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, observedAt, recordOf } from './support.ts';

const name = 'router-work-result-v2.json';
const text = fixtureText(name);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const { job, binding, conversation } = fixtureObject(name);
const run = sha('work-job\n' + job);
const started = Date.parse('2030-01-02T04:00:00Z');
const times = { job, started, ended: started + 12000 };
const caller = {
  observedAt,
  stream: 'operational' as const,
  context: { delivery: 'TOY.1', role: 'author', run },
};
const read = (value: object | string, clock: WorkTimes | null = times) =>
  readTelemetryRecord(workResultSourceFor(clock), recordOf(value), caller);

test('the version 1 reader gives a valid version 2 work result one unknown-version gap', () => {
  const lines = readTelemetryRecord(routerResultSource, recordOf(text), caller);
  assert.equal(lines.length, 1);
  assert.deepEqual(gapsOf(lines), [
    { dimension: 'source', reason: 'unknown_format_version', records: 1, formatVersion: '2' },
  ]);
});

test('the recorded turn gives author usage, its equivalent, an unknown charge and a closed span', () => {
  assert.deepEqual(workResultBinding(recordOf(text)), {
    job,
    run,
    delivery: 'TOY.1',
    head: binding.head,
    conversation: null,
  });
  const lines = read(text);
  const events = eventsOf(lines);
  assert.deepEqual(
    events.map((event) => event.kind),
    ['usage', 'cost', 'gap', 'time_span', 'time_span'],
  );
  for (const event of events) {
    assert.equal(event.schemaVersion, 2);
    assert.deepEqual(event.context, {
      ...caller.context,
      client: 'router',
      session: sha('codex-thread\n' + conversation),
    });
    assert.equal(event.source.formatVersion, '2');
    assert.equal(event.source.clientVersion, null);
    for (const raw of [job, conversation, binding.head, binding.base])
      assert.ok(!JSON.stringify(event).includes(raw));
  }
  assert.deepEqual(events[0]!.payload, {
    provider: 'openai',
    model: 'example-worker',
    effort: 'high',
    billing: 'subscription',
    tokens: { input: 2500, output: 90, cachedInput: null, cacheWrite: null, reasoning: null },
    contextTokens: null,
    contextWindow: null,
    cacheWriteTiers: null,
  });
  assert.deepEqual(events[1]!.payload, {
    basis: 'api_equivalent',
    amountUsd: 0.0041,
    priceCatalog: 'example-catalog',
  });
  assert.deepEqual(events[2]!.payload, { dimension: 'cost', reason: 'missing_cost', records: 1 });
  assert.deepEqual(
    events.slice(3).map((event) => [event.occurredAt, event.payload]),
    [
      [
        '2030-01-02T04:00:00.000Z',
        { span: run, edge: 'start', activity: 'work', phase: 'turn', waitReason: null },
      ],
      [
        '2030-01-02T04:00:12.000Z',
        { span: run, edge: 'end', activity: 'work', phase: 'turn', waitReason: null },
      ],
    ],
  );
});

test('one job keeps its event IDs across copies and later reads, another job in the same conversation does not', () => {
  const ids = (lines: readonly string[]) => eventsOf(lines).map((event) => event.eventId);
  const original = ids(read(text));
  const again = { ...caller, observedAt: '2030-01-03T00:00:00Z' };
  const copy = fixtureObject(name);
  assert.deepEqual(
    ids(readTelemetryRecord(workResultSourceFor(times), recordOf(copy), again)),
    original,
  );
  copy.job = 'next-job';
  const other = { ...caller, context: { ...caller.context, run: sha('work-job\nnext-job') } };
  const next = readTelemetryRecord(
    workResultSourceFor({ ...times, job: copy.job }),
    recordOf(copy),
    other,
  );
  assert.equal(next.length, original.length);
  assert.ok(ids(next).every((id) => !original.includes(id)));
});

test('an absent or conflicting delivery, an invalid record and an unknown version give only a gap', () => {
  const only = (lines: readonly string[], reason: string) => {
    assert.equal(lines.length, 1);
    assert.equal(gapsOf(lines)[0]?.reason, reason);
  };
  for (const delivery of [undefined, 'TOY.2'])
    only(
      readTelemetryRecord(workResultSourceFor(times), recordOf(text), {
        ...caller,
        context: { run, role: 'author', delivery },
      }),
      'missing_source',
    );
  const invalid = fixtureObject(name);
  delete invalid.binding.delivery;
  only(read(invalid), 'invalid_record');
  only(read({ ...fixtureObject(name), answer: 'example' }), 'invalid_record');
  only(
    read(text.replace('"schemaVersion": 2', '"schemaVersion": 2.0000000000000001')),
    'invalid_record',
  );
  only(read({ ...fixtureObject(name), schemaVersion: 99 }), 'unknown_format_version');
});

test('a channel outside the review mapping and a model without a price keep measured usage', () => {
  const work = fixtureObject(name);
  const attempt = work.attempts[0];
  attempt.priceCatalog = attempt.apiEquivalentCostUsd = null;
  for (const [channel, provider] of [
    ['agy-cli', 'google'],
    ['codex-cli', 'openai'],
  ]) {
    attempt.channel = channel;
    const events = eventsOf(read(work));
    const usage = events[0];
    assert.ok(usage?.kind === 'usage');
    assert.equal(usage.payload.provider, provider);
    assert.equal(usage.payload.tokens.input, 2500);
    assert.equal(usage.payload.tokens.output, 90);
    assert.equal(gapsOf(read(work))[0]!.reason, 'missing_price');
    assert.ok(!events.some((event) => event.kind === 'cost'));
  }
  attempt.channel = 'outside-the-schema';
  assert.equal(gapsOf(read(work))[0]!.reason, 'invalid_record');
  assert.equal(read(work).length, 1);
});

test('missing, reversed or unrelated times leave the usage and cost of a blocked turn intact', () => {
  const work = {
    ...fixtureObject(name),
    status: 'blocked',
    reportState: 'blocked',
    cause: 'commit_refused',
    conversation: null,
  };
  for (const clock of [
    null,
    { ...times, job: 'another' },
    { ...times, ended: started - 1 },
    { ...times, started: NaN },
  ]) {
    const lines = read(work, clock);
    assert.deepEqual(
      eventsOf(lines).map((event) => event.kind),
      ['usage', 'cost', 'gap', 'gap'],
    );
    assert.deepEqual(
      gapsOf(lines).map((gap) => gap.reason),
      ['missing_cost', 'missing_time'],
    );
  }
  const missing = fixtureObject(name);
  missing.attempts[0].usage = missing.attempts[0].apiEquivalentCostUsd = null;
  assert.deepEqual(
    eventsOf(read(missing)).map((event) => event.kind),
    ['gap', 'gap', 'time_span', 'time_span'],
  );
  assert.equal(gapsOf(read(missing))[0]!.reason, 'missing_usage');
});
