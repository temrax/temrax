// Helper failures through the slot API (claim 9): a run whose helper failed before anything was
// reserved, or whose reservation was retired, lets the hold go; a run that may have started keeps
// it. The helper failure's cause travels with the refusal or outcome. Values are invented.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HelperFailure,
  LaunchUnconfirmed,
  type HelperFailureRecord,
  type State,
} from '@temrax/supervisor/host';
import { fileSlotBackend } from '../src/file-backend.ts';
import { openSlotsWith, slotJobRoot } from '../src/slots.ts';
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

test('a state read that fails after a proven failed launch never replaces its outcome', async (t) => {
  const failure = new HelperFailure(record('helper_start_failed'));
  let settled = false;
  const supervisor = failingSupervisor(
    (slot) => new LaunchUnconfirmed(supervisor.reserve(slot), failure),
    { state: 'launch-failed' },
  );
  const cancel = supervisor.cancel;
  supervisor.cancel = () => {
    settled = true;
    return cancel();
  };
  const root = stateRoot(t);
  const inner = fileSlotBackend(join(root, 'location'), realProbe());
  // Every read after the launch was settled fails, as a busy or unreadable state would.
  const backend = {
    kind: 'file' as const,
    read: () => (settled ? Promise.reject(new SlotRefusal('state_busy')) : inner.read()),
    compareAndSet: inner.compareAndSet,
  };
  const api = openSlotsWith(
    { stateRoot: root, settings: settings({ load: 1 }), backend },
    { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
  );
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'launch_failed',
    cancel: null,
    helper: failure.record,
  });
});

test('a state write refused for a helper failure ends the wait with that cause; the hold stays', async (t) => {
  const failure = new HelperFailure(record('policy_blocked'));
  let started = false;
  const supervisor = failingSupervisor(() => new Error('unused'), {
    state: 'running',
    root: { pid: 17, created: '133000000000000000' },
  });
  supervisor.start = async (slot: string) => {
    started = true;
    return supervisor.reserve(slot) as never;
  };
  const root = stateRoot(t);
  const inner = fileSlotBackend(join(root, 'location'), realProbe());
  // Once the job runs, the state lock's owner cannot be judged: the helper was refused.
  const backend = {
    kind: 'file' as const,
    read: inner.read,
    compareAndSet: (expected: string | null, next: string) =>
      started
        ? Promise.reject(new SlotRefusal('policy_blocked', failure.record))
        : inner.compareAndSet(expected, next),
  };
  const api = openSlotsWith(
    { stateRoot: root, settings: settings({ load: 1 }), backend },
    { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
  );
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'policy_blocked',
    helper: failure.record,
  });
});

test('a failed launch is settled by its cancellation even when the state access fails for a helper too', async (t) => {
  const launch = new HelperFailure(record('helper_start_failed'));
  const access = new HelperFailure(record('policy_blocked'));
  let started = false;
  const supervisor = failingSupervisor(
    (slot) => {
      started = true;
      return new LaunchUnconfirmed(supervisor.reserve(slot), launch);
    },
    { state: 'unconfirmed', reason: 'starting' },
  );
  let cancels = 0;
  const cancel = supervisor.cancel;
  supervisor.cancel = () => {
    cancels++;
    return cancel();
  };
  const root = stateRoot(t);
  const inner = fileSlotBackend(join(root, 'location'), realProbe());
  const backend = {
    kind: 'file' as const,
    read: inner.read,
    compareAndSet: (expected: string | null, next: string) =>
      started
        ? Promise.reject(new SlotRefusal('policy_blocked', access.record))
        : inner.compareAndSet(expected, next),
  };
  const api = openSlotsWith(
    { stateRoot: root, settings: settings({ load: 1 }), backend },
    { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
  );
  const hold = await api.acquire({ request: 'load' }, label);
  // The launch's own failure and its one cancellation, never the later state-access failure.
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'starting',
    helper: launch.record,
  });
  assert.equal(cancels, 1);
});

test('a cancellation that throws after a failed launch keeps the job with the launch cause', async (t) => {
  const failure = new HelperFailure(record('helper_start_failed'));
  const supervisor = failingSupervisor(
    (slot) => new LaunchUnconfirmed(supervisor.reserve(slot), failure),
    { state: 'unconfirmed', reason: 'starting' },
  );
  let cancels = 0;
  supervisor.cancel = () => {
    cancels++;
    throw Object.assign(new Error('fixture: disk full'), { code: 'ENOSPC' });
  };
  const api = world(t, supervisor);
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'cancel-failed',
    helper: failure.record,
  });
  assert.equal(cancels, 1);
  await assert.rejects(hold.release(), (error) => error instanceof SlotRefusal);
});

test('a helper failure behind a settling state of a started job ends the wait with its cause', async (t) => {
  const failure = new HelperFailure(record('helper_start_failed'));
  const supervisor = failingSupervisor(() => new Error('unused'), {
    state: 'unconfirmed',
    reason: 'cleanup-pending',
    helper: failure.record,
  });
  let inspections = 0;
  const inspect = supervisor.inspect;
  supervisor.inspect = () => {
    inspections++;
    return inspect();
  };
  supervisor.start = async (slot: string) => supervisor.reserve(slot) as never;
  const api = world(t, supervisor);
  const hold = await api.acquire({ request: 'load' }, label);
  assert.deepEqual(await hold.run(run), {
    outcome: 'unconfirmed',
    reason: 'cleanup-pending',
    helper: failure.record,
  });
  assert.equal(inspections, 1);
});

test('a lock owner the helper cannot judge ends the lock wait with its cause; the lock stays', async (t) => {
  const failure = new HelperFailure(record('helper_start_failed'));
  const root = stateRoot(t);
  const location = join(root, 'location');
  mkdirSync(location, { recursive: true });
  const own = randomUUID();
  const lock = join(location, `lock-${own}`);
  writeFileSync(lock, [own, 4194300, '133000000000000000'].join('\n'));
  let last: HelperFailureRecord | null = null;
  const backend = fileSlotBackend(
    location,
    {
      current: () => ({ pid: process.pid, created: '133000000000000001' }),
      state: () => {
        last = failure.record;
        return 'unknown';
      },
      lastFailure: () => last,
    },
    { lockWaitMs: 5000 },
  );
  await assert.rejects(backend.read(), (error) => {
    assert.ok(error instanceof SlotRefusal);
    assert.equal(error.code, 'helper_start_failed');
    assert.equal(error.helper, failure.record);
    return true;
  });
  assert.ok(existsSync(lock));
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

test(
  'Windows checks an existing job folder before writing the unstarted marker',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = stateRoot(t);
    const config = settings({ load: 1 });
    let started = false;
    const supervisor = failingSupervisor(
      () => {
        started = true;
        return new Error('unexpected start');
      },
      { state: 'launch-failed' },
    );
    const api = openSlotsWith(
      { stateRoot: root, settings: config },
      { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
    );
    const hold = await api.acquire({ request: 'load' }, label);
    const path = join(slotJobRoot(root, config.slots.stateDir), hold.acquisition);
    mkdirSync(path, { recursive: true });
    const tool = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
    execFileSync(tool, [path, '/grant', '*S-1-1-0:(W)'], { windowsHide: true });
    await assert.rejects(hold.run(run), (error) => {
      assert.ok(error instanceof SlotRefusal);
      assert.equal(error.code, 'helper_start_failed');
      assert.equal(error.helper?.cause.call, 'owner-check');
      return true;
    });
    assert.equal(started, false);
    assert.deepEqual(readdirSync(path), []);
    await hold.release();
  },
);
