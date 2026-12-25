import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { EXIT } from '../src/outcome.ts';
import {
  APPROVE,
  SHARED,
  config,
  stateWorld,
  type StateWorld,
} from './support/verify-state-dir.ts';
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

const signals = ['SIGINT', 'SIGTERM'] as const;
function capture() {
  const before = signals.map((signal) => process.listeners(signal));
  return {
    send(signal: (typeof signals)[number]) {
      const added = signals.map((name, index) => {
        const listeners = process
          .listeners(name)
          .filter((listener) => !before[index]!.includes(listener));
        assert.equal(listeners.length, 1, name);
        return listeners[0]!;
      });
      added[signals.indexOf(signal)]!(signal);
    },
    restored() {
      assert.deepEqual(
        signals.map((signal) => process.listeners(signal)),
        before,
      );
    },
  };
}
async function until(ready: () => Promise<boolean>) {
  const end = Date.now() + 60000;
  while (!(await ready())) {
    assert.ok(Date.now() < end, 'verification did not reach the expected state');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
function pool(world: StateWorld, stateDir: string) {
  return openSlots({
    stateRoot: world.state,
    settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED, stateDir } },
  });
}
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
test('terminating a real verify step ends the child before capacity returns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pid = join(dir, 'pid');
  const latch = join(dir, 'wait');
  const code = `import test from 'node:test';
 import {existsSync,writeFileSync} from 'node:fs';
 import {setTimeout} from 'node:timers/promises';
 test('adds',async()=>{
   if(!existsSync(${JSON.stringify(latch)}))return;
   writeFileSync(${JSON.stringify(pid)},String(process.pid));
   const end=Date.now()+90000;
   while(existsSync(${JSON.stringify(latch)}) && Date.now()<end)await setTimeout(50);
 });\n`;
  const name = 'example-verify';
  const world = stateWorld(t, config({ stateDir: name }), code);
  const slots = pool(world, name);
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const approval = world.line().approval;
  const listeners = capture();
  writeFileSync(latch, '');
  const running = world.verify('run', '--approval', approval);
  try {
    await until(async () => existsSync(pid) && readFileSync(pid, 'utf8').length > 0);
    const child = Number(readFileSync(pid, 'utf8'));
    assert.ok(Number.isSafeInteger(child) && child > 0);
    assert.equal((await slots.status()).holds.length, 1);
    listeners.send('SIGTERM');
    await until(async () => !(await slots.status()).holds.length);
    assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
    assert.notEqual(await running, EXIT.passed);
    assert.equal(world.line().green, null);
    assert.notEqual(world.line().outcome, 'passed');
    // Somebody ended it. More time would be no cure.
    const { reason, hint } = world.line();
    assert.deepEqual([reason, hint], ['interrupted', undefined]);
    assert.deepEqual((await slots.status()).waiting, []);
    listeners.restored();
  } finally {
    rmSync(latch, { force: true });
    await running;
  }
  assert.equal(await world.verify('run', '--approval', approval), EXIT.passed);
  assert.equal(world.line().outcome, 'passed');
  assert.match(world.line().green, /^[a-f0-9]{64}$/u);
  listeners.restored();
});
