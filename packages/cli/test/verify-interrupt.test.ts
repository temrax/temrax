import assert from 'node:assert/strict';
import test from 'node:test';
import { SlotRefusal } from '@temrax/slots';
import type { VerificationInput } from '@temrax/verify';
import { EXIT } from '../src/outcome.ts';
import { withVerificationSlots } from '../src/verify-slots.ts';
import { capture, pool, until } from './support/verify-interrupt.ts';
import { APPROVE, config, stateWorld } from './support/verify-state-dir.ts';

test('a finished verification without the expected state fails before the next turn', async () => {
  let late = false;
  setImmediate(() => {
    late = true;
  });
  await assert.rejects(
    until(async () => late, Promise.resolve(EXIT.failed)),
    /verification did not reach the expected state/u,
  );
  assert.equal(late, false);
});

test('a running verification can reach the expected state after a long wait', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const running = Promise.withResolvers<void>();
  let ready = false;
  try {
    await until(async () => {
      if (ready) return true;
      t.mock.timers.tick(61000);
      ready = true;
      return false;
    }, running.promise);
  } finally {
    running.resolve();
  }
});

test('interrupting a verify wait removes only the contender', async (t) => {
  const world = stateWorld(t, config({ stateDir: 'example-verify' }));
  const slots = pool(world, 'example-verify');
  const held = await slots.acquire({ request: 'load' }, { label: 'review' });
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const listeners = capture();
  const running = world.verify('run', '--approval', world.line().approval);
  try {
    await until(
      async () => (await slots.status()).waiting.some((entry) => entry.label === 'verify'),
      running,
    );
    listeners.send('SIGINT');
    assert.notEqual(await running, EXIT.passed);
    assert.equal(world.line().green, null);
    const status = await slots.status();
    assert.deepEqual(status.waiting, []);
    assert.deepEqual(
      status.holds.map((item) => item.acquisition),
      [held.acquisition],
    );
    listeners.restored();
  } finally {
    await held.release();
    await running;
  }
});

test('an interrupt retries a failed state write once, only for the same hold', async (t) => {
  const world = stateWorld(t, config({ stateDir: 'example-verify' }));
  const slots = pool(world, 'example-verify');
  const listeners = capture();
  for (const code of ['state_unreadable', 'helper_start_failed'] as const) {
    const asked: string[] = [];
    const cancel = t.mock.method(slots, 'cancel', async (id: string) => {
      asked.push(id);
      throw new SlotRefusal(code);
    });
    const input = { execution: { slots } } as VerificationInput;
    const { result, interrupted } = await withVerificationSlots(input, async ({ execution }) => {
      const hold = await execution.slots.acquire({ request: 'load' }, { label: 'verify' });
      try {
        listeners.send('SIGINT');
        listeners.send('SIGINT');
        await new Promise<void>((resolve) => setImmediate(resolve));
        return hold.acquisition;
      } finally {
        await hold.release();
      }
    });
    assert.equal(interrupted, true);
    assert.deepEqual(asked, code === 'state_unreadable' ? [result, result] : [result]);
    cancel.mock.restore();
    listeners.restored();
  }
});
