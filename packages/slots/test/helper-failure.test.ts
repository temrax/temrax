// Helper failures through the slot API (claim 9): a run whose helper failed before anything was
// reserved, or whose reservation was retired, lets the hold go; a run that may have started keeps
// it. The helper failure's cause travels with the refusal or outcome. Values are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  HelperFailure,
  LaunchUnconfirmed,
  type HelperFailureRecord,
  type State,
} from '@temrax/supervisor/host';
import { openSlotsWith } from '../src/slots.ts';
import { SlotRefusal } from '../src/refusal.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';

const record = (outcome: HelperFailureRecord['outcome']): HelperFailureRecord => ({
  outcome,
  cause: {
    call: 'birth',
    executable: 'fixture-helper',
    code: 'UNKNOWN',
    errno: -4094,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: outcome === 'policy_blocked' ? 'recorded' : 'no_record',
  policy: null,
});

// A supervisor whose start fails as `fail` says; it then reports `after` for the reserved job.
function failingSupervisor(fail: (slot: string) => Error, after: State) {
  let reserved: { slot: string; generation: number; token: string } | undefined;
  return {
    async start(slot: string): Promise<never> {
      throw fail(slot);
    },
    inspect: (): State => after,
    cancel: (): State => after,
    recover: () => reserved,
    reserve(slot: string) {
      reserved = { slot, generation: 1, token: randomUUID() };
      return reserved;
    },
  };
}

function world(
  t: import('node:test').TestContext,
  supervisor: ReturnType<typeof failingSupervisor>,
) {
  return openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
  );
}
const run = { executable: process.execPath, cwd: process.cwd(), args: [] };
const label = { label: 'toy' };

test('a helper failure before any reservation refuses the run with its class and frees the hold', async (t) => {
  for (const outcome of ['helper_start_failed', 'policy_blocked'] as const) {
    const failure = new HelperFailure(record(outcome));
    const api = world(
      t,
      failingSupervisor(() => failure, { state: 'launch-failed' }),
    );
    const hold = await api.acquire({ request: 'load' }, label);
    await assert.rejects(hold.run(run), (error) => {
      assert.ok(error instanceof SlotRefusal);
      assert.equal(error.code, outcome);
      assert.deepEqual(error.helper, failure.record);
      return true;
    });
    await hold.release();
    assert.equal((await api.status()).holds.length, 0);
  }
});

test('a reserved launch whose reservation was retired is launch_failed with the cause; the hold goes', async (t) => {
  const failure = new HelperFailure(record('helper_start_failed'));
  const supervisor = failingSupervisor(
    (slot) => new LaunchUnconfirmed(supervisor.reserve(slot), failure),
    { state: 'launch-failed' },
  );
  const api = world(t, supervisor);
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'launch_failed',
    cancel: null,
    helper: failure.record,
  });
  await hold.release();
  assert.equal((await api.status()).holds.length, 0);
});

test('a reserved launch that may have started stays unconfirmed with the cause and keeps the hold', async (t) => {
  const failure = new HelperFailure(record('policy_blocked'));
  const supervisor = failingSupervisor(
    (slot) => new LaunchUnconfirmed(supervisor.reserve(slot), failure),
    { state: 'unconfirmed', reason: 'starting' },
  );
  const api = world(t, supervisor);
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'starting',
    helper: failure.record,
  });
  await assert.rejects(
    hold.release(),
    (error) => error instanceof SlotRefusal && error.code === 'run_active',
  );
  assert.equal((await api.status()).holds.length, 1);
});

test('a later helper failure never replaces the one the launch failed on', async (t) => {
  const failure = new HelperFailure(record('policy_blocked'));
  const later = {
    ...record('helper_start_failed'),
    cause: { ...record('helper_start_failed').cause, call: 'identity' },
  };
  const supervisor = failingSupervisor(
    (slot) => new LaunchUnconfirmed(supervisor.reserve(slot), failure),
    { state: 'unconfirmed', reason: 'identity-unavailable', helper: later },
  );
  const api = world(t, supervisor);
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'identity-unavailable',
    helper: failure.record,
  });
});

test('a caller whose identity the helper cannot give is refused with the helper class', async (t) => {
  const failure = new HelperFailure(record('policy_blocked'));
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: {
        current() {
          throw failure;
        },
        state: () => 'unknown',
      },
      pollMs: 20,
      lockWaitMs: 300,
    },
  );
  await assert.rejects(api.acquire({ request: 'load' }, label), (error) => {
    assert.ok(error instanceof SlotRefusal);
    assert.equal(error.code, 'policy_blocked');
    assert.deepEqual(error.helper, failure.record);
    return true;
  });
});
