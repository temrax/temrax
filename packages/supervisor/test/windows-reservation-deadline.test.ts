// Counting the Windows reservation wait against the job's own time limit: what stays of the limit
// goes to the keeper, and when nothing is left no reservation or launch takes place.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PUBLISH_PAUSE_MS,
  PUBLISH_WAIT_MS,
  publishVersion,
  variantFolder,
} from '../src/artifact.ts';
import { executionWith } from '../src/execution.ts';
import { HelperFailure } from '../src/helper.ts';
import { cancel, inspect, RESERVATION_HELD, start } from '../src/windows/index.ts';
import type { State, Ticket } from '../src/windows/index.ts';
import { windowsBuilder } from '../src/windows/provision.ts';
import { plantedHost } from './support/planted-host.ts';

const onWindows = { skip: process.platform !== 'win32' };
const repeat = (count: number, code = 'EBUSY') => Array.from({ length: count }, () => code);

function windowsWorld(t: TestContext) {
  freshHelperStore(t);
  const folder = privateTestFolder('temrax-res-deadline-');
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const ended = async (ticket: Ticket): Promise<State> => {
    for (const end = Date.now() + 120_000; ; await delay(50)) {
      const state = inspect(ticket);
      if (state.state === 'confirmed-end') return state;
      assert.ok(Date.now() < end, `the job is ${state.state}`);
    }
  };
  const references = () => {
    const refs = join(variantFolder(windowsBuilder), 'refs');
    return existsSync(refs) ? readdirSync(refs) : [];
  };
  const generations = () => readdirSync(folder).filter((name) => name.startsWith('generation-'));
  return { folder, ended, references, generations };
}

test('publishVersion bounds the Windows wait by the caller limit and preserves the 5 s default', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-publish-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const publish = (refusals: readonly string[] | { always: string }, waitMs?: number) => {
    const id = randomUUID();
    const staged = join(root, 'staged-' + id);
    const target = join(root, 'target-' + id);
    mkdirSync(staged);
    const { host, seen } = plantedHost(refusals);
    const outcome = publishVersion(staged, target, host, waitMs);
    return { outcome, seen, clock: host.now(), exists: existsSync(target) };
  };

  // Within a 2,000 ms limit: 0, 2 and 19 refusals publish at 0, 200 and 1,900 ms.
  const zero = publish([], 2000);
  assert.equal(zero.outcome, 'published');
  assert.equal(zero.clock, 0);
  assert.equal(zero.exists, true);

  const two = publish(repeat(2), 2000);
  assert.equal(two.outcome, 'published');
  assert.equal(two.clock, 200);
  assert.equal(two.seen.renames, 3);

  const nineteen = publish(repeat(19), 2000);
  assert.equal(nineteen.outcome, 'published');
  assert.equal(nineteen.clock, 1900);
  assert.equal(nineteen.seen.renames, 20);

  // At or beyond 2,000 ms (20, 21, 40 refusals): held at 2,000 ms with no further rename.
  for (const refusals of [20, 21, 40]) {
    const blocked = publish(repeat(refusals), 2000);
    assert.equal(blocked.outcome, 'held', `${refusals} refusals`);
    assert.equal(blocked.clock, 2000, `${refusals} refusals`);
    assert.equal(blocked.seen.renames, 20, `${refusals} refusals`);
    assert.equal(blocked.exists, false, `${refusals} refusals`);
  }

  // Sub-step limit (150 ms) never overshoots.
  const shortOk = publish(repeat(1), 150);
  assert.equal(shortOk.outcome, 'published');
  assert.equal(shortOk.clock, 100);
  const shortHeld = publish(repeat(2), 150);
  assert.equal(shortHeld.outcome, 'held');
  assert.deepEqual(shortHeld.seen.pauses, [100, 50]);
  assert.equal(shortHeld.clock, 150);

  // Permanent hold with default wait stops at 5,000 ms (50 pauses of 100 ms).
  const permanent = publish({ always: 'EBUSY' });
  assert.equal(permanent.outcome, 'held');
  assert.equal(permanent.clock, PUBLISH_WAIT_MS);
  assert.equal(permanent.seen.renames, PUBLISH_WAIT_MS / PUBLISH_PAUSE_MS);
});

test(
  'Windows start refuses when the reservation wait uses the whole timeout and passes only the remaining time to the keeper',
  onWindows,
  async (t) => {
    // 20, 21 and 40 refusals with timeoutMs=2000: refused before spawn, no generation or reference.
    for (const refusals of [20, 21, 40]) {
      const { folder, references, generations } = windowsWorld(t);
      const marker = join(folder, 'started.txt');
      const { host, seen } = plantedHost(repeat(refusals));
      await assert.rejects(
        start(
          folder,
          {
            executable: process.execPath,
            cwd: folder,
            args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
            timeoutMs: 2000,
          },
          randomUUID(),
          host,
        ),
        (error: unknown) =>
          error instanceof HelperFailure &&
          error.record.outcome === 'helper_start_failed' &&
          error.record.cause.call === 'reserve' &&
          error.record.cause.detail?.startsWith(RESERVATION_HELD + ':') === true,
      );
      assert.equal(seen.renames, 20, `${refusals} refusals`);
      assert.equal(host.now(), 2000, `${refusals} refusals`);
      assert.deepEqual(generations(), [], `${refusals} refusals`);
      assert.deepEqual(references(), [], `${refusals} refusals`);
      assert.equal(existsSync(marker), false, `${refusals} refusals`);
    }

    // Short hold (2 refusals = 200 ms waited, 119,800 ms left): starts and completes cleanly.
    {
      const { folder, ended, generations } = windowsWorld(t);
      const marker = join(folder, 'fast.txt');
      const { host, seen } = plantedHost(repeat(2));
      const ticket = await start(
        folder,
        {
          executable: process.execPath,
          cwd: folder,
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')`],
          timeoutMs: 120_000,
        },
        randomUUID(),
        host,
      );
      assert.equal(ticket.generation, 1);
      assert.deepEqual(seen, { renames: 3, pauses: [100, 100] });
      const state = await ended(ticket);
      assert.equal(state.state, 'confirmed-end');
      if (state.state === 'confirmed-end') assert.equal(state.exitCode, 0);
      assert.equal(existsSync(marker), true);
      assert.deepEqual(generations(), ['generation-1']);
    }

    // 19 refusals = 1,900 ms waited -> only 100 ms left for the keeper. A 1,500 ms workload must
    // be stopped by the keeper before writing done.txt (whereas the unreduced 2,000 ms lets it pass).
    {
      const { folder, ended } = windowsWorld(t);
      const done = join(folder, 'done.txt');
      const { host, seen } = plantedHost(repeat(19));
      const ticket = await start(
        folder,
        {
          executable: process.execPath,
          cwd: folder,
          args: [
            '-e',
            `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(done)}, 'late'), 10000)`,
          ],
          timeoutMs: 2000,
        },
        randomUUID(),
        host,
      );
      assert.equal(seen.renames, 20);
      assert.equal(host.now(), 1900);
      const state = await ended(ticket);
      assert.equal(state.state, 'confirmed-end');
      assert.equal(existsSync(done), false);
      if (state.state === 'confirmed-end') assert.notEqual(state.exitCode, 0);
    }
  },
);

test(
  'executionWith refuses before launching the keeper when the reservation wait exceeds the job deadline',
  onWindows,
  async (t) => {
    const { folder, references, generations } = windowsWorld(t);
    const marker = join(folder, 'never.txt');
    const { host, seen } = plantedHost(repeat(40));
    const run = executionWith(
      {
        start: (slot, command) => start(slot, command, randomUUID(), host),
        inspect,
        cancel,
      },
      folder,
    );
    const fixedNow = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => fixedNow);
    await assert.rejects(
      run({
        executable: process.execPath,
        cwd: folder,
        args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
        env: {},
        input: '',
        deadline: fixedNow + 2000,
      }),
      (error: unknown) =>
        error instanceof HelperFailure &&
        error.record.outcome === 'helper_start_failed' &&
        error.record.cause.call === 'reserve',
    );
    assert.equal(seen.renames, 20, `renames=${seen.renames}`);
    assert.equal(host.now(), 2000, `clock=${host.now()}`);
    assert.deepEqual(generations(), []);
    assert.deepEqual(references(), []);
    assert.equal(existsSync(marker), false);
  },
);

test(
  'Windows start with an explicit deadline counts time elapsed before publishVersion (such as birth/provisioning)',
  onWindows,
  async (t) => {
    // Advance host.now() by 200 ms after the entry read (simulating 200 ms spent in provision/birth
    // before publishVersion starts), then +100 ms per pause.
    const withPreRenameCost = (refusals: readonly string[], preRenameMs: number) => {
      const base = plantedHost(refusals);
      let reads = 0;
      const host: typeof base.host = {
        ...base.host,
        now: () => {
          reads += 1;
          return (reads === 1 ? 0 : preRenameMs) + base.host.now();
        },
      };
      return { host, seen: base.seen };
    };

    // 200 ms before rename + 18 or 19 EBUSY pauses at a 2,000 ms deadline -> held at 2,000 ms
    // (18 pauses), never spawning the keeper.
    for (const refusals of [18, 19]) {
      const { folder, references, generations } = windowsWorld(t);
      const marker = join(folder, 'late.txt');
      const { host, seen } = withPreRenameCost(repeat(refusals), 200);
      await assert.rejects(
        start(
          folder,
          {
            executable: process.execPath,
            cwd: folder,
            args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
            timeoutMs: 2000,
            deadline: Date.now() + 60_000,
          },
          randomUUID(),
          host,
        ),
        (error: unknown) =>
          error instanceof HelperFailure &&
          error.record.outcome === 'helper_start_failed' &&
          error.record.cause.call === 'reserve' &&
          error.record.cause.detail?.startsWith(RESERVATION_HELD + ':') === true,
      );
      assert.equal(seen.renames, 18, `${refusals} refusals`);
      assert.equal(host.now(), 2000, `${refusals} refusals`);
      assert.deepEqual(generations(), [], `${refusals} refusals`);
      assert.deepEqual(references(), [], `${refusals} refusals`);
      assert.equal(existsSync(marker), false, `${refusals} refusals`);
    }

    // 200 ms before rename + 17 EBUSY pauses -> 1,900 ms elapsed, 100 ms left for keeper:
    // a 1,500 ms workload must be terminated before writing done.txt.
    {
      const { folder, ended } = windowsWorld(t);
      const done = join(folder, 'done.txt');
      const { host, seen } = withPreRenameCost(repeat(17), 200);
      const ticket = await start(
        folder,
        {
          executable: process.execPath,
          cwd: folder,
          args: [
            '-e',
            `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(done)}, 'late'), 10000)`,
          ],
          timeoutMs: 2000,
          deadline: Date.now() + 60_000,
        },
        randomUUID(),
        host,
      );
      assert.equal(seen.renames, 18);
      assert.equal(host.now(), 1900);
      const state = await ended(ticket);
      assert.equal(state.state, 'confirmed-end');
      assert.equal(existsSync(done), false);
      if (state.state === 'confirmed-end') assert.notEqual(state.exitCode, 0);
    }
  },
);

test(
  'Windows start with an explicit deadline re-checks remaining time right before spawning the keeper after exe.checked()',
  onWindows,
  async (t) => {
    // 200 ms before publishVersion + 17 EBUSY pauses (1,900 ms) + 120 ms spent in exe.checked()
    // right before spawn = 2,020 ms (> 2,000 ms deadline). Must NOT spawn the workload.
    const { folder, ended } = windowsWorld(t);
    const marker = join(folder, 'after-checked.txt');
    const base = plantedHost(repeat(17));
    let reads = 0;
    let published = false;
    let postPublishReads = 0;
    const host: typeof base.host = {
      ...base.host,
      rename(from, to) {
        base.host.rename(from, to);
        published = true;
      },
      now: () => {
        reads += 1;
        if (reads === 1) return 0;
        if (!published) return 200 + base.host.now();
        postPublishReads += 1;
        // Post-publish read 1 (before exe.checked()): 1,900 ms (100 ms remaining).
        // Post-publish read 2 (immediately after exe.checked(), before spawn): 2,020 ms (expired).
        return 200 + base.host.now() + (postPublishReads >= 2 ? 120 : 0);
      },
    };
    await assert.rejects(
      start(
        folder,
        {
          executable: process.execPath,
          cwd: folder,
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
          timeoutMs: 2000,
          deadline: Date.now() + 60_000,
        },
        randomUUID(),
        host,
      ),
      /launch-timeout/u,
    );
    assert.equal(existsSync(marker), false);
    // The retired unbound reservation leaves the slot reusable for a subsequent start.
    const nextMarker = join(folder, 'next.txt');
    const next = await start(folder, {
      executable: process.execPath,
      cwd: folder,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(nextMarker)}, 'ok')`],
      timeoutMs: 120_000,
    });
    assert.equal(next.generation, 2);
    const state = await ended(next);
    assert.equal(state.state, 'confirmed-end');
    assert.equal(existsSync(nextMarker), true);
  },
);
