import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executionDefaults } from '@temrax/core/execution';
import { hostSupervisor, type State } from '@temrax/supervisor/host';
import { openSlots, SlotRefusal, type Slots } from '../../../slots/src/index.ts';
import { privateTestFolder } from '../../../supervisor/test/support/helper-store.ts';
import type { clientAnswers } from '../../src/recordings.ts';

type Request = ReturnType<typeof clientAnswers>;
const reservedStart = fileURLToPath(new URL('reserved-start.ts', import.meta.url));

function lane(t: TestContext, request: Request) {
  const stateRoot = privateTestFolder('client-slot-');
  t.after(() => rmSync(stateRoot, { recursive: true, force: true, maxRetries: 5 }));
  const settings = {
    ...executionDefaults,
    slots: {
      ...executionDefaults.slots,
      load: 1,
      acquisitionDeadlineMs: 120_000,
      runtimeLimitMs: 120_000,
      cancelWaitMs: 120_000,
    },
  };
  const open = (cancelWaitMs = settings.slots.cancelWaitMs) =>
    openSlots({
      stateRoot,
      settings: { ...settings, slots: { ...settings.slots, cancelWaitMs } },
    });
  const original = open();
  const resume = () => (request.continuation === 'session' ? original : open());
  return { stateRoot, original, resume, open };
}

export async function replayStart(
  t: TestContext,
  request: Request,
  cut: 'interrupted' | 'uninterrupted',
) {
  const { stateRoot, resume } = lane(t, request);
  const label = request.client;
  const witness = join(stateRoot, 'launches');
  writeFileSync(witness, '');
  const script = "require('node:fs').appendFileSync('launches', process.argv[1] + '\\n')";
  const launches = () => {
    const entries = readFileSync(witness, 'utf8').split('\n').filter(Boolean);
    for (const entry of entries) assert.equal(entry, label);
    return entries.length;
  };
  const slots = resume();
  let beforeRetry: number | undefined;
  if (cut === 'interrupted') {
    const child = spawnSync(process.execPath, [reservedStart, stateRoot, label, script], {
      cwd: stateRoot,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    });
    assert.equal(child.status, 23, child.stderr);
    const [saved] = (await slots.status()).holds;
    assert.equal(saved?.label, label);
    assert.equal(saved.holderState, 'ended');
    assert.equal(saved.running, true);
    beforeRetry = launches();
    const report = await slots.reap();
    assert.deepEqual(
      report.released.map((entry) => entry.acquisition),
      [saved.acquisition],
    );
    assert.deepEqual((await resume().status()).reaped, report.released);
  }
  const hold = await slots.acquire({ request: 'load' }, { label });
  const run = await hold.run({
    executable: process.execPath,
    cwd: stateRoot,
    args: ['-e', script, label],
  });
  assert.deepEqual(run, { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null });
  await hold.release();
  const after = await resume().status();
  return {
    ...(beforeRetry === undefined ? {} : { beforeRetry }),
    reaped: after.reaped.length,
    launches: launches(),
    held: after.holds.length,
    waiting: after.waiting.length,
  };
}

// The next acquisition either enters immediately or aborts on its queue notice.
async function contender(slots: Slots) {
  const controller = new AbortController();
  try {
    const next = await slots.acquire(
      { request: 'load' },
      {
        label: 'next',
        signal: controller.signal,
        queued: () => controller.abort(),
      },
    );
    await next.release();
    return 'admitted';
  } catch (error) {
    if (!(error instanceof SlotRefusal)) throw error;
    return error.code;
  }
}

export async function replayStop(
  t: TestContext,
  request: Request,
  proof: 'confirmed' | 'unconfirmed',
) {
  const { stateRoot, original, resume, open } = lane(t, request);
  const hold = await original.acquire({ request: 'load' }, { label: request.client });
  const ready = Promise.withResolvers<void>();
  const running = hold.run(
    {
      executable: process.execPath,
      cwd: stateRoot,
      args: ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
    },
    {
      output(channel) {
        if (channel === 'stdout') ready.resolve();
      },
    },
  );
  await Promise.race([ready.promise, running.then(() => assert.fail('Job ended before STOP'))]);
  const api = resume();
  const [active] = (await api.status()).holds;
  assert.equal(active?.acquisition, hold.acquisition);
  assert.equal(active.running, true);
  const target = request.continuation === 'reopen' ? active.acquisition : hold.acquisition;

  // Lose the end answer at the supervisor boundary. Keep the real process
  // under supervision and restore cancellation for cleanup in all cases.
  const missing =
    proof === 'unconfirmed'
      ? t.mock.method(hostSupervisor, 'cancel', (): State => ({
          state: 'unconfirmed',
          reason: 'record-unreadable',
        }))
      : undefined;
  try {
    const cancel = await (missing ? open(1) : api).cancel(target);
    const result = await running;
    if (cancel.outcome === 'ended') {
      assert.equal(result.outcome, 'ended');
      assert.equal(result.cancel, 'requested');
    } else {
      assert.equal(result.outcome, 'unconfirmed');
    }
    const release = await hold.release().then(
      () => 'released',
      (error: unknown) => {
        if (!(error instanceof SlotRefusal)) throw error;
        return error.code;
      },
    );
    const admission = await contender(api);
    const status = await api.status();
    assert.equal(status.waiting.length, 0);
    if (status.holds.length) assert.equal(status.holds[0]?.acquisition, target);
    return { cancel, release, contender: admission, held: status.holds.length };
  } finally {
    missing?.mock.restore();
    if ((await api.status()).holds.some((entry) => entry.acquisition === target)) {
      assert.deepEqual(await api.cancel(target), { outcome: 'ended' });
      await running;
      await hold.release();
    }
  }
}
