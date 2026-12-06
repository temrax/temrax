// The operator release of a hold no other path can end, and the queue notice of `acquire`.
// Holders and jobs are invented; whether a holder lives is asked of the host's real identity probe,
// and job states come from a supervisor the test steers.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  slotStateLocation,
  type BoundResource,
  type ResourceAdapter,
  type SlotBackend,
} from '@temrax/core/execution';
import type { State } from '@temrax/supervisor/host';
import { fileSlotBackend } from '../src/file-backend.ts';
import { SlotRefusal } from '../src/refusal.ts';
import {
  openSlotsWith,
  type AcquireRequest,
  type OperatorReleaseEntry,
  type QueuedWait,
  type SlotSeams,
} from '../src/slots.ts';
import { realProbe } from './support/probe.ts';
import { acquisition, invented, record, settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const linux = process.platform !== 'win32';
const zero = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
const deadHolder = () => invented(4194100, linux);
const foreignHolder = () => invented(4194101, !linux); // the other platform's form: never provable
const holdOf = (n: number, holder: { pid: number; created: string }, slots = [n]) => ({
  acquisition: acquisition(n),
  holder,
  label: 'toy',
  slots,
  acquiredAt: '2026-01-01T00:00:00.000Z',
  deadline: '2026-01-01T01:00:00.000Z',
  job: null as { generation: number; token: string } | null,
  leases: [] as {
    resource: string;
    provider: 'none';
    adapterVersion: number;
    lease: string | null;
  }[],
  cancel: null,
});

/** A supervisor whose newest job is `job` (none by default), in the state the test names. */
function supervisorIn(
  state: State,
  job?: { generation: number; token: string },
): NonNullable<SlotSeams['supervisor']> {
  return {
    async start(): Promise<never> {
      throw new Error('not used');
    },
    inspect: () => state,
    cancel: () => state,
    recover: (slot: string) => (job === undefined ? undefined : { slot, ...job }),
  };
}
const noJob = () => supervisorIn({ state: 'confirmed-end' } as State);

function stubResources(calls: string[], end: 'ended' | 'unconfirmed') {
  const adapter: ResourceAdapter = {
    provider: 'none',
    adapterVersion: 1,
    async lease() {
      return { outcome: 'leased', lease: 'toy-lease-1', environment: {} };
    },
    async release() {
      return { outcome: 'ended' };
    },
    async status() {
      return { available: true, leases: [], reason: null };
    },
    async cancel() {
      return { outcome: 'ended' };
    },
    async reap(resource, _holder, lease) {
      calls.push(`reap ${resource.name} ${lease}`);
      return end === 'ended'
        ? { outcome: 'ended' }
        : { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
    },
  };
  return new Map<string, BoundResource>([
    ['toy', { resource: { name: 'toy', provider: 'none' }, adapter }],
  ]);
}

function world(
  t: TestContext,
  holds: ReturnType<typeof holdOf>[],
  seams: Partial<SlotSeams> = {},
  resources?: ReadonlyMap<string, BoundResource>,
) {
  const root = stateRoot(t);
  const effective = settings({ load: 3, acquisitionDeadlineMs: 400 });
  const location = slotStateLocation(root, effective.slots.stateDir);
  mkdirSync(location, { recursive: true });
  writeFileSync(join(location, 'state.json'), JSON.stringify(record({ revision: 1, load: holds })));
  for (const hold of holds)
    mkdirSync(join(location + '.jobs', hold.acquisition), { recursive: true });
  const api = openSlotsWith(
    { stateRoot: root, settings: effective, ...(resources ? { resources } : {}) },
    { identity: realProbe(), supervisor: noJob(), pollMs: 20, lockWaitMs: 300, ...seams },
  );
  const logged: OperatorReleaseEntry[] = [];
  const log = { record: (entry: OperatorReleaseEntry) => void logged.push(entry) };
  return { api, root, location, logged, log };
}

test(
  'the operator release is refused for a living holder and one that cannot be judged',
  helperOptions(),
  async (t) => {
    const me = realProbe().current();
    const { api, logged, log } = world(t, [holdOf(1, me), holdOf(2, foreignHolder())]);
    assert.deepEqual(await api.operatorRelease(acquisition(1), log), {
      outcome: 'refused',
      reason: 'holder_living',
    });
    assert.deepEqual(await api.operatorRelease(acquisition(2), log), {
      outcome: 'refused',
      reason: 'holder_unknown',
    });
    assert.deepEqual(logged, []);
    assert.equal((await api.status()).holds.length, 2);
  },
);

test(
  'the operator release needs the supervisor to show that no helper of the job works',
  helperOptions(),
  async (t) => {
    // Every state the supervisor does not answer with a proven helper end refuses, including an
    // unconfirmed end whose helper may still live (a failed output reader, an identity question the
    // operating system did not answer, records that do not fit).
    for (const state of [
      { state: 'running' },
      { state: 'reserved' },
      { state: 'stop-requested' },
      { state: 'unconfirmed', reason: 'starting' },
      { state: 'unconfirmed', reason: 'writer-outstanding' },
      { state: 'unconfirmed', reason: 'cleanup-pending' },
      { state: 'unconfirmed', reason: 'pipe-read-failed' },
      { state: 'unconfirmed', reason: 'identity-unavailable' },
      { state: 'unconfirmed', reason: 'identity-mismatch' },
      { state: 'unconfirmed', reason: 'record-unreadable' },
      { state: 'unconfirmed', reason: 'invalid-ticket' },
    ] as State[]) {
      const job = { generation: 1, token: randomUUID() };
      const ran = { ...holdOf(1, deadHolder()), job };
      const { api, logged, log } = world(t, [ran], { supervisor: supervisorIn(state, job) });
      assert.deepEqual(
        await api.operatorRelease(acquisition(1), log),
        { outcome: 'refused', reason: 'run_active' },
        JSON.stringify(state),
      );
      assert.deepEqual(logged, []);
    }
    // A supervisor that cannot read the job's records at all, and a recorded job whose directory
    // is gone, give no evidence either.
    const job = { generation: 1, token: randomUUID() };
    const throwing = {
      ...supervisorIn({ state: 'running' } as State, job),
      inspect(): State {
        throw new Error('toy-records-unreadable');
      },
    };
    for (const supervisor of [
      throwing,
      {
        ...throwing,
        recover(): never {
          throw new Error('toy-records-unreadable');
        },
      },
    ]) {
      const { api, logged, log } = world(t, [{ ...holdOf(1, deadHolder()), job }], { supervisor });
      assert.deepEqual(await api.operatorRelease(acquisition(1), log), {
        outcome: 'refused',
        reason: 'run_active',
      });
      assert.deepEqual(logged, []);
    }
    const gone = world(t, [{ ...holdOf(1, deadHolder()), job }]);
    rmSync(join(gone.location + '.jobs', acquisition(1)), { recursive: true });
    assert.deepEqual(await gone.api.operatorRelease(acquisition(1), gone.log), {
      outcome: 'refused',
      reason: 'run_active',
    });
  },
);

test(
  'a helper the supervisor proved ended lets the operator release the hold',
  helperOptions(),
  async (t) => {
    for (const reason of ['keeper-lost', 'witness-lost']) {
      const job = { generation: 1, token: randomUUID() };
      const { api, logged, log } = world(t, [{ ...holdOf(1, deadHolder()), job }], {
        supervisor: supervisorIn({ state: 'unconfirmed', reason } as State, job),
      });
      const outcome = await api.operatorRelease(acquisition(1), log);
      assert.equal(outcome.outcome, 'released', reason);
      assert.equal(outcome.outcome === 'released' && outcome.job, 'unconfirmed');
      assert.equal(logged.length, 1);
    }
  },
);

test(
  'a hold reap keeps forever is released by the operator, logged first',
  helperOptions(),
  async (t) => {
    const job = { generation: 1, token: randomUUID() };
    const { api, root, location, logged, log } = world(t, [{ ...holdOf(1, deadHolder()), job }], {
      supervisor: supervisorIn({ state: 'unconfirmed', reason: 'keeper-lost' }, job),
    });
    // Reap cannot end it: the job's end is not confirmed.
    assert.deepEqual(
      (await api.reap()).kept.map((entry) => entry.reason),
      ['run_unconfirmed'],
    );
    const outcome = await api.operatorRelease(acquisition(1), {
      record(entry) {
        // Logged before the record changes: the hold is still held.
        assert.equal(existsSync(join(location, 'state.json')), true);
        log.record(entry);
      },
    });
    const expected = {
      acquisition: acquisition(1),
      entry: 'load',
      label: 'toy',
      holder: deadHolder(),
      job: 'unconfirmed',
      leases: [],
    };
    assert.deepEqual(outcome, { outcome: 'released', ...expected, leasesUnconfirmed: [] });
    assert.deepEqual(logged, [expected]);
    const status = await api.status();
    assert.equal(status.holds.length, 0);
    assert.deepEqual(
      status.reaped.map((entry) => [entry.acquisition, entry.reason]),
      [[acquisition(1), 'holder_ended']],
    );
    // The supervisor's records of the unconfirmed job stay.
    assert.equal(existsSync(join(location + '.jobs', acquisition(1))), true);
    // The slot is free again: a newcomer within capacity is admitted, through an API whose long
    // deadline keeps a slow host's first round out of it.
    const newcomer = openSlotsWith(
      { stateRoot: root, settings: settings({ load: 3, acquisitionDeadlineMs: 60000 }) },
      { identity: realProbe(), pollMs: 20 },
    );
    const hold = await newcomer.acquire({ request: 'load' }, { label: 'toy' });
    assert.deepEqual(hold.slots, [1]);
    await hold.release();
  },
);

test(
  'a reserved start without its not-started marker is released by the operator only',
  helperOptions(),
  async (t) => {
    const reserved = { ...holdOf(1, deadHolder()), job: { generation: 1, token: zero } };
    const { api, location, logged, log } = world(t, [reserved]);
    assert.deepEqual(
      (await api.reap()).kept.map((entry) => entry.reason),
      ['run_unconfirmed'],
    );
    const outcome = await api.operatorRelease(acquisition(1), log);
    assert.equal(outcome.outcome, 'released');
    assert.equal(outcome.outcome === 'released' && outcome.job, 'start_unconfirmed');
    assert.equal(logged.length, 1);
    assert.equal(existsSync(join(location + '.jobs', acquisition(1))), true);
  },
);

test(
  'a reserved start whose job directory cannot be looked up is no proof of an absent start',
  helperOptions(),
  async (t) => {
    const reserved = { ...holdOf(1, deadHolder()), job: { generation: 1, token: zero } };
    // A file where the job directory itself belongs: the lookup answers that it is no folder, so a
    // launch may have published its generation somewhere this lookup cannot see.
    const blocked = world(t, [reserved]);
    const own = join(blocked.location + '.jobs', acquisition(1));
    rmSync(own, { recursive: true });
    writeFileSync(own, 'toy');
    assert.deepEqual(await blocked.api.operatorRelease(acquisition(1), blocked.log), {
      outcome: 'refused',
      reason: 'run_active',
    });
    assert.deepEqual(blocked.logged, []);
    assert.deepEqual(
      (await blocked.api.reap()).kept.map((entry) => entry.reason),
      ['run_unconfirmed'],
    );
    // A file in place of the parent folder: Linux answers ENOTDIR (no proof, refused); Windows answers
    // that the path does not exist, which holds, since no folder can exist below a file.
    const parent = world(t, [reserved]);
    rmSync(parent.location + '.jobs', { recursive: true });
    writeFileSync(parent.location + '.jobs', 'toy');
    const answer = await parent.api.operatorRelease(acquisition(1), parent.log);
    if (process.platform === 'win32') assert.equal(answer.outcome, 'released');
    else assert.deepEqual(answer, { outcome: 'refused', reason: 'run_active' });
    // Linux, as a user the permission bits bind: a job-directory parent without search permission.
    const root = process.getuid?.() === 0;
    if (process.platform !== 'win32' && !root) {
      const hidden = world(t, [reserved]);
      chmodSync(hidden.location + '.jobs', 0o000);
      try {
        assert.deepEqual(await hidden.api.operatorRelease(acquisition(1), hidden.log), {
          outcome: 'refused',
          reason: 'run_active',
        });
      } finally {
        // Searchable again, so the test's own folder can be removed.
        chmodSync(hidden.location + '.jobs', 0o700);
      }
    }
    // A hold that never reserved a start has no job, whatever the lookup answers: an unsearchable
    // or broken job-directory parent neither keeps it nor blocks its release.
    const never = world(t, [holdOf(1, deadHolder())]);
    rmSync(never.location + '.jobs', { recursive: true });
    writeFileSync(never.location + '.jobs', 'toy');
    const free = await never.api.operatorRelease(acquisition(1), never.log);
    assert.equal(free.outcome === 'released' && free.job, 'none');
    // The twin: a job directory that is proven absent shows that the start never launched.
    const absent = world(t, [reserved]);
    rmSync(absent.location + '.jobs', { recursive: true });
    const outcome = await absent.api.operatorRelease(acquisition(1), absent.log);
    assert.equal(outcome.outcome === 'released' && outcome.job, 'start_unconfirmed');
  },
);

test(
  'leases whose end is unconfirmed leave the record with the hold and are named',
  helperOptions(),
  async (t) => {
    const calls: string[] = [];
    const leased = {
      ...holdOf(1, deadHolder()),
      leases: [
        { resource: 'toy', provider: 'none' as const, adapterVersion: 1, lease: 'toy-lease-1' },
      ],
    };
    const { api, location, logged, log } = world(
      t,
      [leased],
      {},
      stubResources(calls, 'unconfirmed'),
    );
    assert.deepEqual(
      (await api.reap()).kept.map((entry) => entry.reason),
      ['lease_unconfirmed'],
    );
    const outcome = await api.operatorRelease(acquisition(1), log);
    assert.equal(outcome.outcome, 'released');
    assert.deepEqual(outcome.outcome === 'released' && outcome.leasesUnconfirmed, ['toy']);
    assert.equal(outcome.outcome === 'released' && outcome.job, 'none');
    // The log names the hold's leases before any of them is asked to end.
    assert.deepEqual(
      logged.map((entry) => entry.leases),
      [['toy']],
    );
    // The adapter was asked to end the lease (once by reap, once by the operator release).
    assert.deepEqual(calls, ['reap toy toy-lease-1', 'reap toy toy-lease-1']);
    // With no unconfirmed job, the job directory goes with the hold.
    assert.equal(existsSync(join(location + '.jobs', acquisition(1))), false);
  },
);

test(
  'a log that cannot be written changes nothing, not even a lease',
  helperOptions(),
  async (t) => {
    const calls: string[] = [];
    const leased = {
      ...holdOf(1, deadHolder()),
      leases: [
        { resource: 'toy', provider: 'none' as const, adapterVersion: 1, lease: 'toy-lease-1' },
      ],
    };
    const { api, location } = world(t, [leased], {}, stubResources(calls, 'ended'));
    const before = readFileSync(join(location, 'state.json'));
    await assert.rejects(
      api.operatorRelease(acquisition(1), {
        record() {
          throw new Error('toy-log-unwritable');
        },
      }),
      /toy-log-unwritable/u,
    );
    // No adapter was asked, the record is byte for byte as before and the job directory stays.
    assert.deepEqual(calls, []);
    assert.deepEqual(readFileSync(join(location, 'state.json')), before);
    assert.equal(existsSync(join(location + '.jobs', acquisition(1))), true);
  },
);

test(
  'the operator release of an acquisition that is not held refuses and changes nothing',
  helperOptions(),
  async (t) => {
    const { api, logged, log } = world(t, [holdOf(1, deadHolder())]);
    assert.deepEqual(await api.operatorRelease(acquisition(2), log), {
      outcome: 'refused',
      reason: 'not_held',
    });
    assert.deepEqual(await api.operatorRelease('../escape', log), {
      outcome: 'refused',
      reason: 'not_held',
    });
    assert.deepEqual(logged, []);
    assert.equal((await api.status()).holds.length, 1);
  },
);

test(
  'acquire tells its caller once when it queues, and what it waits behind',
  helperOptions({ timeout: 120000 }),
  async (t) => {
    // Each waiting round of `acquire` reads the slot state once. The test counts those reads, so
    // "once" holds over several rounds of waiting however slow the host is, and every wait ends
    // through its signal after those rounds, never through a deadline racing the clock.
    const root = stateRoot(t);
    // The deadline only bounds a wait whose notice never comes, so that it fails instead of hanging.
    const effective = settings({ load: 1, acquisitionDeadlineMs: 60000 });
    const file = fileSlotBackend(slotStateLocation(root, effective.slots.stateDir), realProbe());
    let reads = 0;
    const readers: (() => void)[] = [];
    const backend: SlotBackend = {
      kind: file.kind,
      read() {
        reads += 1;
        for (const wake of readers.splice(0)) wake();
        return file.read();
      },
      compareAndSet: (expected, next) => file.compareAndSet(expected, next),
    };
    const readsReach = async (count: number) => {
      while (reads < count) await new Promise<void>((wake) => readers.push(wake));
    };
    const api = openSlotsWith(
      { stateRoot: root, settings: effective, backend },
      { identity: realProbe(), pollMs: 20 },
    );
    const notices: QueuedWait[] = [];
    const queued = (wait: QueuedWait) => void notices.push(wait);
    /** Asks, waits for the notice and five more waiting rounds, checks the queue, then aborts. */
    const waitBehind = async (request: AcquireRequest, notice: (wait: QueuedWait) => void) => {
      const controller = new AbortController();
      let noticed: { wait: QueuedWait; reads: number } | undefined;
      let heard!: () => void;
      const joined = new Promise<void>((resolve) => (heard = resolve));
      const pending = api.acquire(request, {
        label: 'toy',
        signal: controller.signal,
        queued(wait) {
          noticed = { wait, reads };
          heard();
          notice(wait);
        },
      });
      // Settling before the abort is a failure: admitted past the holder, or out of the queue early.
      const early = pending.then(
        () => assert.fail('admitted past the holder'),
        (error) => assert.fail(`settled before its abort: ${String(error)}`),
      );
      await Promise.race([joined, early]);
      await Promise.race([readsReach(noticed!.reads + 5), early]);
      assert.deepEqual(
        (await api.status()).waiting.map((waiting) => waiting.acquisition),
        [noticed!.wait.acquisition],
      );
      controller.abort();
      await assert.rejects(
        pending,
        (error) => error instanceof SlotRefusal && error.code === 'cancelled',
      );
      assert.deepEqual((await api.status()).waiting, []);
    };
    // Admitted at once: no notice.
    const first = await api.acquire({ request: 'load' }, { label: 'toy', queued });
    assert.equal(notices.length, 0);
    // Behind a load hold: a load request waits for a load slot, the window for the host.
    await waitBehind({ request: 'load' }, queued);
    await waitBehind({ request: 'exclusive' }, queued);
    assert.deepEqual(
      notices.map((notice) => notice.window),
      [false, true],
    );
    assert.ok(notices.every((notice) => /^[0-9a-f]{32}$/u.test(notice.acquisition)));
    await first.release();
    // Behind the held window, a load request waits for the host too.
    notices.length = 0;
    const window = await api.acquire({ request: 'exclusive' }, { label: 'toy', queued });
    await waitBehind({ request: 'load' }, queued);
    assert.deepEqual(
      notices.map((notice) => notice.window),
      [true],
    );
    await window.release();
    // A notice that throws changes nothing in the queue: the request stays queued for its rounds.
    const again = await api.acquire({ request: 'load' }, { label: 'toy' });
    await waitBehind({ request: 'load' }, () => {
      throw new Error('toy-notice');
    });
    await again.release();
  },
);
