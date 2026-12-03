// The Codex rollout source against its recorded example: usage as differences of cumulative
// totals, turn time spans, claim 8 and claim 13 (an unknown client version, an unproven baseline
// and a response without totals are gaps, never zero).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { codexRolloutSource, readTelemetryRecord } from '../src/index.ts';
import { eventsOf, fixtureText, gapsOf, kindsOf, recordOf, telemetry } from './support.ts';

const name = 'codex-rollout-0.171.0.jsonl';
const version = '0.171.0-alpha.13.2';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const thread = sha256('codex-thread\nexample-thread-1');
const unattributed = {
  ...telemetry,
  context: { delivery: 'example-delivery-7', role: 'implement' },
};
const read = (text: string) =>
  readTelemetryRecord(codexRolloutSource, recordOf(text), unattributed);
const rows = () =>
  fixtureText(name)
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const textOf = (lines: object[]) => lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
const gap = (
  dimension: string,
  reason: string,
  records = 1,
  formatVersion: string | null = version,
) => ({
  dimension,
  reason,
  records,
  formatVersion,
});
const tokens = (event: { payload: unknown }) => (event.payload as { tokens: unknown }).tokens;

test('the recorded example gives each response once and the turn as a span', () => {
  const events = eventsOf(read(fixtureText(name)));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['time_span', 'usage', 'usage', 'time_span'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'codex-rollout',
      adapterVersion: 1,
      formatVersion: version,
    });
    assert.deepEqual(event.context, {
      delivery: 'example-delivery-7',
      role: 'implement',
      session: thread,
      client: 'codex',
    });
  }
  const [start, first, second, end] = events;
  assert.deepEqual(tokens(first!), {
    input: 1000,
    cachedInput: 800,
    cacheWrite: 0,
    output: 50,
    reasoning: 20,
  });
  assert.deepEqual(tokens(second!), {
    input: 1500,
    cachedInput: 1000,
    cacheWrite: 0,
    output: 40,
    reasoning: 10,
  });
  assert.equal((first!.payload as { model: string }).model, 'example-model-b');
  assert.deepEqual(
    [first!.occurredAt, second!.occurredAt],
    ['2030-01-02T04:00:05.000Z', '2030-01-02T04:00:09.000Z'],
  );
  const span = sha256(['codex-turn', 'example-thread-1', 'example-turn-1'].join('\n'));
  assert.deepEqual(
    [start!.payload, start!.occurredAt, end!.payload, end!.occurredAt],
    [
      { span, edge: 'start', phase: 'turn', activity: 'work', waitReason: null },
      '2030-01-02T04:00:01.000Z',
      { span, edge: 'end', phase: 'turn', activity: 'work', waitReason: null },
      '2030-01-02T04:00:10.000Z',
    ],
  );
});

test('claim 8 and 13: an unknown client version or a missing session start is a gap', () => {
  const unknown = rows();
  unknown[0].payload.cli_version = '0.999.0';
  assert.deepEqual(gapsOf(read(textOf(unknown))), [
    gap('source', 'unknown_format_version', 1, '0.999.0'),
  ]);
  assert.deepEqual(gapsOf(read(textOf(rows().slice(1)))), [
    gap('source', 'unknown_format_version', 1, null),
  ]);
  const anonymous = rows();
  delete anonymous[0].payload.id;
  assert.deepEqual(gapsOf(read(textOf(anonymous))), [gap('source', 'invalid_record')]);
});

test('claim 13: a total that starts above its last response is an unproven baseline, never zero', () => {
  // A resumed thread: its first total holds earlier responses beside the last one.
  const resumed = rows();
  resumed[5].payload.info.last_token_usage = {
    ...resumed[5].payload.info.last_token_usage,
    input_tokens: 400,
  };
  const lines = read(textOf(resumed));
  assert.deepEqual(gapsOf(lines), [gap('usage', 'missing_usage')]);
  assert.deepEqual(tokens(eventsOf(lines).filter((event) => event.kind === 'usage')[0]!), {
    input: 1500,
    cachedInput: 1000,
    cacheWrite: 0,
    output: 40,
    reasoning: 10,
  });
});

test('a decreasing total, an unreadable counter or reasoning outside the output is a gap', () => {
  for (const change of [
    (info: any) => (info.total_token_usage = { ...info.total_token_usage, output_tokens: 10 }),
    (info: any) => (info.total_token_usage = { ...info.total_token_usage, input_tokens: -1 }),
    (info: any) => delete info.total_token_usage.output_tokens,
    (info: any) => (info.last_usage_includes_reasoning = false),
  ]) {
    const broken = rows();
    change(broken[9].payload.info);
    const lines = read(textOf(broken));
    assert.deepEqual(gapsOf(lines), [gap('usage', 'invalid_record')]);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
  }
  const rounded = fixtureText(name).replace(
    '"output_tokens":90',
    '"output_tokens":89.99999999999999999',
  );
  assert.deepEqual(gapsOf(read(rounded)), [gap('usage', 'invalid_record')]);
});

test('usage before any model and per-response records without totals are gaps', () => {
  const modelless = rows().filter((line) => line.type !== 'turn_context');
  assert.deepEqual(gapsOf(read(textOf(modelless))), [
    gap('usage', 'invalid_record'),
    gap('usage', 'invalid_record'),
  ]);
  const recordsOnly = rows().filter((line) => line.payload?.type !== 'token_count');
  const lines = read(textOf(recordsOnly));
  assert.deepEqual(gapsOf(lines), [gap('usage', 'missing_usage')]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 0);
});

test('unreadable lines are counted and a growing rollout keeps its event ids', () => {
  const lines = read(`${fixtureText(name)}not json\n{"type":"event_msg"`);
  assert.deepEqual(gapsOf(lines), [gap('source', 'invalid_record', 2)]);
  const early = eventsOf(read(textOf(rows().slice(0, 6)))).map((event) => event.eventId);
  const later = eventsOf(read(fixtureText(name))).map((event) => event.eventId);
  assert.deepEqual(later.slice(0, 2), early);
  const turnWithoutId = rows();
  delete turnWithoutId[2].payload.turn_id;
  assert.deepEqual(gapsOf(read(textOf(turnWithoutId))), [gap('time', 'missing_time')]);
});
