// Observe every successful write, including any gap between preparation and measurement.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executionDefaults, type SlotBackend } from '@temrax/core/execution';
import type { SlotState } from '@temrax/schema/slot-state';
import { runMeasuredEvaluation } from '@temrax/verify';

test('an evaluation upgrades its load hold without a gap and never measures under contention', async (t) => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'evaluation-'));
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  let text: string | null = null;
  const writes: SlotState[] = [];
  let loseRace = false;
  const backend: SlotBackend = {
    kind: 'memory',
    async read() {
      return text;
    },
    async compareAndSet(expected, next) {
      if (text !== expected) return false;
      const state: SlotState = JSON.parse(next);
      if (loseRace && state.window) return false;
      text = next;
      writes.push(state);
      return true;
    },
  };
  const options = { backend, stateRoot, settings: executionDefaults };
  const neverMeasure = async () => assert.fail('no exclusive window');
  const answer = await runMeasuredEvaluation(
    options,
    async () => {
      const held = writes.at(-1)!.load[0]!;
      // A second evaluation fits into the other lane but may not take the window.
      await assert.rejects(
        runMeasuredEvaluation(options, async () => {}, neverMeasure),
        { code: 'state_busy' },
      );
      return held;
    },
    async (held) => {
      const { slots: _slots, ...expected } = held;
      assert.deepEqual(writes.at(-1)!.window, expected);
      return held.acquisition;
    },
  );
  assert.deepEqual(
    writes.map((state) => [state.load.length, state.window !== null]),
    [
      [1, false],
      [2, false],
      [1, false],
      [0, true],
      [0, false],
    ],
  );
  for (const state of writes.slice(0, -1))
    assert.equal(state.window?.acquisition ?? state.load[0]?.acquisition, answer);

  loseRace = true;
  await assert.rejects(
    runMeasuredEvaluation(options, async () => {}, neverMeasure),
    { code: 'state_conflict' },
  );
  assert.deepEqual(writes.at(-1)!.load, []);
  assert.equal(writes.at(-1)!.window, null);
});
