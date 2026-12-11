// Replay the same two source records through the current writers against the original readings.
// Build the old events from the recorded counters and places, independently of the v2 writers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readJournal } from '@temrax/observer';
import { claudeTranscriptSource, codexRolloutSource, readTelemetryRecord } from '@temrax/telemetry';
import { observation, world } from '../../observer/test/support/world.ts';
import { fixtureText, recordOf } from '../../telemetry/test/support.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const telemetry = {
  stream: 'operational',
  observedAt: '2030-01-03T00:00:00Z',
  context: {},
} as const;
const thread = hash('codex-thread\nexample-thread-1');
const session = hash('claude-session\nexample-session-1');
const rollout = {
  ...telemetry,
  schemaVersion: 1,
  kind: 'usage',
  context: { client: 'codex', session: thread },
  source: { adapter: 'codex-rollout', adapterVersion: 1, formatVersion: '0.171.0-alpha.13.2' },
};
const model = { provider: 'openai', model: 'example-model-b', billing: null };
const original = [
  {
    ...rollout,
    eventId: hash(`codex-rollout\n${thread}\nusage\nusage\n2`),
    occurredAt: '2030-01-02T04:00:05.000Z',
    payload: {
      ...model,
      tokens: { input: 1000, cachedInput: 800, cacheWrite: 0, output: 50, reasoning: 20 },
    },
  },
  {
    ...rollout,
    eventId: hash(`codex-rollout\n${thread}\nusage\nusage\n3`),
    occurredAt: '2030-01-02T04:00:09.000Z',
    payload: {
      ...model,
      tokens: { input: 1500, cachedInput: 1000, cacheWrite: 0, output: 40, reasoning: 10 },
    },
  },
  {
    ...telemetry,
    schemaVersion: 1,
    kind: 'usage',
    context: { client: 'claude-code', session },
    source: { adapter: 'claude-transcript', adapterVersion: 1, formatVersion: '2.1.334' },
    eventId: hash(`claude-transcript\n${session}\nusage\nmessage\nexample-message-1`),
    occurredAt: '2030-01-02T03:00:05.000Z',
    payload: {
      provider: 'anthropic',
      model: 'example-model-a',
      billing: null,
      tokens: { input: 3210, cachedInput: 3000, cacheWrite: 200, output: 40, reasoning: 15 },
    },
  },
];

test('replaying a rollout and transcript from version 1 adds neither gaps nor usage', async (t) => {
  const observer = observation(world(t, { repository: false }));
  for (const event of original) assert.equal(observer.emit(event).status, 'written');
  assert.equal((await observer.collect()).appended, 3);
  const before = await readJournal(observer.destination);

  const rows = fixtureText('codex-rollout-0.171.0.jsonl').split('\n');
  const counts = [rows[0], rows[1], rows[5], rows[9]]
    .join('\n')
    .replace('"model_context_window":1000000', '"model_context_window":0');
  const copies = fixtureText('claude-transcript-2.1.334.jsonl')
    .split('\n')
    .slice(1, 3)
    .map((line, index) => {
      const copy = JSON.parse(line);
      copy.effort = index === 0 ? 'High' : 'low';
      copy.message.usage.cache_creation.ephemeral_5m_input_tokens = 1;
      return JSON.stringify(copy);
    });
  const reread = [
    ...readTelemetryRecord(codexRolloutSource, recordOf(counts + '\n'), telemetry),
    ...readTelemetryRecord(claudeTranscriptSource, recordOf(copies.join('\n') + '\n'), telemetry),
  ];
  for (const line of reread) {
    const event = JSON.parse(line);
    assert.equal(event.schemaVersion, 2);
    assert.equal(observer.emit(event).status, 'written');
  }
  const result = await observer.collect();
  assert.deepEqual(
    [result.status, result.duplicates, result.refused, result.appended],
    ['collected', 3, 0, 0],
  );
  assert.deepEqual(await readJournal(observer.destination), before);
});
