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
    (event) =>
      !(event.kind === 'gap' && ['usage', 'cost'].includes(event.payload.dimension)) &&
      !(event.kind === 'time_span' && event.payload.phase === 'turn'),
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
        adapterVersion: 3,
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
    { example_member: 1 },
    { step_index: 'four' },
  ])
    assert.deepEqual(facts({ ...step, ...change }), [gap('usage', 'invalid_record')]);
  // Without its time the answer is no usage, and the turn it stands in has no end there.
  assert.deepEqual(facts({ ...step, created_at: 'yesterday' }), [
    gap('usage', 'invalid_record'),
    gap('time', 'missing_time'),
  ]);
  assert.deepEqual(facts(step, { ...step, output_tokens: 41 }), [gap('usage', 'invalid_record')]);
  const { model: _, thinking, ...counted } = step;
  assert.deepEqual(facts({ ...counted, type: 'CHECKPOINT', source: 'SYSTEM' }), [
    gap('cost', 'missing_cost'),
  ]);
});

test('a turn lasts from the prompt to the answer without a call, and the owner is waited for until the next', () => {
  const at = (second: number) => `2030-01-02T01:02:${String(second).padStart(2, '0')}Z`;
  const answers = { input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 };
  const model = { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-helium-high' };
  const { media, content, truncated_fields, ...bare } = input;
  const step = (step_index: number, second: number, fields: object) => ({
    ...{ ...bare, step_index, created_at: at(second) },
    ...fields,
  });
  const prompt = (index: number, second: number) => step(index, second, {});
  const call = (index: number, second: number, name = 'run_command') =>
    step(index, second, { ...model, ...answers, tool_calls: [{ name, args: {} }] });
  const answer = (index: number, second: number) => step(index, second, { ...model, ...answers });
  const message = (index: number, second: number) =>
    step(index, second, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM' });
  const spans = (...steps: object[]) => {
    const edges = readAll(...steps).filter(
      (event) => event.kind === 'time_span' && event.payload.phase === 'turn',
    );
    const found = Map.groupBy(edges, (event) => event.kind === 'time_span' && event.payload.span);
    return [...found.values()].map(([start, end]) => {
      assert.ok(start?.kind === 'time_span' && (!end || end.kind === 'time_span'));
      return [start.payload.waitReason, start.occurredAt, end?.occurredAt ?? null];
    });
  };
  // A task in the background ends at 20 and the client goes on by itself: nobody was waited for.
  const steps = [
    prompt(0, 1),
    call(1, 3),
    answer(2, 9),
    message(3, 20),
    call(4, 21),
    answer(5, 30),
  ];
  const own = [
    [null, at(1), at(9)],
    [null, at(20), at(30)],
  ];
  assert.deepEqual(spans(...steps), own);
  // The next prompt ends the wait. The turn that it begins has no end yet.
  assert.deepEqual(spans(...steps, prompt(6, 45), call(7, 46)), [
    ...own,
    ['owner', at(30), at(45)],
    [null, at(45), null],
  ]);
  // A turn that was broken off ends with its last step, and nothing says who waited after it.
  assert.deepEqual(spans(prompt(0, 1), call(1, 5), prompt(2, 40), answer(3, 42)), [
    [null, at(1), at(5)],
    [null, at(40), at(42)],
  ]);
  // An answer that was cancelled ends its turn. The message at the next opening does not go on with it.
  const cancelled = step(2, 6, { ...model, status: 'CANCELED' });
  assert.deepEqual(spans(prompt(0, 1), call(1, 5), cancelled, message(3, 50), answer(4, 52)), [
    [null, at(1), at(6)],
    [null, at(50), at(52)],
  ]);
  assert.deepEqual(spans(prompt(0, 1), cancelled, prompt(3, 50)), [
    [null, at(1), at(6)],
    [null, at(50), null],
  ]);
  // Nor does it when the client was closed in the middle of a turn, which leaves no answer at all.
  assert.deepEqual(spans(prompt(0, 1), call(1, 5), message(2, 50), call(3, 51), answer(4, 55)), [
    [null, at(1), at(5)],
    [null, at(50), at(55)],
  ]);
  // Copies in any order are one step. Without a time, or with two, a step is a gap and its turn stays.
  assert.deepEqual(spans(...steps.toReversed(), ...steps), own);
  const timeless = (item: object) => ({ ...item, created_at: undefined });
  const gapsOf = (...items: object[]) =>
    readAll(...items).filter((event) => event.kind === 'gap' && event.payload.dimension === 'time')
      .length;
  for (const doubt of [[timeless(answer(2, 9))], [answer(2, 9), answer(2, 8)]]) {
    const items = [prompt(0, 1), call(1, 5), ...doubt, prompt(3, 40), answer(4, 42)];
    assert.deepEqual(spans(...items), [
      [null, at(1), at(5)],
      [null, at(40), at(42)],
    ]);
    assert.equal(gapsOf(...items), 1);
  }
  const middle = [prompt(0, 1), timeless(call(1, 5)), answer(2, 9)];
  assert.deepEqual([spans(...middle), gapsOf(...middle)], [[[null, at(1), at(9)]], 1]);
  assert.deepEqual(spans(timeless(prompt(0, 1)), call(1, 5), answer(2, 9)), [[null, at(5), at(9)]]);
  assert.equal(gapsOf(...steps), 0);
});

test('the call of a helper leaves a gap, because its answers stand in another file', () => {
  const step = { ...reply, model: 'gemini-helium-high' };
  const counts = { input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 };
  const gaps = (name: string) =>
    readAll({ ...step, ...counts, media: undefined, tool_calls: [{ name, args: {} }] }).filter(
      (event) => event.kind === 'gap',
    );
  assert.deepEqual(gaps('run_command'), []);
  const [gap, ...others] = gaps('invoke_subagent');
  assert.deepEqual(gap?.payload, { dimension: 'usage', reason: 'missing_usage', records: 1 });
  assert.deepEqual(others, []);
});
