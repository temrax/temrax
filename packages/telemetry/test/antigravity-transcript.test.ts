import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { antigravityTranscriptSourceFor, readTelemetryRecord } from '../src/index.ts';
import { eventsOf, observedAt, recordOf } from './support.ts';

const conversation = 'example-conversation-a';
const source = antigravityTranscriptSourceFor(conversation);
const telemetry = { stream: 'operational', observedAt, context: {} } as const;
const input = {
  step_index: 0,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  status: 'DONE',
  created_at: '2030-01-02T01:02:03.123456789Z',
  content: 'Invented prompt',
  truncated_fields: [],
  media: [{ uri: '/example/attachment' }],
};
const reply = { ...input, step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL' };
const record = (...steps: object[]) =>
  recordOf(steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
const readAll = (...steps: object[]) =>
  eventsOf(readTelemetryRecord(source, record(...steps), telemetry));
// The answers have a test of their own at the end.
const read = (...steps: object[]) =>
  readAll(...steps).filter(
    (event) => !(event.kind === 'gap' && ['usage', 'cost'].includes(event.payload.dimension)),
  );
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

test('only the explicit input supplies an instant, even when model steps repeat it', () => {
  const session = hash(`antigravity-conversation\n${conversation}`);
  assert.deepEqual(read(input, reply, reply), [
    {
      schemaVersion: 2,
      kind: 'time_span',
      eventId: hash(`antigravity-transcript\n${session}\ntime_span\ninput\n0`),
      occurredAt: input.created_at,
      observedAt,
      stream: 'operational',
      source: {
        adapter: 'antigravity-transcript',
        adapterVersion: 2,
        formatVersion: 'structure-1',
        clientVersion: null,
      },
      context: { client: 'antigravity', session },
      payload: {
        span: hash(`antigravity-input\n${session}\n0`),
        phase: 'input',
        edge: 'start',
        activity: 'work',
        waitReason: null,
      },
    },
  ]);
  assert.deepEqual(read(reply, reply), []);
});

test('copies keep their identity across line moves and file growth, including step zero', () => {
  const [first] = read(input);
  const copy = { ...input, content: 'Different text' };
  const later = { ...input, step_index: 7 };
  const result = read(reply, copy, input, later);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], first);
  assert.notEqual(result[0]!.eventId, result[1]!.eventId);
  assert.notDeepEqual(result[0]!.payload, result[1]!.payload);
  assert.deepEqual(read(later), result.slice(1));
});

test('one or several simultaneous children of a tool call prove no input or end', () => {
  for (const children of [[{ prompt: 'First' }], [{ prompt: 'First' }, { prompt: 'Second' }]]) {
    const call = {
      ...reply,
      tool_calls: [{ name: 'invoke_subagent', args: { Subagents: children } }],
    };
    assert.deepEqual(read(input, call, { ...call, type: 'GENERIC' }), read(input));
  }
});

test('a missing or invalid clock gives only a time gap and leaves a valid input intact', () => {
  for (const at of [undefined, null, 1234, '2030-02-29T00:00:00Z', '2030-01-01T24:00:00Z', '']) {
    const [gap, valid] = read({ ...input, step_index: 2, created_at: at }, input);
    assert.equal(gap!.kind, 'gap');
    assert.equal(gap!.occurredAt, null);
    assert.deepEqual(gap!.payload, {
      dimension: 'time',
      reason: at == null ? 'missing_time' : 'invalid_record',
      records: 1,
    });
    assert.deepEqual(valid, read(input)[0]);
  }
});

test('two creation times for one step leave the input unknown in either order', () => {
  const conflict = { ...input, created_at: '2030-01-02T01:02:03.123456788Z' };
  const gaps = read(input, conflict, input);
  assert.deepEqual(gaps, read(conflict, input));
  assert.deepEqual(
    gaps.map((event) => event.kind),
    ['gap'],
  );
});

test('trailing zeroes do not change a recorded instant', () => {
  for (const created_at of ['2030-01-02T01:02:03Z', '2030-01-02T01:02:03.1234Z']) {
    const step = { ...input, created_at };
    const copy = {
      ...input,
      created_at: created_at.replace(/Z$/u, created_at.includes('.') ? '00Z' : '.000Z'),
    };
    assert.deepEqual(read(copy, step), read(step));
  }
});

test('a missing conversation or caller attribution cannot open a usage window', () => {
  for (const lines of [
    readTelemetryRecord(antigravityTranscriptSourceFor(''), record(input), telemetry),
    readTelemetryRecord(source, record(input), { ...telemetry, context: { delivery: 'toy' } }),
  ])
    assert.deepEqual(
      eventsOf(lines).map((event) => event.kind),
      ['gap'],
    );
});

test('an unproven source, incomplete step or unknown input member is a counted gap', () => {
  for (const change of [
    { source: 'MODEL' },
    { source: undefined },
    { status: 'CLEARED' },
    { step_index: undefined },
    { content: { text: 'unreadable' } },
    { privateMember: 'private value' },
  ]) {
    const judged: (readonly string[])[] = [];
    const lines = readTelemetryRecord(
      source,
      record({ ...input, ...change }, input),
      telemetry,
      (names) => judged.push(names),
    );
    assert.deepEqual(judged, [['(other)'], []]);
    const [gap, valid] = eventsOf(lines);
    assert.equal(gap!.kind, 'gap');
    assert.deepEqual(gap!.payload, { dimension: 'source', reason: 'invalid_record', records: 1 });
    assert.deepEqual(valid, read(input)[0]);
  }
});

test('the exact index token decides the step, with no rounding or duplicate keys', () => {
  const line = JSON.stringify(input) + '\n';
  for (const token of [
    '-1',
    '-1e-400',
    '0.99999999999999999',
    '9007199254740992',
    '"0"',
    '1,"step_index":0',
  ]) {
    const text = line.replace('"step_index":0', `"step_index":${token}`);
    const events = eventsOf(readTelemetryRecord(source, recordOf(text), telemetry));
    assert.deepEqual(
      events.map((event) => event.kind),
      ['gap'],
    );
  }
});

test('an unfinished tail and invalid UTF-8 give version 2 gaps without a client version', () => {
  for (const broken of [recordOf(input), { bytes: Uint8Array.of(255) }]) {
    const [gap] = eventsOf(readTelemetryRecord(source, broken, telemetry));
    assert.equal(gap!.schemaVersion, 2);
    assert.equal(gap!.source.clientVersion, null);
    assert.equal(gap!.kind, 'gap');
  }
});

test('each answer counts once with its model, effort and every input token', () => {
  const answer = {
    ...reply,
    step_index: 4,
    model: 'gemini-4-neon-high',
    input_tokens: 200,
    cache_read_tokens: 3000,
    output_tokens: 40,
    thinking: 'Invented thought',
  };
  const { content, media, ...step } = answer;
  const facts = (...steps: object[]) =>
    readAll(...steps).map((event) =>
      event.kind === 'usage' && event.schemaVersion === 2
        ? [event.payload.model, event.payload.effort]
        : event.payload,
    );
  const [usage, ...others] = readAll(step, step);
  assert.deepEqual(others, []);
  assert.ok(usage?.kind === 'usage');
  assert.equal(usage.occurredAt, input.created_at);
  assert.deepEqual(usage.payload, {
    provider: 'google',
    model: 'gemini-4-neon',
    billing: null,
    tokens: { input: 3200, cachedInput: 3000, cacheWrite: null, output: 40, reasoning: null },
    effort: 'high',
    contextWindow: null,
    contextTokens: 3200,
    cacheWriteTiers: null,
  });
  assert.deepEqual(facts({ ...step, model: 'claude-opus-5-5-xhigh' }), [
    ['claude-opus-5-5', 'xhigh'],
  ]);
  assert.deepEqual(facts({ ...step, model: 'gemini-helium' }), [['gemini-helium', null]]);

  // Every doubt is one gap and never a zero.
  const gap = (dimension: string, reason: string) => ({ dimension, reason, records: 1 });
  const { input_tokens, cache_read_tokens, output_tokens, model, ...uncounted } = step;
  assert.deepEqual(facts(uncounted), [gap('usage', 'missing_usage')]);
  for (const change of [
    { output_tokens: 1.5 },
    { cache_read_tokens: undefined },
    { model: 'unknown-model-high' },
    { created_at: 'yesterday' },
    { example_member: 1 },
    { step_index: 'four' },
  ])
    assert.deepEqual(facts({ ...step, ...change }), [gap('usage', 'invalid_record')]);
  assert.deepEqual(facts(step, { ...step, output_tokens: 41 }), [gap('usage', 'invalid_record')]);
  const { model: _, thinking, ...counted } = step;
  assert.deepEqual(facts({ ...counted, type: 'CHECKPOINT', source: 'SYSTEM' }), [
    gap('cost', 'missing_cost'),
  ]);
});
