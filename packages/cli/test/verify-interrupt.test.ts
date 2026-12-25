import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { capture, pool, until } from './support/verify-interrupt.ts';
import { APPROVE, config, stateWorld } from './support/verify-state-dir.ts';

test('interrupting a verify wait removes only the contender', async (t) => {
  const world = stateWorld(t, config({ stateDir: 'example-verify' }));
  const slots = pool(world, 'example-verify');
  const held = await slots.acquire({ request: 'load' }, { label: 'review' });
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const listeners = capture();
  const running = world.verify('run', '--approval', world.line().approval);
  try {
    await until(async () =>
      (await slots.status()).waiting.some((entry) => entry.label === 'verify'),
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
