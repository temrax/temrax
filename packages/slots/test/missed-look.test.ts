// V1.174: a single missed helper look while a healthy job runs must not end the wait as unconfirmed,
// and an unconfirmed wait detaches capture pipes so the calling process exits promptly instead of
// hanging on a background job that goes on.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  HelperFailure,
  hostSupervisor,
  LaunchUnconfirmed,
  type HelperFailureRecord,
  type HostSupervisor,
  type State,
  type Ticket,
} from '@temrax/supervisor/host';
import { SlotRefusal } from '../src/refusal.ts';
import { openSlotsWith } from '../src/slots.ts';
import { ownedFolder } from './support/folder.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';

const timeoutFailure = (call: 'identity' | 'owner-check'): HelperFailureRecord => ({
  outcome: 'helper_start_failed',
  cause: {
    call,
    executable: call === 'identity' ? 'fixture-python' : 'fixture-cscript',
    code: 'ETIMEDOUT',
    errno: -4039,
    status: null,
    signal: 'SIGTERM',
    detail: null,
  },
  evidence: 'not_queried',
  policy: null,
});

const policyFailure = (call: 'identity' | 'owner-check'): HelperFailureRecord => ({
  outcome: 'policy_blocked',
  cause: {
    call,
    executable: call === 'identity' ? 'fixture-python' : 'fixture-cscript',
    code: 'UNKNOWN',
    errno: -4094,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: 'recorded',
  policy: {
    log: 'Microsoft-Windows-CodeIntegrity/Operational',
    event: 3077,
    record: 9,
    time: '2026-12-25T20:00:00.000Z',
    policyName: 'FixturePolicy',
    policyId: '{fixture-policy}',
    status: '0xc0e90002',
  },
});

const rootIdentity = { pid: 42, created: '133000000000000000' };
const confirmedEnd = (exitCode = 0): State => ({
  state: 'confirmed-end',
  root: rootIdentity,
  exitCode,
  output: 'complete',
  lostBytes: 0,
});

function scriptedSupervisor(
  inspect: (ticket: Ticket, count: number) => State,
  cancel?: (ticket: Ticket, count: number) => State,
) {
  let ticket: Ticket | undefined;
  let inspectCount = 0;
  let cancelCount = 0;
  let detached = false;
  const supervisor: HostSupervisor = {
    async start(slot, command) {
      ticket = { slot, generation: 1, token: randomUUID() };
      command.capture?.detach?.addEventListener(
        'abort',
        () => {
          detached = true;
        },
        { once: true },
      );
      return ticket;
    },
    inspect(current) {
      inspectCount += 1;
      const state = inspect(current, inspectCount);
      return state;
    },
    cancel(current) {
      cancelCount += 1;
      return cancel ? cancel(current, cancelCount) : inspect(current, inspectCount);
    },
    recover: () => ticket,
  };
  return {
    supervisor,
    get inspectCount() {
      return inspectCount;
    },
    get cancelCount() {
      return cancelCount;
    },
    get detached() {
      return detached;
    },
  };
}

const dummyRun = { executable: process.execPath, cwd: process.cwd(), args: [] };

test('reproduction: one failed look while a healthy job still runs is asked again and returns its real result', async (t) => {
  for (const [reason, call] of [
    ['identity-unavailable', 'identity'],
    ['helper-failed', 'owner-check'],
  ] as const) {
    const dir = stateRoot(t);
    const done = join(dir, 'done');
    const script = [
      "const fs = require('node:fs');",
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(done)}, '1'); process.stdout.write('real-red\\n'); process.exit(1); }, 600);`,
    ].join(' ');
    let missed = false;
    let looks = 0;
    const supervisor: HostSupervisor = {
      start: (slot, cmd, req) => hostSupervisor.start(slot, cmd, req),
      cancel: (ticket) => hostSupervisor.cancel(ticket),
      recover: (slot) => hostSupervisor.recover(slot),
      inspect(ticket): State {
        looks++;
        if (!missed) {
          missed = true;
          return { state: 'unconfirmed', reason, helper: timeoutFailure(call) };
        }
        return hostSupervisor.inspect(ticket);
      },
    };
    const api = openSlotsWith(
      { stateRoot: dir, settings: settings({ load: 1 }) },
      { identity: realProbe(), supervisor, pollMs: 50, lockWaitMs: 300 },
    );
    const hold = await api.acquire({ request: 'load' }, { label: 'missed-look' });
    const chunks: Buffer[] = [];
    const outcome = await hold.run(
      { executable: process.execPath, cwd: dir, args: ['-e', script] },
      { output: (_ch, bytes) => chunks.push(bytes) },
    );
    assert.equal(outcome.outcome, 'ended', `${reason}: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.exitCode, 1, reason);
    assert.equal(outcome.output, 'complete', reason);
    assert.equal(outcome.cancel, null, reason);
    assert.equal(existsSync(done), true, `${reason}: job finished before hold.run returned`);
    assert.ok(looks >= 2, `${reason}: asked again after the failed look`);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'real-red\n', reason);
    await hold.release();
  }
});

test('sustained failed looks become unconfirmed once no look answers for the tolerance window and keep the hold', async (t) => {
  for (const [reason, call] of [
    ['identity-unavailable', 'identity'],
    ['helper-failed', 'owner-check'],
  ] as const) {
    const first = timeoutFailure(call);
    const fake = scriptedSupervisor(() => ({ state: 'unconfirmed', reason, helper: first }));
    const api = openSlotsWith(
      { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
      {
        identity: realProbe(),
        supervisor: fake.supervisor,
        pollMs: 20,
        lockWaitMs: 300,
        missedLookMs: 120,
      },
    );
    const hold = await api.acquire({ request: 'load' }, { label: 'sustained' });
    const started = Date.now();
    const outcome = await hold.run(dummyRun);
    const elapsed = Date.now() - started;
    assert.deepEqual(outcome, { outcome: 'unconfirmed', reason, helper: first });
    assert.ok(fake.inspectCount >= 2, `${reason}: retried before giving up`);
    assert.ok(elapsed >= 100, `${reason}: waited for missedLookMs (${elapsed} ms)`);
    assert.equal(fake.detached, true, `${reason}: detached capture on unconfirmed`);
    await assert.rejects(
      hold.release(),
      (error) => error instanceof SlotRefusal && error.code === 'run_active',
    );
    assert.equal((await api.status()).holds.length, 1);
  }
});

test('a healthy answer resets the missed-look window and a recovered disk cause does not abort startup or final output drain', async (t) => {
  const first = timeoutFailure('identity');
  let closed = () => {};
  const sequence: State[] = [
    { state: 'unconfirmed', reason: 'identity-unavailable', helper: first },
    { state: 'unconfirmed', reason: 'starting', helper: first },
    { state: 'running', root: rootIdentity, helper: first },
    { state: 'unconfirmed', reason: 'identity-unavailable', helper: first },
    // Direct transition from a missed look into `writer-outstanding` carrying the disk cause.
    { state: 'unconfirmed', reason: 'writer-outstanding', helper: first },
    confirmedEnd(0),
  ];
  let idx = 0;
  let ticket: Ticket | undefined;
  const supervisor: HostSupervisor = {
    async start(slot, command) {
      ticket = { slot, generation: 1, token: randomUUID() };
      closed = () => command.capture?.closed();
      return ticket;
    },
    inspect() {
      const state = sequence[Math.min(idx++, sequence.length - 1)]!;
      if (state.state === 'confirmed-end') closed();
      return state;
    },
    cancel: () => confirmedEnd(0),
    recover: () => ticket,
  };
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor,
      pollMs: 25,
      lockWaitMs: 300,
      // Smaller than the total duration across both isolated misses, proving reset on recovery.
      missedLookMs: 60,
    },
  );
  const hold = await api.acquire({ request: 'load' }, { label: 'recovery' });
  assert.deepEqual(await hold.run(dummyRun), {
    outcome: 'ended',
    exitCode: 0,
    output: 'complete',
    cancel: null,
  });
  await hold.release();
});

test('seenRunning after a transient missed look resets the missed-look window and finishes cleanly', async (t) => {
  const first = timeoutFailure('identity');
  let closed = () => {};
  let ticket: Ticket | undefined;
  let calls = 0;
  const supervisor: HostSupervisor = {
    async start(slot, command) {
      ticket = { slot, generation: 1, token: randomUUID() };
      closed = () => command.capture?.closed();
      return ticket;
    },
    seenRunning() {
      calls += 1;
      return calls === 2 || calls === 3;
    },
    inspect() {
      if (calls === 1 || calls === 4)
        return { state: 'unconfirmed', reason: 'identity-unavailable', helper: first };
      closed();
      return confirmedEnd(0);
    },
    cancel: () => confirmedEnd(0),
    recover: () => ticket,
  };
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor,
      pollMs: 25,
      lockWaitMs: 300,
      missedLookMs: 35,
    },
  );
  const hold = await api.acquire({ request: 'load' }, { label: 'seen-running-reset' });
  assert.deepEqual(await hold.run(dummyRun), {
    outcome: 'ended',
    exitCode: 0,
    output: 'complete',
    cancel: null,
  });
  await hold.release();
});

test('policy blocks, changed helpers, identity mismatches, unreadable records and end-of-job states end the wait at once', async (t) => {
  const immediate: readonly { readonly label: string; readonly state: State }[] = [
    {
      label: 'policy_blocked on identity',
      state: {
        state: 'unconfirmed',
        reason: 'identity-unavailable',
        helper: policyFailure('identity'),
      },
    },
    {
      label: 'policy_blocked on owner-check',
      state: {
        state: 'unconfirmed',
        reason: 'helper-failed',
        helper: policyFailure('owner-check'),
      },
    },
    {
      label: 'changed helper',
      state: { state: 'unconfirmed', reason: 'artifact-unavailable' },
    },
    {
      label: 'identity mismatch',
      state: { state: 'unconfirmed', reason: 'identity-mismatch' },
    },
    {
      label: 'unreadable record',
      state: { state: 'unconfirmed', reason: 'record-unreadable' },
    },
    {
      label: 'cleanup-pending end state',
      state: {
        state: 'unconfirmed',
        reason: 'cleanup-pending',
        helper: timeoutFailure('identity'),
      },
    },
  ];
  for (const entry of immediate) {
    const fake = scriptedSupervisor(() => entry.state);
    const api = openSlotsWith(
      { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
      {
        identity: realProbe(),
        supervisor: fake.supervisor,
        pollMs: 20,
        lockWaitMs: 300,
        missedLookMs: 5_000,
      },
    );
    const hold = await api.acquire({ request: 'load' }, { label: 'strict' });
    const outcome = await hold.run(dummyRun);
    assert.equal(outcome.outcome, 'unconfirmed', entry.label);
    assert.equal(fake.inspectCount, 1, `${entry.label}: must end at once on the first look`);
    assert.equal(fake.detached, true, `${entry.label}: detached capture`);
  }
  // A policy refusal after a prior transient missed look (where `withFirstCause` kept the first
  // timeout record on disk and flagged `policyBlocked: true`) also ends the wait at once.
  const first = timeoutFailure('identity');
  const afterMiss = scriptedSupervisor((_ticket, call) =>
    call === 1
      ? { state: 'unconfirmed', reason: 'identity-unavailable', helper: first }
      : {
          state: 'unconfirmed',
          reason: 'identity-unavailable',
          helper: first,
          policyBlocked: true,
        },
  );
  const api = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor: afterMiss.supervisor,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 5_000,
    },
  );
  const hold = await api.acquire({ request: 'load' }, { label: 'policy-after-miss' });
  const outcome = await hold.run(dummyRun);
  assert.deepEqual(outcome, {
    outcome: 'unconfirmed',
    reason: 'identity-unavailable',
    helper: first,
  });
  assert.equal(afterMiss.inspectCount, 2, 'must end at once on the policy-blocked look');
  assert.equal(afterMiss.detached, true);
  // End-of-job `cleanup-pending` with a helper failure also ends at once even after an earlier miss.
  const cleanupAfterMiss = scriptedSupervisor((_ticket, call) =>
    call === 1
      ? { state: 'unconfirmed', reason: 'identity-unavailable', helper: first }
      : { state: 'unconfirmed', reason: 'cleanup-pending', helper: first },
  );
  const cleanupApi = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor: cleanupAfterMiss.supervisor,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 5_000,
    },
  );
  const cleanupHold = await cleanupApi.acquire(
    { request: 'load' },
    { label: 'cleanup-after-miss' },
  );
  assert.deepEqual(await cleanupHold.run(dummyRun), {
    outcome: 'unconfirmed',
    reason: 'cleanup-pending',
    helper: first,
  });
  assert.equal(cleanupAfterMiss.inspectCount, 2, 'cleanup-pending must end at once');
  assert.equal(cleanupAfterMiss.detached, true);

  // Contrast: bare `cleanup-pending` without a helper failure (`windows/index.ts` while the
  // root finishes exiting after successful cleanup) stays in `settling` as on the base.
  const bareToCrash = scriptedSupervisor((_ticket, call) =>
    call === 1 ? { state: 'unconfirmed', reason: 'cleanup-pending' } : { state: 'crash-cleanup' },
  );
  const bareCrashApi = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor: bareToCrash.supervisor,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 5_000,
    },
  );
  const bareCrashHold = await bareCrashApi.acquire({ request: 'load' }, { label: 'bare-cleanup' });
  assert.deepEqual(await bareCrashHold.run(dummyRun), {
    outcome: 'crash_cleanup',
    cancel: null,
  });
  assert.equal(bareToCrash.inspectCount, 2, 'bare cleanup-pending settles into crash-cleanup');
  await bareCrashHold.release();

  const bareToUnreadable = scriptedSupervisor((_ticket, call) =>
    call === 1
      ? { state: 'unconfirmed', reason: 'cleanup-pending' }
      : { state: 'unconfirmed', reason: 'record-unreadable' },
  );
  const bareUnreadApi = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor: bareToUnreadable.supervisor,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 5_000,
    },
  );
  const bareUnreadHold = await bareUnreadApi.acquire(
    { request: 'load' },
    { label: 'bare-cleanup-unreadable' },
  );
  assert.deepEqual(await bareUnreadHold.run(dummyRun), {
    outcome: 'unconfirmed',
    reason: 'record-unreadable',
  });
  assert.equal(bareToUnreadable.inspectCount, 2);
  assert.equal(bareToUnreadable.detached, true);
});

test('launch and cancel stay strict even when the supervisor returns identity-unavailable', async (t) => {
  // Launch: failed launch settled by one cancel, never retried.
  const launchCause = new HelperFailure(timeoutFailure('identity'));
  let reserved: Ticket | undefined;
  let launchCancels = 0;
  const launchSup: HostSupervisor = {
    async start(slot) {
      reserved = { slot, generation: 1, token: randomUUID() };
      throw new LaunchUnconfirmed(reserved, launchCause);
    },
    inspect: () => ({
      state: 'unconfirmed',
      reason: 'identity-unavailable',
      helper: launchCause.record,
    }),
    cancel() {
      launchCancels += 1;
      return { state: 'unconfirmed', reason: 'identity-unavailable', helper: launchCause.record };
    },
    recover: () => reserved,
  };
  const apiLaunch = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
    {
      identity: realProbe(),
      supervisor: launchSup,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 5_000,
    },
  );
  const holdLaunch = await apiLaunch.acquire({ request: 'load' }, { label: 'strict-launch' });
  assert.deepEqual(await holdLaunch.run(dummyRun), {
    outcome: 'unconfirmed',
    reason: 'identity-unavailable',
    helper: launchCause.record,
  });
  assert.equal(launchCancels, 1);

  // Cancel via runtime_limit: once deadline passes, a failed look during cancel ends at once.
  const fakeCancel = scriptedSupervisor(
    () => ({
      state: 'unconfirmed',
      reason: 'identity-unavailable',
      helper: timeoutFailure('identity'),
    }),
    () => ({
      state: 'unconfirmed',
      reason: 'identity-unavailable',
      helper: timeoutFailure('identity'),
    }),
  );
  const apiCancel = openSlotsWith(
    { stateRoot: stateRoot(t), settings: settings({ load: 1, runtimeLimitMs: 120 }) },
    {
      identity: realProbe(),
      supervisor: fakeCancel.supervisor,
      pollMs: 20,
      lockWaitMs: 300,
      missedLookMs: 10_000,
    },
  );
  const holdCancel = await apiCancel.acquire({ request: 'load' }, { label: 'strict-cancel' });
  const outcome = await holdCancel.run(dummyRun);
  assert.equal(outcome.outcome, 'unconfirmed');
  assert.equal(fakeCancel.cancelCount, 1, 'cancel must not retry identity-unavailable');
});

function hasReceipt(root: string): boolean {
  if (!existsSync(root)) return false;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (hasReceipt(full)) return true;
    } else if (entry.name === 'receipt') {
      return true;
    }
  }
  return false;
}

test('an unconfirmed wait detaches capture pipes so the Node process exits without waiting for a job that goes on', async (t) => {
  const dir = ownedFolder('temrax-pipe-detach-');
  const latch = join(dir, 'hold-open');
  const jobDone = join(dir, 'job-done');
  const scriptDir = join(dir, 'child');
  mkdirSync(scriptDir, { recursive: true });
  writeFileSync(latch, 'open');
  t.after(async () => {
    rmSync(latch, { force: true });
    for (const end = Date.now() + 8_000; !existsSync(jobDone) && Date.now() < end;) await delay(50);
    // Wait for the detached keeper to record its receipt and exit before cleaning up the folder.
    for (const end = Date.now() + 8_000; !hasReceipt(scriptDir) && Date.now() < end;)
      await delay(50);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const slotsModule = new URL('../src/slots.ts', import.meta.url).href;
  const hostModule = new URL('../../supervisor/src/host.ts', import.meta.url).href;
  const probeModule = new URL('./support/probe.ts', import.meta.url).href;
  const worldModule = new URL('./support/world.ts', import.meta.url).href;
  const childCwd = tmpdir();
  const runner = [
    `import { hostSupervisor } from ${JSON.stringify(hostModule)};`,
    `import { openSlotsWith } from ${JSON.stringify(slotsModule)};`,
    `import { realProbe } from ${JSON.stringify(probeModule)};`,
    `import { settings } from ${JSON.stringify(worldModule)};`,
    `const latch = ${JSON.stringify(latch)};`,
    `const jobDone = ${JSON.stringify(jobDone)};`,
    `const dir = ${JSON.stringify(scriptDir)};`,
    `const jobCode = "const fs = require('node:fs'); const end = Date.now() + 4500; const tick = () => { if (!fs.existsSync(" + JSON.stringify(latch) + ") || Date.now() >= end) { fs.writeFileSync(" + JSON.stringify(jobDone) + ", '1'); process.exit(0); } setTimeout(tick, 50); }; tick();";`,
    `const supervisor = {`,
    `  start: (slot, cmd, req) => hostSupervisor.start(slot, cmd, req),`,
    `  cancel: (ticket) => hostSupervisor.cancel(ticket),`,
    `  recover: (slot) => hostSupervisor.recover(slot),`,
    `  inspect: () => ({ state: 'unconfirmed', reason: 'identity-mismatch' }),`,
    `};`,
    `const api = openSlotsWith({ stateRoot: dir, settings: settings({ load: 1 }) }, { identity: realProbe(), supervisor, pollMs: 25, lockWaitMs: 300 });`,
    `const hold = await api.acquire({ request: 'load' }, { label: 'pipe-exit' });`,
    `const outcome = await hold.run({ executable: process.execPath, cwd: ${JSON.stringify(childCwd)}, args: ['-e', jobCode] });`,
    `console.log(JSON.stringify(outcome));`,
  ].join('\n');
  const started = Date.now();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
    cwd: childCwd,
    env: process.env,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  const elapsedMs = Date.now() - started;
  const stillGoingWhenNodeExited = !existsSync(jobDone);
  // Release the background child and wait for both child and keeper before cleanup runs.
  rmSync(latch, { force: true });
  for (const end = Date.now() + 8_000; !existsSync(jobDone) && Date.now() < end;) await delay(50);
  for (const end = Date.now() + 8_000; !hasReceipt(scriptDir) && Date.now() < end;) await delay(50);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), {
    outcome: 'unconfirmed',
    reason: 'identity-mismatch',
  });
  assert.equal(
    stillGoingWhenNodeExited,
    true,
    'Node must exit while the detached background job is still going on',
  );
  assert.ok(
    elapsedMs < 2500,
    `Node waited ${elapsedMs} ms for the 4500 ms background job instead of exiting after unconfirmed`,
  );
});
