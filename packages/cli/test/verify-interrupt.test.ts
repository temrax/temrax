import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { capture, pool, until } from './support/verify-interrupt.ts';
import { APPROVE, SHARED, config, stateWorld } from './support/verify-state-dir.ts';

test('verify reaps only an ended holder before taking its own slot', async (t) => {
  const world = stateWorld(t, {
    ...config({ stateDir: 'example-verify' }),
    execution: { slots: { ...SHARED, acquisitionDeadlineMs: 3000 } },
  });
  const folder = join(world.state, 'execution', 'example-verify');
  mkdirSync(folder, { recursive: true });
  const acquisition = 'a'.repeat(32);
  const holder = {
    pid: 4194301,
    created:
      process.platform === 'win32'
        ? '133000000000000000'
        : ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':12345',
  };
  const hold = {
    acquisition,
    holder,
    label: 'verify',
    slots: [1],
    acquiredAt: '2026-01-01T00:00:00.000Z',
    deadline: '2026-01-01T01:00:00.000Z',
    job: null,
    leases: [],
    cancel: null,
  };
  const path = join(folder, 'state.json');
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      load: [hold],
      window: null,
      waiting: [],
      reaped: [],
    }),
  );
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  assert.equal(await world.verify('run', '--approval', world.line().approval), EXIT.passed);
  assert.equal(world.line().outcome, 'passed');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(state.load, []);
  assert.equal(state.window, null);
  assert.deepEqual(
    state.reaped.map((entry: { acquisition: string }) => entry.acquisition),
    [acquisition],
  );
});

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
