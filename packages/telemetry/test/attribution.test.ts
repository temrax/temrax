// Attribution of session usage to work units over journal entries (REQ-SPEC-013): only the one
// window of the same session that holds the usage time attributes it; nothing is guessed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { attributeUsage } from '../src/index.ts';

const session = 'a'.repeat(64);
const other = 'b'.repeat(64);
let sequence = 0;
const id = (n: number) => n.toString(16).padStart(64, '0');
const entry = (event: object) =>
  JSON.stringify({
    schemaVersion: 1,
    sequence: sequence,
    recordedAt: '2030-01-02T05:00:00Z',
    previous: sequence++ === 0 ? null : 'c'.repeat(64),
    event,
  });
const envelope = (
  n: number,
  kind: string,
  occurredAt: string | null,
  context: object,
  payload: object,
) => ({
  schemaVersion: 1,
  kind,
  eventId: id(n),
  occurredAt,
  observedAt: '2030-01-02T05:00:00Z',
  stream: 'operational',
  source: { adapter: 'example-source', adapterVersion: 1, formatVersion: '1' },
  context,
  payload,
});
const edge = (n: number, at: string, edge: string, context: object, span = 'example-span') =>
  entry(
    envelope(n, 'time_span', at, context, {
      span,
      edge,
      phase: 'implement',
      activity: 'work',
      waitReason: null,
    }),
  );
const usage = (n: number, at: string | null, context: object = { session }) =>
  entry(
    envelope(n, 'usage', at, context, {
      provider: 'example',
      model: 'example-model',
      billing: null,
      tokens: { input: 1, cachedInput: null, cacheWrite: null, output: 1, reasoning: null },
    }),
  );

test("a usage held by exactly one window of its session takes that window's work unit", () => {
  sequence = 0;
  const unit = { delivery: 'example-delivery-1', cut: 'example-cut-1', role: 'implement' };
  const lines = [
    edge(1, '2030-01-02T01:00:00Z', 'start', { session, ...unit }),
    usage(2, '2030-01-02T01:30:00.5Z'),
    edge(3, '2030-01-02T02:00:00Z', 'end', { session, ...unit }),
    usage(4, '2030-01-02T02:30:00Z'),
    usage(5, null),
    usage(6, '2030-01-02T01:30:00Z', { session: other }),
    usage(7, '2030-01-02T01:30:00Z', { session, delivery: 'example-delivery-9' }),
    'not a journal line',
  ];
  const result = attributeUsage(lines);
  assert.deepEqual(result.attributed, [{ eventId: id(2), unit }]);
  assert.deepEqual(result.unattributed, [id(4), id(5), id(6)]);
  assert.deepEqual(result.ambiguous, []);
  assert.equal(result.refusedEntries, 1);
});

test('windows of different work units at once make a usage ambiguous; an open window holds on', () => {
  sequence = 0;
  const first = { session, delivery: 'example-delivery-1' };
  const second = { session, delivery: 'example-delivery-2' };
  const lines = [
    edge(1, '2030-01-02T01:00:00Z', 'start', first),
    edge(2, '2030-01-02T01:10:00Z', 'start', second, 'other-span'),
    usage(3, '2030-01-02T01:20:00Z'),
    edge(4, '2030-01-02T01:30:00Z', 'end', second, 'other-span'),
    usage(5, '2030-01-02T01:40:00Z'),
  ];
  const result = attributeUsage(lines);
  assert.deepEqual(result.ambiguous, [id(3)]);
  assert.deepEqual(result.attributed, [
    { eventId: id(5), unit: { delivery: 'example-delivery-1' } },
  ]);
  // A window that ended before the usage, or edges without a work unit, attribute nothing.
  sequence = 0;
  const closed = attributeUsage([
    edge(1, '2030-01-02T01:00:00Z', 'start', first),
    edge(2, '2030-01-02T01:05:00Z', 'end', first),
    edge(3, '2030-01-02T01:00:00Z', 'start', { session }),
    usage(4, '2030-01-02T01:20:00Z'),
  ]);
  assert.deepEqual(closed.unattributed, [id(4)]);
});

test('a usage that names a run keeps it and is never attributed to another run', () => {
  sequence = 0;
  const result = attributeUsage([
    edge(1, '2030-01-02T01:00:00Z', 'start', {
      session,
      run: 'example-run-b',
      delivery: 'example-delivery-1',
    }),
    usage(2, '2030-01-02T01:30:00Z', { session, run: 'example-run-a' }),
    usage(3, '2030-01-02T01:40:00Z'),
  ]);
  assert.deepEqual(result.attributed, [
    { eventId: id(3), unit: { delivery: 'example-delivery-1', run: 'example-run-b' } },
  ]);
  assert.deepEqual(result.unattributed, []);
});

test('an end closes the window of its span even without or with another work unit', () => {
  for (const endContext of [{ session }, { session, delivery: 'example-delivery-2' }]) {
    sequence = 0;
    const result = attributeUsage([
      edge(1, '2030-01-02T01:00:00Z', 'start', { session, delivery: 'example-delivery-1' }),
      usage(2, '2030-01-02T01:05:00Z'),
      edge(3, '2030-01-02T01:10:00Z', 'end', endContext),
      usage(4, '2030-01-02T01:20:00Z'),
    ]);
    assert.deepEqual(result.attributed, [
      { eventId: id(2), unit: { delivery: 'example-delivery-1' } },
    ]);
    assert.deepEqual(result.unattributed, [id(4)]);
  }
});

test('a window whose start names no work unit attributes nothing', () => {
  sequence = 0;
  const result = attributeUsage([
    edge(1, '2030-01-02T02:00:00Z', 'start', { session }, 'plain-span'),
    usage(2, '2030-01-02T02:10:00Z'),
  ]);
  assert.deepEqual(result.attributed, []);
  assert.deepEqual(result.unattributed, [id(2)]);
});
