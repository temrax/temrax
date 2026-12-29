// Visibility while waiting for a slot: delayed single-line notice from the existing `queued`
// callback (`packages/slots/src/slots.ts`), holder and timestamp formatting, race/cancellation
// safety, and retirement of the misleading one-minute estimate in `cures.ts`.
import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AcquireOptions,
  AcquireRequest,
  Hold,
  QueuedWait,
  SlotStatus,
  Slots,
} from '@temrax/slots';
import { cures } from '../src/cures.ts';
import { formatSlotWaitNotice, SLOT_WAIT_NOTICE_MS, withSlotWaitNotice } from '../src/slot-wait.ts';

interface ScheduledTimer {
  readonly delayMs: number;
  cancelled: boolean;
  fire(): void;
}

function fakeScheduler() {
  const timers: ScheduledTimer[] = [];
  const schedule = (callback: () => void, delayMs: number) => {
    const entry: ScheduledTimer = {
      delayMs,
      cancelled: false,
      fire() {
        if (!entry.cancelled) callback();
      },
    };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return { timers, schedule };
}

function holdView(
  overrides: Partial<SlotStatus['holds'][number]> = {},
): SlotStatus['holds'][number] {
  return {
    acquisition: 'a'.repeat(32),
    entry: 'load',
    label: 'verify',
    slots: [1],
    holder: { pid: 41001, created: 'boot:1' },
    holderState: 'living',
    acquiredAt: '2026-12-28T00:14:12.345Z',
    deadline: '2026-12-28T01:14:12.345Z',
    running: true,
    cancel: null,
    ...overrides,
  };
}

function fakeHold(acquisition: string, entry: 'load' | 'window' = 'load'): Hold {
  return {
    acquisition,
    entry,
    slots: entry === 'load' ? [1] : [],
    deadline: Date.now() + 60_000,
    environment: Object.freeze({}),
    run: async () => ({ outcome: 'ended', exitCode: 0, output: 'complete', cancel: null }),
    cancelRequested: async () => false,
    release: async () => undefined,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test('cures.deliveryStartNotice retires the misleading one-minute estimate', () => {
  assert.ok(cures.deliveryStartNotice.length > 0);
  assert.doesNotMatch(cures.deliveryStartNotice, /\bminute|\bsecond|\bhour/iu);
  assert.match(cures.deliveryStartNotice, /Delivering this change/u);
  assert.match(cures.deliveryStartNotice, /answer.*end/iu);
});

test('formatSlotWaitNotice names who holds each slot, since when, and that nothing is wrong', () => {
  const wait: QueuedWait = { acquisition: 'c'.repeat(32), window: false };

  // Two active load holds (typical 2-slot multi-agent contention) with earlier waiters ahead.
  const twoHolds: SlotStatus = {
    revision: 7,
    holds: [
      holdView({
        acquisition: 'b'.repeat(32),
        label: 'pinned-review',
        slots: [2],
        holder: { pid: 42002, created: 'boot:2' },
        acquiredAt: '2026-12-28T00:14:40.000Z',
      }),
      holdView({
        acquisition: 'a'.repeat(32),
        label: 'verify',
        slots: [1],
        holder: { pid: 42001, created: 'boot:1' },
        acquiredAt: '2026-12-28T00:14:12.345Z',
      }),
    ],
    waiting: [
      {
        acquisition: 'd'.repeat(32),
        label: 'verify',
        request: 'load',
        arrival: 5,
        deadline: '2026-12-28T04:14:45.000Z',
        holderState: 'living',
      },
      {
        acquisition: 'e'.repeat(32),
        label: 'build',
        request: 'load',
        arrival: 6,
        deadline: '2026-12-28T04:14:50.000Z',
        holderState: 'living',
      },
      {
        acquisition: 'c'.repeat(32),
        label: 'verify',
        request: 'load',
        arrival: 7,
        deadline: '2026-12-28T04:14:55.000Z',
        holderState: 'living',
      },
    ],
    reaped: [],
  };
  const line = formatSlotWaitNotice(twoHolds, wait);
  assert.doesNotMatch(line, /[\r\n]/u);
  assert.match(line, /^Waiting for a free slot \(held by /u);
  assert.match(line, /verify pid 42001 since 2026-12-28 00:14:12 UTC/u);
  assert.match(line, /pinned-review pid 42002 since 2026-12-28 00:14:40 UTC/u);
  assert.ok(
    line.indexOf('42001') < line.indexOf('42002'),
    'holders should be ordered by earliest acquiredAt first',
  );
  assert.match(line, /, 2 ahead in queue\)\./u);
  assert.match(line, /Nothing is wrong\. This run starts automatically when a slot is free\./u);

  // Exclusive window hold.
  const windowLine = formatSlotWaitNotice(
    {
      revision: 3,
      holds: [
        holdView({
          entry: 'window',
          slots: [],
          label: 'evaluation',
          holder: { pid: 43001, created: 'boot:3' },
          acquiredAt: '2026-12-28T00:20:00.000Z',
        }),
      ],
      waiting: [],
      reaped: [],
    },
    { acquisition: 'c'.repeat(32), window: true },
  );
  assert.match(
    windowLine,
    /^Waiting for the exclusive slot \(held by evaluation pid 43001 since 2026-12-28 00:20:00 UTC\)\. Nothing is wrong/u,
  );

  // More than 4 holds are bounded on one line.
  const manyHolds: SlotStatus = {
    revision: 9,
    holds: Array.from({ length: 6 }, (_, index) =>
      holdView({
        acquisition: String(index + 1).repeat(32),
        slots: [index + 1],
        holder: { pid: 44000 + index, created: `boot:${index}` },
        acquiredAt: `2026-12-28T00:10:0${index}.000Z`,
      }),
    ),
    waiting: [],
    reaped: [],
  };
  const manyLine = formatSlotWaitNotice(manyHolds, wait);
  assert.match(manyLine, /and 2 more\)\./u);

  // Stuck ended holders do not falsely claim nothing is wrong.
  const stuckLine = formatSlotWaitNotice(
    {
      revision: 4,
      holds: [
        holdView({
          holderState: 'ended',
          label: 'verify',
          holder: { pid: 45001, created: 'boot:4' },
        }),
      ],
      waiting: [],
      reaped: [],
    },
    wait,
  );
  assert.match(stuckLine, /verify pid 45001 since 2026-12-28 00:14:12 UTC/u);
  assert.match(stuckLine, /holder ended/u);
  assert.match(stuckLine, /temrax slot status/u);
  assert.doesNotMatch(stuckLine, /Nothing is wrong/u);

  // Empty active holds with an earlier waiter, empty transition, and status-unavailable fallback.
  const behindWaiter = formatSlotWaitNotice(
    {
      revision: 5,
      holds: [],
      waiting: [
        {
          acquisition: 'd'.repeat(32),
          label: 'build',
          request: 'load',
          arrival: 4,
          deadline: '2026-12-28T04:14:45.000Z',
          holderState: 'living',
        },
        {
          acquisition: 'c'.repeat(32),
          label: 'verify',
          request: 'load',
          arrival: 5,
          deadline: '2026-12-28T04:14:50.000Z',
          holderState: 'living',
        },
      ],
      reaped: [],
    },
    wait,
  );
  assert.match(behindWaiter, /1 ahead in queue \(build\)/u);
  assert.match(behindWaiter, /Nothing is wrong/u);

  const fallback = formatSlotWaitNotice(null, { acquisition: 'c'.repeat(32), window: false });
  assert.match(fallback, /^Waiting for a free slot\. Nothing is wrong/u);

  // Control characters in synthetic values cannot break the single-line output.
  const sanitized = formatSlotWaitNotice(
    {
      revision: 2,
      holds: [holdView({ label: 'bad\nlabel', acquiredAt: '2026-12-28\r\n00:00:00Z' })],
      waiting: [],
      reaped: [],
    },
    wait,
  );
  assert.doesNotMatch(sanitized, /[\r\n\x00-\x1f]/u);
});

test('withSlotWaitNotice stays silent when admitted immediately or before the delay', async () => {
  const scheduler = fakeScheduler();
  const lines: string[] = [];
  let statusCalls = 0;

  // 1. Immediate admission: queued is never invoked.
  const immediateSlots: Slots = {
    acquire: async () => fakeHold('1'.repeat(32)),
    status: async () => {
      statusCalls += 1;
      return { revision: 1, holds: [], waiting: [], reaped: [] };
    },
    cancel: async () => ({ outcome: 'ended' }),
    reap: async () => ({ released: [], kept: [] }),
    operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
  };
  const immediate = withSlotWaitNotice(immediateSlots, (line) => lines.push(line), {
    schedule: scheduler.schedule,
  });
  await immediate.acquire({ request: 'load' }, { label: 'verify' });
  assert.equal(scheduler.timers.length, 0);
  assert.equal(statusCalls, 0);
  assert.deepEqual(lines, []);

  // 2. Queued but admitted before the delay elapses: timer is cancelled and nothing prints.
  const briefLines: string[] = [];
  const pending = deferred<Hold>();
  const briefSlots: Slots = {
    ...immediateSlots,
    acquire: async (_request, options) => {
      options.queued?.({ acquisition: '2'.repeat(32), window: false });
      return pending.promise;
    },
  };
  const brief = withSlotWaitNotice(briefSlots, (line) => briefLines.push(line), {
    schedule: scheduler.schedule,
  });
  const acquiring = brief.acquire({ request: 'load' }, { label: 'verify' });
  await flushMicrotasks();
  assert.equal(scheduler.timers.length, 1);
  assert.equal(SLOT_WAIT_NOTICE_MS, 3_000);
  assert.equal(scheduler.timers[0]!.delayMs, SLOT_WAIT_NOTICE_MS);
  assert.equal(scheduler.timers[0]!.cancelled, false);
  pending.resolve(fakeHold('2'.repeat(32)));
  await acquiring;
  assert.equal(scheduler.timers[0]!.cancelled, true);
  scheduler.timers[0]!.fire();
  await flushMicrotasks();
  assert.equal(statusCalls, 0);
  assert.deepEqual(briefLines, []);
});

test('withSlotWaitNotice emits one line after the delay, preserves caller queued callback, and handles races safely', async () => {
  const scheduler = fakeScheduler();
  const lines: string[] = [];
  const callerNotices: QueuedWait[] = [];
  const pending = deferred<Hold>();
  const activeStatus: SlotStatus = {
    revision: 3,
    holds: [
      holdView({ label: 'verify', holder: { pid: 50001, created: 'boot:1' } }),
      holdView({
        acquisition: 'b'.repeat(32),
        label: 'review',
        slots: [2],
        holder: { pid: 50002, created: 'boot:2' },
        acquiredAt: '2026-12-28T00:15:00.000Z',
      }),
    ],
    waiting: [
      {
        acquisition: '3'.repeat(32),
        label: 'verify',
        request: 'load',
        arrival: 3,
        deadline: '2026-12-28T04:15:00.000Z',
        holderState: 'living',
      },
    ],
    reaped: [],
  };
  const slots: Slots = {
    acquire: async (_request: AcquireRequest, options: AcquireOptions) => {
      options.queued?.({ acquisition: '3'.repeat(32), window: false });
      return pending.promise;
    },
    status: async () => activeStatus,
    cancel: async () => ({ outcome: 'ended' }),
    reap: async () => ({ released: [], kept: [] }),
    operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
  };

  const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), {
    delayMs: 3_000,
    schedule: scheduler.schedule,
  });
  const acquiring = wrapped.acquire(
    { request: 'load' },
    {
      label: 'verify',
      queued(wait) {
        callerNotices.push(wait);
      },
    },
  );
  await flushMicrotasks();
  assert.deepEqual(callerNotices, [{ acquisition: '3'.repeat(32), window: false }]);
  assert.equal(lines.length, 0);

  // After the delay elapses, exactly one line is shown with both holders and timestamps.
  scheduler.timers[0]!.fire();
  await flushMicrotasks();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /verify pid 50001 since 2026-12-28 00:14:12 UTC/u);
  assert.match(lines[0]!, /review pid 50002 since 2026-12-28 00:15:00 UTC/u);
  assert.match(lines[0]!, /Nothing is wrong/u);

  pending.resolve(fakeHold('3'.repeat(32)));
  await acquiring;
  assert.equal(lines.length, 1);
});

test('withSlotWaitNotice suppresses notice on abort or race with in-flight status, and survives status/show errors', async () => {
  // 1. Abort before timer fires suppresses notice.
  {
    const scheduler = fakeScheduler();
    const lines: string[] = [];
    const controller = new AbortController();
    const pending = deferred<Hold>();
    const slots: Slots = {
      acquire: async (_request, options) => {
        options.queued?.({ acquisition: '4'.repeat(32), window: false });
        return pending.promise;
      },
      status: async () => ({ revision: 1, holds: [holdView()], waiting: [], reaped: [] }),
      cancel: async () => ({ outcome: 'ended' }),
      reap: async () => ({ released: [], kept: [] }),
      operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
    };
    const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), {
      schedule: scheduler.schedule,
    });
    const acquiring = wrapped.acquire(
      { request: 'load' },
      { label: 'verify', signal: controller.signal },
    );
    await flushMicrotasks();
    controller.abort();
    assert.equal(scheduler.timers[0]!.cancelled, true);
    pending.reject(new Error('cancelled'));
    await assert.rejects(acquiring, /cancelled/u);
    assert.deepEqual(lines, []);
  }

  // 2. Admission resolving while status() is still in flight prints nothing stale.
  {
    const scheduler = fakeScheduler();
    const lines: string[] = [];
    const pendingAcquire = deferred<Hold>();
    const pendingStatus = deferred<SlotStatus>();
    const slots: Slots = {
      acquire: async (_request, options) => {
        options.queued?.({ acquisition: '5'.repeat(32), window: false });
        return pendingAcquire.promise;
      },
      status: async () => pendingStatus.promise,
      cancel: async () => ({ outcome: 'ended' }),
      reap: async () => ({ released: [], kept: [] }),
      operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
    };
    const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), {
      schedule: scheduler.schedule,
    });
    const acquiring = wrapped.acquire({ request: 'load' }, { label: 'verify' });
    await flushMicrotasks();
    scheduler.timers[0]!.fire();
    pendingAcquire.resolve(fakeHold('5'.repeat(32)));
    await acquiring;
    pendingStatus.resolve({ revision: 1, holds: [holdView()], waiting: [], reaped: [] });
    await flushMicrotasks();
    assert.deepEqual(lines, []);
  }

  // 3. Failing status() (async rejection or sync throw) falls back cleanly, and a throwing show callback never breaks acquire.
  for (const mode of ['async', 'sync'] as const) {
    const scheduler = fakeScheduler();
    const shown: string[] = [];
    const pending = deferred<Hold>();
    const slots: Slots = {
      acquire: async (_request, options) => {
        options.queued?.({ acquisition: '6'.repeat(32), window: true });
        return pending.promise;
      },
      status:
        mode === 'async'
          ? async () => {
              throw new Error('state_unreadable');
            }
          : () => {
              throw new Error('sync_unavailable');
            },
      cancel: async () => ({ outcome: 'ended' }),
      reap: async () => ({ released: [], kept: [] }),
      operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
    };
    const wrapped = withSlotWaitNotice(
      slots,
      (line) => {
        shown.push(line);
        if (mode === 'async') return Promise.reject(new Error('stderr closed'));
        throw new Error('stderr closed');
      },
      { schedule: scheduler.schedule },
    );
    const acquiring = wrapped.acquire({ request: 'exclusive' }, { label: 'verify' });
    await flushMicrotasks();
    scheduler.timers[0]!.fire();
    await flushMicrotasks();
    assert.equal(shown.length, 1, mode);
    assert.match(shown[0]!, /^Waiting for the exclusive slot\. Nothing is wrong/u, mode);
    pending.resolve(fakeHold('6'.repeat(32), 'window'));
    const hold = await acquiring;
    assert.equal(hold.acquisition, '6'.repeat(32), mode);
  }
});

test('withSlotWaitNotice suppresses notice once status shows own acquisition admitted or no longer queued', async () => {
  // Slow resource lease: slots.ts commits admission to holds before awaiting resource lease.
  {
    const scheduler = fakeScheduler();
    const lines: string[] = [];
    const ownAcquisition = '9'.repeat(32);
    const pending = deferred<Hold>();
    const slots: Slots = {
      acquire: async (_request, options) => {
        options.queued?.({ acquisition: ownAcquisition, window: false });
        return pending.promise;
      },
      status: async () => ({
        revision: 4,
        holds: [
          holdView({
            acquisition: ownAcquisition,
            label: 'build',
            holder: { pid: process.pid, created: 'boot:own' },
          }),
        ],
        waiting: [],
        reaped: [],
      }),
      cancel: async () => ({ outcome: 'ended' }),
      reap: async () => ({ released: [], kept: [] }),
      operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
    };
    const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), {
      schedule: scheduler.schedule,
    });
    const acquiring = wrapped.acquire({ request: 'load' }, { label: 'build' });
    await flushMicrotasks();
    scheduler.timers[0]!.fire();
    await flushMicrotasks();
    assert.deepEqual(lines, []);
    pending.resolve(fakeHold(ownAcquisition));
    await acquiring;
  }

  // Own acquisition already removed from waiting (e.g. dequeued/reaped while unsettled).
  {
    const scheduler = fakeScheduler();
    const lines: string[] = [];
    const ownAcquisition = 'f'.repeat(32);
    const pending = deferred<Hold>();
    const slots: Slots = {
      acquire: async (_request, options) => {
        options.queued?.({ acquisition: ownAcquisition, window: false });
        return pending.promise;
      },
      status: async () => ({
        revision: 5,
        holds: [holdView({ acquisition: 'a'.repeat(32), label: 'verify' })],
        waiting: [],
        reaped: [],
      }),
      cancel: async () => ({ outcome: 'ended' }),
      reap: async () => ({ released: [], kept: [] }),
      operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
    };
    const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), {
      schedule: scheduler.schedule,
    });
    const acquiring = wrapped.acquire({ request: 'load' }, { label: 'build' });
    await flushMicrotasks();
    scheduler.timers[0]!.fire();
    await flushMicrotasks();
    assert.deepEqual(lines, []);
    pending.resolve(fakeHold(ownAcquisition));
    await acquiring;
  }
});

test('withSlotWaitNotice works with real timers and isolates sequential acquisitions', async () => {
  const lines: string[] = [];
  const firstPending = deferred<Hold>();
  let call = 0;
  const slots: Slots = {
    acquire: async (_request, options) => {
      call += 1;
      if (call === 1) {
        options.queued?.({ acquisition: '7'.repeat(32), window: false });
        return firstPending.promise;
      }
      return fakeHold('8'.repeat(32));
    },
    status: async () => ({
      revision: 2,
      holds: [
        holdView({
          label: 'verify',
          holder: { pid: 61001, created: 'boot:61' },
          acquiredAt: '2026-12-28T00:18:00.000Z',
        }),
      ],
      waiting: [
        {
          acquisition: '7'.repeat(32),
          label: 'verify',
          request: 'load',
          arrival: 2,
          deadline: '2026-12-28T04:18:00.000Z',
          holderState: 'living',
        },
      ],
      reaped: [],
    }),
    cancel: async () => ({ outcome: 'ended' }),
    reap: async () => ({ released: [], kept: [] }),
    operatorRelease: async () => ({ outcome: 'refused', reason: 'not_held' }),
  };

  const wrapped = withSlotWaitNotice(slots, (line) => lines.push(line), { delayMs: 25 });
  const waiting = wrapped.acquire({ request: 'load' }, { label: 'verify' });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /verify pid 61001 since 2026-12-28 00:18:00 UTC/u);

  firstPending.resolve(fakeHold('7'.repeat(32)));
  await waiting;

  // Second acquisition is immediate and prints nothing more.
  await wrapped.acquire({ request: 'load' }, { label: 'verify' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lines.length, 1);
});
