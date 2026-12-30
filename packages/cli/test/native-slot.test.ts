// How `route` waits for the shared native job directory: at once when it is free, until it is free
// when it was occupied, and no longer than the bound when it stays occupied. The inspection and the
// clock are replaced; nothing here starts a process.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NATIVE_SLOT_POLL_MS, nativeSlotOccupied, waitForNativeSlot } from '../src/native-slot.ts';
import type { NativeSlotSeams } from '../src/native-slot.ts';

const JOB_DIRECTORY = join(tmpdir(), 'invented-native-job-directory');
const BOUND_MS = 60_000;

// A clock that moves only when the wait sleeps, and an inspection that answers `occupied` for the
// first `busyChecks` checks.
function scene(busyChecks: number) {
  let now = 1_000_000;
  const checks: string[] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  const seams: NativeSlotSeams = {
    occupied: (jobDirectory) => {
      checks.push(jobDirectory);
      return checks.length <= busyChecks;
    },
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  };
  const wait = () => waitForNativeSlot(JOB_DIRECTORY, BOUND_MS, seams, (line) => lines.push(line));
  return { wait, checks, sleeps, lines };
}

test('a free native job directory: the job starts at once, without a wait or a message', async () => {
  const { wait, checks, sleeps, lines } = scene(0);
  assert.deepEqual(await wait(), { outcome: 'free', waitedMs: 0 });
  assert.deepEqual(checks, [JOB_DIRECTORY]);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(lines, []);
});

test('an occupied native job directory that becomes free: the job waits, then starts, and says so', async () => {
  const { wait, checks, sleeps, lines } = scene(3);
  assert.deepEqual(await wait(), { outcome: 'free', waitedMs: 3 * NATIVE_SLOT_POLL_MS });
  assert.equal(checks.length, 4);
  assert.deepEqual(sleeps, [NATIVE_SLOT_POLL_MS, NATIVE_SLOT_POLL_MS, NATIVE_SLOT_POLL_MS]);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /occupied by another job; waiting up to 60 s/u);
  assert.match(lines[1]!, /free after 15 s; the job starts/u);
});

test('a native job directory still occupied at the bound: the wait ends at the bound, not later', async () => {
  const { wait, checks, sleeps, lines } = scene(Number.POSITIVE_INFINITY);
  assert.deepEqual(await wait(), { outcome: 'occupied', waitedMs: BOUND_MS });
  // One check before the wait and one after each sleep; the sleeps add up to the bound exactly.
  assert.equal(
    sleeps.reduce((sum, ms) => sum + ms, 0),
    BOUND_MS,
  );
  assert.ok(sleeps.every((ms) => ms > 0 && ms <= NATIVE_SLOT_POLL_MS));
  assert.equal(checks.length, sleeps.length + 1);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /not found free within 60 s; the job does not start/u);
});

// Inspections that take time of their own: each check moves the clock by `inspectionMs`.
async function slowWait(busyChecks: number, inspectionMs: number, boundMs: number) {
  let now = 0;
  let checks = 0;
  const lines: string[] = [];
  const outcome = await waitForNativeSlot(
    JOB_DIRECTORY,
    boundMs,
    {
      occupied: () => {
        checks += 1;
        now += inspectionMs;
        return checks <= busyChecks;
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    (line) => lines.push(line),
  );
  return { outcome, lines, checks };
}

test('an inspection that ends after the bound does not count: the job does not start late', async () => {
  // Occupied at 200 ms, a sleep to the bound, then an inspection that finds it free at 1200 ms.
  const late = await slowWait(1, 200, 1000);
  assert.deepEqual(late.outcome, { outcome: 'occupied', waitedMs: 1200 });
  assert.equal(late.checks, 2);
  assert.match(late.lines.at(-1)!, /not found free within 1 s; the job does not start/u);
  // A first inspection that already ends after the bound does not count either.
  assert.deepEqual((await slowWait(0, 1500, 1000)).outcome, {
    outcome: 'occupied',
    waitedMs: 1500,
  });
  // A free answer from an inspection that ends within the bound counts, its own time included.
  assert.deepEqual((await slowWait(1, 200, 10_000)).outcome, {
    outcome: 'free',
    waitedMs: 200 + NATIVE_SLOT_POLL_MS + 200,
  });
});

test('a bound that is not a whole number of polls: the last sleep is cut to the bound', async () => {
  const sleeps: number[] = [];
  let now = 0;
  const outcome = await waitForNativeSlot(
    JOB_DIRECTORY,
    NATIVE_SLOT_POLL_MS + 1,
    {
      occupied: () => true,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    },
    () => undefined,
  );
  assert.deepEqual(outcome, { outcome: 'occupied', waitedMs: NATIVE_SLOT_POLL_MS + 1 });
  assert.deepEqual(sleeps, [NATIVE_SLOT_POLL_MS, 1]);
});

test('a native job directory that does not exist holds no job', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-native-slot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(nativeSlotOccupied(join(root, 'missing'), process.platform), false);
});

test('structured occupation seam inspects once per poll and returns holder details on timeout', async () => {
  let now = 0;
  let occupiedCalls = 0;
  let occupationCalls = 0;
  const details = {
    slot: JOB_DIRECTORY,
    generation: 9,
    since: '2026-12-29T19:00:00.000Z',
    state: 'running' as const,
    reason: null,
  };
  const outcome = await waitForNativeSlot(
    JOB_DIRECTORY,
    NATIVE_SLOT_POLL_MS,
    {
      occupied: () => {
        occupiedCalls += 1;
        return true;
      },
      occupation: () => {
        occupationCalls += 1;
        return details;
      },
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    () => undefined,
  );
  assert.deepEqual(outcome, {
    outcome: 'occupied',
    waitedMs: NATIVE_SLOT_POLL_MS,
    occupation: details,
  });
  assert.equal(occupiedCalls, 0);
  assert.equal(occupationCalls, 2);
});
