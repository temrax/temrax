// The Claude Code transcript source against its recorded example: one usage per model call,
// claim 8 at the line and record level, claim 13 (an unknown client version and a model call
// without usage are gaps, never zero).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TelemetryContext } from '@temrax/core/observation';
import { claudeTranscriptSource, readTelemetryRecord } from '../src/index.ts';
import { eventsOf, fixtureText, gapsOf, kindsOf, recordOf, telemetry } from './support.ts';

const name = 'claude-transcript-2.1.334.jsonl';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const session = sha256('claude-session\nexample-session-1');
const unattributed = { ...telemetry, context: { delivery: 'example-delivery-7' } };
const read = (text: string, context: TelemetryContext = unattributed) =>
  readTelemetryRecord(claudeTranscriptSource, recordOf(text), context);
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
  formatVersion: string | null = '2.1.334',
) => ({
  dimension,
  reason,
  records,
  formatVersion,
});

test('the recorded example gives one usage per model call in the neutral token form', () => {
  const events = eventsOf(read(fixtureText(name)));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['usage', 'usage'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'claude-transcript',
      adapterVersion: 1,
      formatVersion: '2.1.334',
    });
    assert.deepEqual(event.context, {
      delivery: 'example-delivery-7',
      session,
      client: 'claude-code',
    });
  }
  assert.deepEqual(
    events.map((event) => [event.occurredAt, event.payload]),
    [
      [
        '2030-01-02T03:00:05.000Z',
        {
          provider: 'anthropic',
          model: 'example-model-a',
          billing: null,
          tokens: { input: 3210, cachedInput: 3000, cacheWrite: 200, output: 40, reasoning: 15 },
        },
      ],
      [
        '2030-01-02T03:00:20.000Z',
        {
          provider: 'anthropic',
          model: 'example-model-a',
          billing: null,
          tokens: { input: 3215, cachedInput: 3210, cacheWrite: 0, output: 60, reasoning: null },
        },
      ],
    ],
  );
});

test('a growing transcript keeps its event ids; a caller session is kept', () => {
  const lines = rows();
  const early = eventsOf(read(textOf(lines.slice(0, 3)))).map((event) => event.eventId);
  const later = eventsOf(read(textOf(lines))).map((event) => event.eventId);
  assert.equal(early.length, 1);
  assert.equal(later[0], early[0]);
  const named = eventsOf(read(fixtureText(name), telemetry));
  assert.deepEqual(
    named.map((event) => [event.kind, event.context.session]),
    [
      ['usage', telemetry.context.session],
      ['usage', telemetry.context.session],
    ],
  );
});

test('a line above the line bound is a counted gap; the record is read on', () => {
  const long = JSON.stringify({
    type: 'user',
    sessionId: 'example-session-1',
    version: '2.1.334',
    message: { content: 'x'.repeat(8 * 1024 * 1024) },
  });
  const lines = read(`${long}\n${fixtureText(name)}`);
  assert.deepEqual(kindsOf(lines), ['gap', 'usage', 'usage']);
  assert.deepEqual(gapsOf(lines), [gap('source', 'invalid_record')]);
});

test('claim 8: unreadable lines and an unfinished last line are counted gaps; the rest is read', () => {
  const text = fixtureText(name);
  const lines = read(`${text}{"type":"assistant"\n[1]\n{"type":"system"`);
  assert.deepEqual(kindsOf(lines), ['gap', 'gap', 'usage', 'usage']);
  assert.deepEqual(gapsOf(lines), [
    gap('source', 'invalid_record', 2),
    gap('source', 'invalid_record'),
  ]);
  // Two sessions in one transcript are no transcript of one session.
  const mixed = rows();
  mixed[4].sessionId = 'example-session-2';
  assert.deepEqual(gapsOf(read(textOf(mixed))), [gap('source', 'invalid_record')]);
});

test('claim 8 and 13: an unknown client version is a gap, never a usage', () => {
  const unknown = rows().map((line) => ({ ...line, version: '2.1.999' }));
  const lines = read(textOf(unknown));
  assert.deepEqual(gapsOf(lines), [gap('source', 'unknown_format_version', 1, '2.1.999')]);
  assert.deepEqual(kindsOf(lines), ['gap']);
  // The newest line decides the record's version; older lines of an unlisted version are a gap.
  const upgraded = rows();
  upgraded[1] = { ...upgraded[1], version: '2.1.999' };
  upgraded[2] = { ...upgraded[2], version: '2.1.999' };
  const mixed = read(textOf(upgraded));
  assert.deepEqual(gapsOf(mixed), [gap('source', 'unknown_format_version', 1)]);
  assert.deepEqual(kindsOf(mixed), ['usage', 'gap']);
  assert.deepEqual(gapsOf(read(textOf(rows().map(({ version, ...line }) => line)))), [
    gap('source', 'unknown_format_version', 1, null),
  ]);
});

test('claim 13: a model call without usage or with an unreadable counter is a gap, never zero', () => {
  const withoutUsage = rows();
  delete withoutUsage[4].message.usage;
  const lines = read(textOf(withoutUsage));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(gapsOf(lines), [gap('usage', 'missing_usage')]);
  for (const change of [
    (usage: any) => (usage.output_tokens = -1),
    (usage: any) => (usage.cache_read_input_tokens = 1.5),
    (usage: any) => delete usage.input_tokens,
    (usage: any) => (usage.iterations = [{ model: 'example-advisor', input_tokens: 1 }]),
  ]) {
    const broken = rows();
    change(broken[4].message.usage);
    assert.deepEqual(gapsOf(read(textOf(broken))), [gap('usage', 'invalid_record')]);
  }
  const text = fixtureText(name).replace(
    '"output_tokens":60',
    '"output_tokens":59.99999999999999999',
  );
  assert.deepEqual(gapsOf(read(text)), [gap('usage', 'invalid_record')]);
});

test('a message written twice with different usage is a gap, not two usages and not one of them', () => {
  const conflicting = rows();
  conflicting[2].message.usage = { ...conflicting[2].message.usage, output_tokens: 41 };
  const lines = read(textOf(conflicting));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(gapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.equal((eventsOf(lines)[0]!.payload as { tokens: { output: number } }).tokens.output, 60);
});

test('a thinking count above the output is not taken as reasoning', () => {
  const lines = rows();
  lines[1].message.usage.output_tokens_details.thinking_tokens = 41;
  lines[2].message.usage.output_tokens_details.thinking_tokens = 41;
  const [usage] = eventsOf(read(textOf(lines)));
  assert.equal((usage!.payload as { tokens: { reasoning: unknown } }).tokens.reasoning, null);
});

test('claim 8: unknown members, a malformed assistant line or a missing line version are gaps', () => {
  const variants: [string, (lines: any[]) => void, object][] = [
    [
      'usage member',
      (lines) => (lines[4].message.usage.example_tokens = 1),
      gap('usage', 'invalid_record'),
    ],
    [
      'nested member',
      (lines) => (lines[4].message.usage.cache_creation.example = 1),
      gap('usage', 'invalid_record'),
    ],
    [
      'iteration member',
      (lines) => (lines[4].message.usage.iterations[0].example = 1),
      gap('usage', 'invalid_record'),
    ],
    [
      'iteration sum',
      (lines) => (lines[4].message.usage.iterations[0].output_tokens = 59),
      gap('usage', 'invalid_record'),
    ],
    ['message member', (lines) => (lines[4].message.example = 1), gap('usage', 'invalid_record')],
    ['line member', (lines) => (lines[4].example = 1), gap('usage', 'invalid_record')],
    ['message id', (lines) => delete lines[4].message.id, gap('source', 'invalid_record')],
    ['line version', (lines) => delete lines[4].version, gap('source', 'unknown_format_version')],
    [
      'service tier',
      (lines) => (lines[4].message.usage.service_tier = 1),
      gap('usage', 'invalid_record'),
    ],
  ];
  for (const [label, change, expected] of variants) {
    const changed = rows();
    change(changed);
    const lines = read(textOf(changed));
    assert.deepEqual(gapsOf(lines), [expected], label);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1, label);
  }
});

test('every copy of a message is judged by its exact tokens; a differing copy is a gap', () => {
  const text = fixtureText(name);
  const at = text.indexOf(
    '"output_tokens":40',
    text.indexOf('example-message-1', text.indexOf('example-message-1') + 1),
  );
  const second = `${text.slice(0, at)}"output_tokens":40.00000000000000001${text.slice(at + '"output_tokens":40'.length)}`;
  const lines = read(second);
  assert.deepEqual(gapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
});

test('an iteration of another model is a gap even when the sums still agree', () => {
  const advised = rows();
  const usage = advised[4].message.usage;
  usage.iterations.push({
    type: 'message',
    model: 'example-advisor',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  });
  assert.deepEqual(gapsOf(read(textOf(advised))), [gap('usage', 'invalid_record')]);
  const same = rows();
  same[4].message.usage.iterations[0].model = 'example-model-a';
  assert.deepEqual(gapsOf(read(textOf(same))), []);
});

test('a refused copy refuses its whole message, even beside a readable copy', () => {
  const broken = rows();
  broken[2].message.usage.output_tokens = 41;
  broken[2].message.usage.iterations[0].output_tokens = 41;
  delete broken[2].message.model;
  const lines = read(textOf(broken));
  assert.deepEqual(gapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.deepEqual(
    eventsOf(lines)
      .filter((event) => event.kind === 'usage')
      .map((event) => (event.payload as { tokens: { output: number } }).tokens.output),
    [60],
  );
  // A message whose copies are all of an unlisted version is one unknown-version gap.
  const upgraded = rows();
  upgraded[4].version = '2.1.999';
  assert.deepEqual(gapsOf(read(textOf(upgraded))), [gap('source', 'unknown_format_version')]);
  // A copy of an unlisted version beside a listed one refuses the message.
  const mixed = rows();
  mixed[2].version = '2.1.999';
  assert.deepEqual(gapsOf(read(textOf(mixed))), [gap('usage', 'invalid_record')]);
});

test('a copy with an invalid time refuses its message, in either order', () => {
  for (const index of [1, 2]) {
    const broken = rows();
    broken[index].timestamp = '2030-02-30T03:00:05.000Z';
    const lines = read(textOf(broken));
    assert.deepEqual(gapsOf(lines), [gap('usage', 'invalid_record')], String(index));
    assert.deepEqual(
      eventsOf(lines)
        .filter((event) => event.kind === 'usage')
        .map((event) => (event.payload as { tokens: { output: number } }).tokens.output),
      [60],
    );
  }
});
