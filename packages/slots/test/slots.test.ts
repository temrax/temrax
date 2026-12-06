import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  slotStateLocation,
  type BoundResource,
  type ResourceAdapter,
  type ExecutionSettings,
  type SlotBackend,
} from '@temrax/core/execution';
import { parseSlotState } from '@temrax/schema/slot-state';
import { openSlotsWith, type Slots } from '../src/slots.ts';
import { SlotRefusal } from '../src/refusal.ts';
import { fileSlotBackend } from '../src/file-backend.ts';
import { realProbe } from './support/probe.ts';
import { acquisition, invented, record, settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const linux = process.platform !== 'win32';
function open(t: TestContext, slots: Parameters<typeof settings>[0] = {}, extra = {}) {
  const root = stateRoot(t);
  const effective = settings(slots);
  const api = openSlotsWith(
    { stateRoot: root, settings: effective, ...extra },
    { identity: realProbe(), pollMs: 20, lockWaitMs: 300 },
  );
  const location = slotStateLocation(root, effective.slots.stateDir);
  return { api, root, location, effective };
}
/**
 * A second API on the same state root whose acquisition deadline and lock wait are 60 s: for the
 * operations a test expects to proceed at once, so a short deadline or lock wait under test never
 * races a slow host's first round or its helper. The 60 s only end a wait a defect would leave
 * hanging.
 */
function beside(root: string, slots: Parameters<typeof settings>[0] = {}) {
  return openSlotsWith(
    { stateRoot: root, settings: settings({ ...slots, acquisitionDeadlineMs: 60000 }) },
    { identity: realProbe(), pollMs: 20, lockWaitMs: 60000 },
  );
}
async function refused(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error) => error instanceof SlotRefusal && error.code === code);
}
const load = { request: 'load' } as const;
const exclusive = { request: 'exclusive' } as const;
const label = { label: 'toy' };
const pending = <T>(promise: Promise<T>) => {
  const box: { value?: T; error?: unknown; settled: boolean } = { settled: false };
  promise.then(
    (value) => Object.assign(box, { value, settled: true }),
    (error) => Object.assign(box, { error, settled: true }),
  );
  return box;
};
const until = async (accepts: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!accepts()) {
    if (Date.now() > deadline) throw new Error('test-observation-deadline');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

test(
  'the twin within capacity: N contenders are admitted at once on distinct slots',
  helperOptions(),
  async (t) => {
    const { api } = open(t, { load: 3, lanes: 2 });
    const first = await api.acquire({ request: 'load', lanes: 2 }, label);
    const second = await api.acquire(load, label);
    assert.deepEqual([first.slots, second.slots], [[1, 2], [3]]);
    const status = await api.status();
    assert.deepEqual(
      status.holds.map((hold) => [hold.slots, hold.holderState]),
      [
        [[1, 2], 'living'],
        [[3], 'living'],
      ],
    );
    await first.release();
    await second.release();
    assert.equal((await api.status()).holds.length, 0);
  },
);

test(
  'N+1: the contender beyond N waits until its deadline and leaves the queue',
  helperOptions(),
  async (t) => {
    const { api, root } = open(t, { load: 2, acquisitionDeadlineMs: 300 });
    const holders = beside(root, { load: 2 });
    const holds = [await holders.acquire(load, label), await holders.acquire(load, label)];
    const started = Date.now();
    await refused(api.acquire(load, label), 'deadline_passed');
    assert.ok(Date.now() - started >= 300);
    assert.equal((await api.status()).waiting.length, 0);
    for (const hold of holds) await hold.release();
  },
);

test('a waiting contender is admitted when a holder releases', helperOptions(), async (t) => {
  const { api } = open(t, { load: 1 });
  const holder = await api.acquire(load, label);
  // The waiter is checked once its own notice says it joined the queue, not after a fixed pause.
  let joined = false;
  const waiter = pending(api.acquire(load, { ...label, queued: () => void (joined = true) }));
  await until(() => joined || waiter.settled, 60000);
  assert.equal(waiter.settled, false);
  assert.equal((await api.status()).waiting.length, 1);
  await holder.release();
  await until(() => waiter.settled);
  assert.deepEqual(waiter.value?.slots, [1]);
  await waiter.value!.release();
});

test(
  'load slots and the window exclude each other in both acquisition orders',
  helperOptions(),
  async (t) => {
    const { api } = open(t, { load: 2 });
    // Load first: the window waits for the last load hold.
    const loaded = [await api.acquire(load, label), await api.acquire(load, label)];
    const windowed = pending(api.acquire(exclusive, label));
    await settle();
    await loaded[0]!.release();
    await settle();
    assert.equal(windowed.settled, false, 'one load hold still blocks the window');
    await loaded[1]!.release();
    await until(() => windowed.settled);
    assert.equal(windowed.value?.entry, 'window');
    // Window first: a load request waits for the window.
    const after = pending(api.acquire(load, label));
    await settle();
    assert.equal(after.settled, false);
    await windowed.value!.release();
    await until(() => after.settled);
    assert.deepEqual(after.value?.slots, [1]);
    await after.value!.release();
  },
);

test('no contender overtakes an earlier one, whatever it requests', helperOptions(), async (t) => {
  const { api } = open(t, { load: 2, lanes: 2 });
  const holds = [await api.acquire(load, label), await api.acquire(load, label)];
  const order: string[] = [];
  const wide = api.acquire({ request: 'load', lanes: 2 }, { label: 'wide' });
  void wide.then(() => order.push('wide'));
  await settle();
  const narrow = api.acquire(load, { label: 'narrow' });
  void narrow.then(() => order.push('narrow'));
  await settle();
  await holds[0]!.release();
  await settle();
  // One slot is free: enough for the later narrow request, not for the earlier wide one.
  assert.deepEqual([...order], []);
  await holds[1]!.release();
  const admitted = await wide;
  await settle();
  assert.deepEqual([...order], ['wide']);
  await admitted.release();
  await (await narrow).release();
  assert.deepEqual([...order], ['wide', 'narrow']);
  // An earlier exclusive request is not overtaken by a later load request either.
  const held = await api.acquire(load, label);
  const windowed = api.acquire(exclusive, { label: 'window' });
  void windowed.then(() => order.push('window'));
  await settle();
  const late = api.acquire(load, { label: 'late' });
  void late.then(() => order.push('late'));
  await settle();
  assert.deepEqual(order.slice(2), [], 'a free load slot does not let the later request pass');
  await held.release();
  await (await windowed).release();
  await (await late).release();
  assert.deepEqual(order.slice(2), ['window', 'late']);
});

test(
  'requests outside the configuration refuse before anything is written',
  helperOptions(),
  async (t) => {
    const { api, location } = open(t, { load: 2, lanes: 1, exclusive: false });
    await refused(api.acquire(exclusive, label), 'window_not_offered');
    await refused(api.acquire({ request: 'load', lanes: 2 }, label), 'invalid_request');
    await refused(api.acquire({ request: 'load', lanes: 0 }, label), 'invalid_request');
    await refused(api.acquire(load, { label: 'Not-a-label' }), 'invalid_request');
    await refused(api.acquire(load, { label: 'toy', resources: ['absent'] }), 'invalid_request');
    assert.equal(existsSync(join(location, 'state.json')), false);
  },
);

test('an aborted wait leaves the queue with the reason cancelled', helperOptions(), async (t) => {
  const { api } = open(t, { load: 1 });
  const holder = await api.acquire(load, label);
  const abort = new AbortController();
  const waiter = pending(api.acquire(load, { label: 'toy', signal: abort.signal }));
  await settle();
  abort.abort();
  await until(() => waiter.settled);
  assert.ok(waiter.error instanceof SlotRefusal && waiter.error.code === 'cancelled');
  assert.equal((await api.status()).waiting.length, 0);
  await holder.release();
});

test(
  'the slot parameters act separately (REQ-SUP-005)',
  helperOptions({ timeout: 120000 }),
  async (t) => {
    // Slot count and lanes.
    const a = open(t, { load: 3, lanes: 1 });
    await refused(a.api.acquire({ request: 'load', lanes: 2 }, label), 'invalid_request');
    const three = [];
    for (let n = 0; n < 3; n++) three.push(await a.api.acquire(load, label));
    assert.deepEqual(
      three.map((hold) => hold.slots[0]),
      [1, 2, 3],
    );
    for (const hold of three) await hold.release();
    // Acquisition deadline alone decides how long a contender waits: at least its own deadline, and
    // not the 600 s runtime limit beside it, which the test timeout of 120 s would show. The holder
    // comes through a second API on the same state, so the short deadline applies to the waiter only.
    const b = open(t, { load: 1, acquisitionDeadlineMs: 250, runtimeLimitMs: 600000 });
    const calledAt = Date.now();
    const held = await beside(b.root, { load: 1, runtimeLimitMs: 600000 }).acquire(load, label);
    const admittedBy = Date.now();
    const started = Date.now();
    await refused(b.api.acquire(load, label), 'deadline_passed');
    const waited = Date.now() - started;
    assert.ok(waited >= 250, String(waited));
    // Runtime limit alone sets the hold's deadline: the limit counted from the admission.
    assert.ok(
      held.deadline >= calledAt + 600000 && held.deadline <= admittedBy + 600000,
      `deadline ${held.deadline - calledAt} ms after the call`,
    );
    // The cancel wait alone bounds how long cancel waits for an end it cannot confirm.
    const c = open(t, { load: 1, cancelWaitMs: 300 });
    const idle = await c.api.acquire(load, label);
    const before = Date.now();
    assert.deepEqual(await c.api.cancel(idle.acquisition), {
      outcome: 'unconfirmed',
      reason: 'end_unconfirmed',
    });
    assert.ok(Date.now() - before >= 300);
    assert.equal(await idle.cancelRequested(), true);
    await idle.release();
    await held.release();
  },
);

test(
  'cancel of an unknown acquisition is refused and changes nothing',
  helperOptions(),
  async (t) => {
    const { api } = open(t);
    assert.deepEqual(await api.cancel(acquisition(1)), { outcome: 'refused', reason: 'not_held' });
    assert.deepEqual(await api.cancel('../escape'), { outcome: 'refused', reason: 'not_held' });
  },
);

function stubAdapter(
  calls: string[],
  answers: { lease?: 'leased' | 'refused'; end?: 'ended' | 'unconfirmed' } = {},
) {
  const adapter: ResourceAdapter = {
    provider: 'none',
    adapterVersion: 1,
    async lease(request) {
      calls.push(`lease ${request.resource.name} ${request.holder.entry}`);
      return answers.lease === 'refused'
        ? { outcome: 'refused', reason: 'unavailable' }
        : { outcome: 'leased', lease: 'toy-lease-1', environment: { TOY_RESOURCE: 'on' } };
    },
    async release(resource, _holder, lease) {
      calls.push(`release ${resource.name} ${lease}`);
      return answers.end === 'unconfirmed'
        ? { outcome: 'unconfirmed', reason: 'end_unconfirmed' }
        : { outcome: 'ended' };
    },
    async status() {
      return { available: true, leases: [], reason: null };
    },
    async cancel() {
      return { outcome: 'ended' };
    },
    async reap(resource, _holder, lease) {
      calls.push(`reap ${resource.name} ${lease}`);
      return answers.end === 'unconfirmed'
        ? { outcome: 'unconfirmed', reason: 'end_unconfirmed' }
        : { outcome: 'ended' };
    },
  };
  const resource = { name: 'toy', provider: 'none' } as const;
  return new Map<string, BoundResource>([['toy', { resource, adapter }]]);
}

test(
  'a resource is leased for the hold, recorded, and released only on ended',
  helperOptions(),
  async (t) => {
    const calls: string[] = [];
    const { api, location } = open(t, {}, { resources: stubAdapter(calls) });
    const hold = await api.acquire(load, { label: 'toy', resources: ['toy'] });
    assert.deepEqual(hold.environment, { TOY_RESOURCE: 'on' });
    const stored = parseSlotState(readFileSync(join(location, 'state.json'), 'utf8'));
    assert.deepEqual(stored.load[0]!.leases, [
      { resource: 'toy', provider: 'none', adapterVersion: 1, lease: 'toy-lease-1' },
    ]);
    assert.ok(!readFileSync(join(location, 'state.json'), 'utf8').includes('TOY_RESOURCE'));
    await hold.release();
    assert.deepEqual(calls, ['lease toy load', 'release toy toy-lease-1']);

    const held: string[] = [];
    const stuck = open(t, {}, { resources: stubAdapter(held, { end: 'unconfirmed' }) });
    const kept = await stuck.api.acquire(load, { label: 'toy', resources: ['toy'] });
    await refused(kept.release(), 'end_unconfirmed');
    assert.equal((await stuck.api.status()).holds.length, 1, 'an unconfirmed lease keeps the hold');

    const refusedCalls: string[] = [];
    const none = open(t, {}, { resources: stubAdapter(refusedCalls, { lease: 'refused' }) });
    await refused(none.api.acquire(load, { label: 'toy', resources: ['toy'] }), 'resource_refused');
    assert.equal((await none.api.status()).holds.length, 0);
    assert.deepEqual(refusedCalls, ['lease toy load', 'reap toy null']);
  },
);

function writeRecord(location: string, text: string) {
  mkdirSync(location, { recursive: true });
  writeFileSync(join(location, 'state.json'), text);
}
const deadHolder = () => invented(4194000, linux);
const holdOf = (n: number, holder: { pid: number; created: string }, slots = [1]) => ({
  acquisition: acquisition(n),
  holder,
  label: 'toy',
  slots,
  acquiredAt: '2026-01-01T00:00:00.000Z',
  deadline: '2026-01-01T01:00:00.000Z',
  job: null,
  leases: [] as never[],
  cancel: null,
});

test(
  'only reap releases the slot of an ended holder; a living holder is kept',
  helperOptions(),
  async (t) => {
    const calls: string[] = [];
    const { api, location, root } = open(
      t,
      { load: 2, acquisitionDeadlineMs: 300 },
      {
        resources: stubAdapter(calls),
      },
    );
    const me = realProbe().current();
    const crashed = {
      ...holdOf(1, deadHolder()),
      leases: [{ resource: 'toy', provider: 'none' as const, adapterVersion: 1, lease: null }],
    };
    writeRecord(
      location,
      JSON.stringify(record({ revision: 3, load: [crashed, holdOf(2, me, [2])] })),
    );
    // The crashed holder's slot stays taken until reap: a newcomer is refused at its deadline.
    await refused(api.acquire(load, label), 'deadline_passed');
    const report = await api.reap();
    assert.deepEqual(
      report.released.map((entry) => [entry.acquisition, entry.entry, entry.reason]),
      [[acquisition(1), 'load', 'holder_ended']],
    );
    assert.deepEqual(report.kept, [
      { acquisition: acquisition(2), entry: 'load', reason: 'holder_living' },
    ]);
    assert.deepEqual(calls, ['reap toy null']);
    const after = await beside(root, { load: 2 }).acquire(load, label);
    assert.deepEqual(after.slots, [1]);
    const status = await api.status();
    assert.deepEqual(
      status.reaped.map((entry) => entry.acquisition),
      [acquisition(1)],
    );
    await after.release();
  },
);

test(
  'reap keeps a hold whose holder cannot be identified or whose lease end is unconfirmed',
  helperOptions(),
  async (t) => {
    const calls: string[] = [];
    const { api, location } = open(
      t,
      { load: 2 },
      {
        resources: stubAdapter(calls, { end: 'unconfirmed' }),
      },
    );
    const foreign = invented(4194001, !linux); // the other platform's form: never provable here
    const leased = {
      ...holdOf(2, deadHolder(), [2]),
      leases: [{ resource: 'toy', provider: 'none' as const, adapterVersion: 1, lease: 'toy-1' }],
    };
    writeRecord(
      location,
      JSON.stringify(record({ revision: 2, load: [holdOf(1, foreign), leased] })),
    );
    const report = await api.reap();
    assert.deepEqual(report.released, []);
    assert.deepEqual(
      report.kept.map((entry) => entry.reason),
      ['holder_unknown', 'lease_unconfirmed'],
    );
    assert.equal((await api.status()).holds.length, 2);
  },
);

test(
  'reap removes an ended contender from the queue so it blocks nobody',
  helperOptions(),
  async (t) => {
    const { api, location } = open(t, { load: 1 });
    const contender = {
      acquisition: acquisition(5),
      holder: deadHolder(),
      label: 'toy',
      request: 'exclusive',
      arrival: 1,
      arrivedAt: '2026-01-01T00:00:00.000Z',
      deadline: '2999-01-01T00:00:00.000Z',
    };
    writeRecord(location, JSON.stringify(record({ revision: 1, waiting: [contender as never] })));
    // An ended earlier contender does not block, even before reap removes it.
    const hold = await api.acquire(load, label);
    await hold.release();
    const report = await api.reap();
    assert.deepEqual(
      report.released.map((entry) => entry.entry),
      ['waiting'],
    );
    assert.equal((await api.status()).waiting.length, 0);
  },
);

// Claim 8 at the state-file boundary: an invalid record, an unknown version and any text that
// is not the record exactly refuse and are never overwritten; the valid twin is accepted.
test(
  'the state file is read exactly and an unreadable record is never replaced',
  helperOptions(),
  async (t) => {
    const valid = JSON.stringify(record({ revision: 1 }));
    const cases: [string, string | Buffer][] = [
      ['invalid JSON', '{'],
      ['unknown version', valid.replace('"schemaVersion":1', '"schemaVersion":2')],
      ['fractional version', valid.replace('"schemaVersion":1', '"schemaVersion":1.5')],
      ['unknown key', valid.replace('"revision":1', '"revision":1,"extra":true')],
      ['duplicate key', valid.replace('"revision":1', '"revision":1,"revision":2')],
      ['byte order mark', '﻿' + valid],
      ['not UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
      [
        'window beside load',
        JSON.stringify(
          record({
            revision: 1,
            load: [holdOf(1, deadHolder())],
            window: { ...holdOf(2, deadHolder()), slots: undefined } as never,
          }),
        ),
      ],
    ];
    for (const [name, text] of cases) {
      const { api, location } = open(t);
      mkdirSync(location, { recursive: true });
      writeFileSync(join(location, 'state.json'), text);
      const before = readFileSync(join(location, 'state.json'));
      await refused(api.acquire(load, label), 'state_unreadable');
      await refused(api.status(), 'state_unreadable');
      await refused(api.reap(), 'state_unreadable');
      assert.deepEqual(readFileSync(join(location, 'state.json')), before, name);
    }
    const { api, location } = open(t);
    writeRecord(location, valid);
    const hold = await api.acquire(load, label);
    assert.equal((await api.status()).revision, 2);
    await hold.release();
  },
);

// Claim 8 at the lock-file boundary: a lock is removed only when the supervisor proves its
// owner ended; a living owner, an unprovable owner or a lock file that names no owner exactly
// keeps the lock, and the caller gives up with state_busy.
test('a lock file goes only when its owner is proven ended', helperOptions(), async (t) => {
  const me = realProbe().current();
  const lockText = (token: string, owner: { pid: number; created: string }) =>
    [token, owner.pid, owner.created].join('\n');
  const kept: [string, (token: string) => string][] = [
    ['living owner', (token) => lockText(token, me)],
    ['other platform form', (token) => lockText(token, invented(4194002, !linux))],
    ['wrong token', () => lockText(randomUUID(), deadHolder())],
    ['extra line', (token) => lockText(token, deadHolder()) + '\n'],
  ];
  for (const [name, content] of kept) {
    const { api, location } = open(t);
    mkdirSync(location, { recursive: true });
    const token = randomUUID();
    writeFileSync(join(location, `lock-${token}`), content(token));
    await refused(api.status(), 'state_busy');
    assert.ok(existsSync(join(location, `lock-${token}`)), name);
  }
  const named = open(t);
  mkdirSync(named.location, { recursive: true });
  writeFileSync(join(named.location, 'lock-toy'), lockText('toy', deadHolder()));
  await refused(named.api.status(), 'state_busy');
  // The twin: a lock left by an ended owner is removed and the operation proceeds. Asking the
  // supervisor whether the owner ended may take a slow host longer than the short lock wait of
  // the refusals above, so the twin waits up to 60 s for the lock.
  const { root, location } = open(t);
  mkdirSync(location, { recursive: true });
  const token = randomUUID();
  writeFileSync(join(location, `lock-${token}`), lockText(token, deadHolder()));
  const hold = await beside(root).acquire(load, label);
  assert.deepEqual(
    readdirSync(location).filter((name) => name.startsWith('lock-')),
    [],
  );
  await hold.release();
});

test('the state location and the job directories never meet', helperOptions(), (t) => {
  const root = stateRoot(t);
  const effective: ExecutionSettings = settings();
  const location = slotStateLocation(root, effective.slots.stateDir);
  void openSlotsWith({ stateRoot: root, settings: effective }, { identity: realProbe() });
  assert.equal(location, join(root, 'execution', 'default'));
  // Job directories live in `<location>.jobs`; a state folder name never holds a dot.
  assert.ok(!join(root, 'execution', 'default.jobs').startsWith(location + '\\'));
  assert.ok(!join(root, 'execution', 'default.jobs').startsWith(location + '/'));
  assert.throws(() => slotStateLocation(root, 'default.jobs'));
});

test(
  'an earlier contender blocks while it lives and waits, not after its own deadline',
  helperOptions(),
  async (t) => {
    const me = realProbe().current();
    const contender = (deadline: string) => ({
      acquisition: acquisition(6),
      holder: me,
      label: 'toy',
      request: 'load',
      lanes: 1,
      arrival: 1,
      arrivedAt: '2026-01-01T00:00:00.000Z',
      deadline,
    });
    const waiting = open(t, { load: 1, acquisitionDeadlineMs: 300 });
    writeRecord(
      waiting.location,
      JSON.stringify(
        record({ revision: 1, waiting: [contender('2999-01-01T00:00:00.000Z') as never] }),
      ),
    );
    await refused(waiting.api.acquire(load, label), 'deadline_passed');
    // Admitted at once: its own deadline is long, so only the expired contender could hold it back.
    const expired = open(t, { load: 1, acquisitionDeadlineMs: 60000 });
    writeRecord(
      expired.location,
      JSON.stringify(
        record({ revision: 1, waiting: [contender('2026-01-01T00:30:00.000Z') as never] }),
      ),
    );
    const hold = await expired.api.acquire(load, label);
    await hold.release();
  },
);

test(
  'a contender past its deadline is refused even when room appeared while it slept',
  helperOptions(),
  async (t) => {
    // The contender's deadline is long enough for it to reach its sleep on a slow host; nothing below
    // races it. It sleeps in `delay(min(pollMs, deadline - now))`, so that its next state read is the
    // one after its wake. The test observes that sleep by the contender's own state reads (the read
    // after its queue notice is the last one before the sleep), makes room while it sleeps, holds the
    // read after its wake until the deadline has passed (a lower bound on the clock), and only then
    // lets the contender read the freed state: a late wake with room is what the case is about.
    const { api, root, effective } = open(t, { load: 1, acquisitionDeadlineMs: 1000 });
    const file = fileSlotBackend(slotStateLocation(root, effective.slots.stateDir), realProbe(), {
      lockWaitMs: 300,
    });
    let queued = false;
    let asleep = false;
    let woke = false;
    let wakeRead!: () => void;
    const late = new Promise<void>((resolve) => (wakeRead = resolve));
    const backend: SlotBackend = {
      kind: file.kind,
      async read() {
        if (asleep) {
          woke = true;
          await late;
        }
        const text = await file.read();
        // Everything the contender does after this read, up to its sleep, runs before this callback.
        if (queued && !asleep) setImmediate(() => void (asleep = true));
        return text;
      },
      compareAndSet: (expected, next) => file.compareAndSet(expected, next),
    };
    const sleepy = openSlotsWith(
      { stateRoot: root, settings: effective, backend },
      { identity: realProbe(), pollMs: 20000, lockWaitMs: 300 },
    );
    const holder = await beside(root, { load: 1 }).acquire(load, label);
    const stop = new AbortController();
    const waiter = pending(
      sleepy.acquire(load, { ...label, queued: () => void (queued = true), signal: stop.signal }),
    );
    try {
      await until(() => asleep || waiter.settled, 60000);
      assert.equal(waiter.settled, false, 'the contender reached its sleep before its deadline');
      await holder.release();
      // The sleep ends at the deadline; the 10 s only end a wait a defect (a sleep of the whole poll
      // interval) would leave hanging.
      await until(() => woke, 10000);
      const entry = (await api.status()).waiting[0];
      assert.ok(entry, 'the contender is in the queue');
      await until(() => Date.now() > Date.parse(entry.deadline));
      wakeRead();
      await until(() => waiter.settled);
      assert.ok(waiter.error instanceof SlotRefusal && waiter.error.code === 'deadline_passed');
      assert.equal((await api.status()).holds.length, 0);
    } finally {
      // A failing case leaves nothing behind: the gate opens, the contender is aborted and ends, and a
      // hold it may have been given goes.
      wakeRead();
      stop.abort();
      await until(() => waiter.settled);
      await waiter.value?.release();
    }
  },
);

test('a hold runs or releases one step at a time in its process', helperOptions(), async (t) => {
  const calls: string[] = [];
  const resources = stubAdapter(calls);
  const slow = resources.get('toy')!;
  const adapter = {
    ...slow.adapter,
    async release(...args: Parameters<ResourceAdapter['release']>) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return slow.adapter.release(...args);
    },
  };
  const { api, root } = open(
    t,
    { load: 1 },
    {
      resources: new Map([['toy', { resource: slow.resource, adapter }]]),
    },
  );
  // A release that started refuses a run; it completes.
  const first = await api.acquire(load, { label: 'toy', resources: ['toy'] });
  const releasing = first.release();
  await refused(
    first.run({ executable: process.execPath, cwd: root, args: ['-e', ''] }),
    'not_held',
  );
  await releasing;
  await refused(first.release(), 'not_held');
  // A run that started refuses a release, even before its job is recorded.
  const second = await api.acquire(load, label);
  const running = second.run({
    executable: process.execPath,
    cwd: root,
    args: ['-e', 'setTimeout(() => {}, 600000)'],
  });
  await refused(second.release(), 'run_active');
  for (;;) {
    const status = await api.status();
    if (status.holds[0]?.running) break;
    await settle();
  }
  assert.deepEqual(await api.cancel(second.acquisition), { outcome: 'ended' });
  assert.equal((await running).outcome, 'ended');
  await second.release();
});

test('the latest job is never older than the job the record names', helperOptions(), async (t) => {
  const tokens = [randomUUID(), randomUUID(), randomUUID()];
  let newest = { generation: 1, token: tokens[0]! };
  const supervisor = {
    async start(): Promise<never> {
      throw new Error('not used');
    },
    inspect: () => ({
      state: 'confirmed-end' as const,
      root: invented(4194003, linux),
      exitCode: 0,
      output: 'complete' as const,
      lostBytes: 0,
    }),
    cancel: () => {
      throw new Error('not used');
    },
    recover: (slot: string) => ({ slot, ...newest }),
  };
  const root = stateRoot(t);
  const effective = settings({ load: 2 });
  const api = openSlotsWith(
    { stateRoot: root, settings: effective },
    { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
  );
  const location = slotStateLocation(root, effective.slots.stateDir);
  const crashed = { ...holdOf(1, deadHolder()), job: { generation: 2, token: tokens[1]! } };
  writeRecord(location, JSON.stringify(record({ revision: 1, load: [crashed] })));
  mkdirSync(join(location + '.jobs', acquisition(1)), { recursive: true });
  const kept = async () => (await api.reap()).kept.map((entry) => entry.reason);
  // The newest generation is lost: an older ended one proves nothing about the recorded job.
  assert.deepEqual(await kept(), ['run_unconfirmed']);
  // The recorded generation under another token is another job.
  newest = { generation: 2, token: tokens[2]! };
  assert.deepEqual(await kept(), ['run_unconfirmed']);
  // The recorded job itself, or a newer one a crash left unrecorded, decides.
  newest = { generation: 3, token: tokens[2]! };
  const report = await api.reap();
  assert.deepEqual(
    report.released.map((entry) => entry.acquisition),
    [acquisition(1)],
  );
});

/** A supervisor the test steers: generation 1 ended, a start that waits until it is let go. */
function steeredSupervisor() {
  const tokens = [randomUUID(), randomUUID()];
  const states = new Map<number, 'running' | 'ended'>([[1, 'ended']]);
  let newest = 1;
  let letGo!: () => void;
  const gate = new Promise<void>((resolve) => (letGo = resolve));
  const calls: string[] = [];
  const ended = {
    state: 'confirmed-end' as const,
    root: invented(4194004, linux),
    exitCode: 0,
    output: 'complete' as const,
    lostBytes: 0,
  };
  const ticket = (slot: string, generation: number) => ({
    slot,
    generation,
    token: tokens[generation - 1]!,
  });
  const supervisor = {
    async start(slot: string) {
      calls.push('start');
      await gate;
      newest = 2;
      states.set(2, 'running');
      return ticket(slot, 2);
    },
    inspect: (job: { generation: number }) =>
      states.get(job.generation) === 'ended' ? ended : { state: 'running' as const },
    cancel: (job: { generation: number }) => {
      calls.push(`cancel ${job.generation}`);
      states.set(job.generation, 'ended');
      return ended;
    },
    recover: (slot: string) => ticket(slot, newest),
  };
  return { supervisor, letGo, calls };
}

test(
  'a cancel that meets a starting run never reports its end before the run ended',
  helperOptions(),
  async (t) => {
    const steered = steeredSupervisor();
    const root = stateRoot(t);
    const effective = settings({ load: 1, cancelWaitMs: 400 });
    const api = openSlotsWith(
      { stateRoot: root, settings: effective },
      { identity: realProbe(), supervisor: steered.supervisor, pollMs: 20, lockWaitMs: 300 },
    );
    const hold = await api.acquire(load, label);
    mkdirSync(join(slotStateLocation(root, 'default') + '.jobs', hold.acquisition), {
      recursive: true,
    });
    // The hold ran before (generation 1 ended); a new run reserves its start and waits in start.
    const running = hold.run({ executable: process.execPath, cwd: root, args: [] });
    await until(() => steered.calls.includes('start'));
    assert.equal((await api.status()).holds[0]!.running, true);
    // The launch began only after the not-started marker went.
    assert.equal(
      existsSync(
        join(slotStateLocation(root, 'default') + '.jobs', hold.acquisition, 'unstarted-2'),
      ),
      false,
    );
    // The previous job has ended, but the starting one is not known yet: no end to report.
    assert.deepEqual(await api.cancel(hold.acquisition), {
      outcome: 'unconfirmed',
      reason: 'end_unconfirmed',
    });
    await refused(hold.release(), 'run_active');
    // Let the start finish: the holder records the job, sees the cancellation and stops it.
    steered.letGo();
    const outcome = await running;
    assert.equal(outcome.outcome, 'ended');
    assert.equal(outcome.outcome === 'ended' && outcome.cancel, 'requested');
    assert.ok(steered.calls.includes('cancel 2'));
    assert.deepEqual(await api.cancel(hold.acquisition), { outcome: 'ended' });
    await hold.release();
  },
);

test(
  'a reserved start of an ended holder is no run only while its not-started marker stands',
  helperOptions(),
  async (t) => {
    const zero = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
    const ended = {
      state: 'confirmed-end' as const,
      root: invented(4194005, linux),
      exitCode: 0,
      output: 'complete' as const,
      lostBytes: 0,
    };
    const earlier = randomUUID();
    // Each job directory holds generation 1, ended; generation 2 was reserved by a holder that died.
    const supervisor = {
      async start(): Promise<never> {
        throw new Error('not used');
      },
      inspect: () => ended,
      cancel: () => ended,
      recover: (slot: string) => ({ slot, generation: 1, token: earlier }),
    };
    const root = stateRoot(t);
    const effective = settings({ load: 3 });
    const api = openSlotsWith(
      { stateRoot: root, settings: effective },
      { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
    );
    const location = slotStateLocation(root, effective.slots.stateDir);
    const reservation = (n: number) => ({
      ...holdOf(n, deadHolder(), [n]),
      job: { generation: 2, token: zero },
    });
    writeRecord(
      location,
      JSON.stringify(
        record({ revision: 1, load: [reservation(1), reservation(2), reservation(3)] }),
      ),
    );
    for (const n of [1, 2, 3])
      mkdirSync(join(location + '.jobs', acquisition(n)), { recursive: true });
    // 1: the holder died before it removed the marker, so it never launched: released.
    writeFileSync(join(location + '.jobs', acquisition(1), 'unstarted-2'), '');
    // 2: the marker is gone, so the launch may have begun and its generation may be lost: kept.
    // 3: a marker of another generation proves nothing about generation 2: kept.
    writeFileSync(join(location + '.jobs', acquisition(3), 'unstarted-1'), '');
    const report = await api.reap();
    assert.deepEqual(
      report.released.map((entry) => entry.acquisition),
      [acquisition(1)],
    );
    assert.deepEqual(
      report.kept.map((entry) => [entry.acquisition, entry.reason]),
      [
        [acquisition(2), 'run_unconfirmed'],
        [acquisition(3), 'run_unconfirmed'],
      ],
    );
  },
);

test('a reserved start whose job directory cannot be read is kept', helperOptions(), async (t) => {
  const { api, location } = open(t, { load: 1 });
  const zero = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
  writeRecord(
    location,
    JSON.stringify(
      record({
        revision: 1,
        load: [{ ...holdOf(1, deadHolder(), [1]), job: { generation: 1, token: zero } }],
      }),
    ),
  );
  // The supervisor cannot read a generation folder without its records.
  mkdirSync(join(location + '.jobs', acquisition(1), 'generation-1'), { recursive: true });
  writeFileSync(join(location + '.jobs', acquisition(1), 'unstarted-1'), '');
  const report = await api.reap();
  assert.deepEqual(report.released, []);
  assert.deepEqual(
    report.kept.map((entry) => entry.reason),
    ['run_unconfirmed'],
  );
});

test(
  'an earlier contender the supervisor cannot judge still blocks',
  helperOptions(),
  async (t) => {
    const { api, location } = open(t, { load: 1, acquisitionDeadlineMs: 300 });
    const contender = {
      acquisition: acquisition(7),
      holder: invented(4194006, !linux), // the other platform's form: always unknown here
      label: 'toy',
      request: 'load',
      lanes: 1,
      arrival: 1,
      arrivedAt: '2026-01-01T00:00:00.000Z',
      deadline: '2999-01-01T00:00:00.000Z',
    };
    writeRecord(location, JSON.stringify(record({ revision: 1, waiting: [contender as never] })));
    await refused(api.acquire(load, label), 'deadline_passed');
  },
);

test(
  'a run whose end the supervisor cannot confirm keeps the hold and every way around cancel shut',
  helperOptions(),
  async (t) => {
    const token = randomUUID();
    let started = false;
    const supervisor = {
      async start(slot: string) {
        started = true;
        return { slot, generation: 1, token };
      },
      inspect: () => ({ state: 'unconfirmed' as const, reason: 'keeper-lost' }),
      cancel: () => ({ state: 'stop-requested' as const }),
      recover: (slot: string) => (started ? { slot, generation: 1, token } : undefined),
    };
    const root = stateRoot(t);
    const api = openSlotsWith(
      { stateRoot: root, settings: settings({ load: 1, cancelWaitMs: 300 }) },
      { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
    );
    const hold = await api.acquire(load, label);
    const outcome = await hold.run({ executable: process.execPath, cwd: root, args: [] });
    assert.deepEqual(outcome, { outcome: 'unconfirmed', reason: 'keeper-lost' });
    // The run call returned, the job did not end: no release, no second run.
    await refused(hold.release(), 'run_active');
    await refused(hold.run({ executable: process.execPath, cwd: root, args: [] }), 'run_active');
    assert.equal((await api.status()).holds[0]!.running, true);
    // A stop the supervisor only requested is no end.
    const before = Date.now();
    assert.deepEqual(await api.cancel(hold.acquisition), {
      outcome: 'unconfirmed',
      reason: 'end_unconfirmed',
    });
    assert.ok(Date.now() - before >= 300);
    assert.equal((await api.reap()).kept[0]!.reason, 'holder_living');
  },
);

test(
  'a cancellation that lands between the run check and its reservation stops the start',
  helperOptions(),
  async (t) => {
    const root = stateRoot(t);
    const effective = settings({ load: 1 });
    const location = slotStateLocation(root, effective.slots.stateDir);
    const inner = fileSlotBackend(location, realProbe(), { lockWaitMs: 300 });
    const zero = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
    let injected = false;
    // The record changes under the reservation: a cancellation is written just before it.
    const backend = {
      kind: 'file',
      read: () => inner.read(),
      async compareAndSet(expected: string | null, next: string) {
        if (!injected && expected !== null && next.includes(zero)) {
          injected = true;
          const state = JSON.parse(expected);
          state.load[0].cancel = { requestedAt: '2026-01-01T00:00:00.000Z', reason: 'requested' };
          state.revision += 1;
          assert.equal(await inner.compareAndSet(expected, JSON.stringify(state) + '\n'), true);
        }
        return inner.compareAndSet(expected, next);
      },
    };
    const starts: string[] = [];
    const supervisor = {
      async start(): Promise<never> {
        starts.push('start');
        throw new Error('invalid-command');
      },
      inspect: () => ({ state: 'running' as const }),
      cancel: () => ({ state: 'running' as const }),
      recover: () => undefined,
    };
    const api = openSlotsWith(
      { stateRoot: root, settings: effective, backend },
      { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
    );
    const hold = await api.acquire(load, label);
    await refused(
      hold.run({ executable: process.execPath, cwd: root, args: [] }),
      'cancel_requested',
    );
    assert.equal(injected, true);
    assert.deepEqual(starts, []);
    const held = (await api.status()).holds[0]!;
    assert.equal(held.running, false);
    assert.equal(held.cancel?.reason, 'requested');
  },
);

export type { Slots };
