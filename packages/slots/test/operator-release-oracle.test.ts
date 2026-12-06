// Independent counter-test of the operator release and the `queued` notice (claim 10), written
// from the package README alone. An oracle decides each expected outcome from the holder's state,
// the hold's latest job as a steered supervisor reports it and the lease answers; it never asks the
// implementation what it would do. Holder states come from the host's real identity probe.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  bindResources,
  slotStateLocation,
  type EndOutcome,
  type ExecutionSettings,
  type ResourceAdapter,
} from '@temrax/core/execution';
import { parseSlotState, type LeaseEntry, type SlotState } from '@temrax/schema/slot-state';
import type { HostSupervisor, ProcessIdentity, State, Ticket } from '@temrax/supervisor/host';
import { openSlotsWith } from '../src/slots.ts';
import { SlotRefusal } from '../src/index.ts';
import type {
  AcquireOptions,
  OperatorJob,
  OperatorReleaseEntry,
  OperatorReleaseOptions,
  Slots,
} from '../src/index.ts';
import { realProbe } from './support/probe.ts';
import { acquisition, invented, record, settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const stateDir = 'default';
const at = '2026-12-01T10:00:00Z';
const far = '2099-01-01T00:00:00Z';
// Built at run time, so no identifier of this form stands in the source.
const jobToken = ['0123abcd', '0000', '4000', '8000', '00000000cafe'].join('-');
const reservedToken = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
const probe = realProbe();

// ---------------------------------------------------------------------------------------------
// Holders: the test process lives; a PID that cannot exist, in this platform's form, ended; the
// other platform's form is never provable.

type HolderCase = 'living' | 'ended' | 'unknown';

function endedIdentity(): ProcessIdentity {
  if (process.platform === 'win32') return { pid: 4294967292, created: '133000000000000000' };
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  return { pid: 4294967292, created: `${boot}:1` };
}
const identities: Readonly<Record<HolderCase, () => ProcessIdentity>> = {
  living: () => probe.current(),
  ended: endedIdentity,
  unknown: () => invented(process.pid, process.platform === 'win32'),
};

// ---------------------------------------------------------------------------------------------
// Files of the state location, written and read as the schema README describes.

function statePath(root: string): string {
  return join(slotStateLocation(root, stateDir), 'state.json');
}
function writeState(root: string, state: SlotState): void {
  const text = JSON.stringify(state);
  parseSlotState(text); // the fixture itself is a valid record
  mkdirSync(slotStateLocation(root, stateDir), { recursive: true });
  writeFileSync(statePath(root), text);
}
function readState(root: string): SlotState {
  return parseSlotState(readFileSync(statePath(root), 'utf8'));
}
function jobDirectory(root: string, held: string): string {
  return join(root, 'execution', `${stateDir}.jobs`, held);
}
function heldAcquisitions(state: SlotState): string[] {
  return [...state.load, ...(state.window === null ? [] : [state.window])].map(
    (hold) => hold.acquisition,
  );
}
/** The record apart from its write counter. */
function content(state: SlotState) {
  return { load: state.load, window: state.window, waiting: state.waiting, reaped: state.reaped };
}
function sameContent(one: SlotState, other: SlotState): boolean {
  try {
    assert.deepEqual(content(one), content(other));
    return true;
  } catch {
    return false;
  }
}

interface HoldSpec {
  readonly acquisition: string;
  readonly entry: 'load' | 'window';
  readonly holder: ProcessIdentity;
  readonly job: { readonly generation: number; readonly token: string } | null;
  readonly leases: readonly LeaseEntry[];
}
function holdState(spec: HoldSpec): SlotState {
  const hold = {
    acquisition: spec.acquisition,
    holder: spec.holder,
    label: 'verify',
    acquiredAt: at,
    deadline: far,
    job: spec.job,
    leases: spec.leases,
    cancel: null,
  };
  return spec.entry === 'load'
    ? record({ revision: 1, load: [{ ...hold, slots: [1] }] })
    : record({ revision: 1, window: hold });
}

// ---------------------------------------------------------------------------------------------
// A steered supervisor: per job directory the latest ticket and its state, or an unreadable
// directory. It starts nothing.

interface Scene {
  readonly latest?: { readonly generation: number; readonly token: string; readonly state: State };
  readonly unreadable?: boolean;
}
interface Steered {
  readonly supervisor: HostSupervisor;
  readonly started: string[];
  /** Every question asked, for the diagnostic line. */
  readonly calls: string[];
}
function key(path: string): string {
  const full = resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}
function steeredSupervisor(scenes: ReadonlyMap<string, Scene>): Steered {
  const started: string[] = [];
  const calls: string[] = [];
  const scene = (directory: string) => {
    const found = scenes.get(key(directory));
    if (found?.unreadable === true) {
      calls.push('throws unreadable');
      throw new Error('job directory unreadable');
    }
    return found;
  };
  const answer = (ticket: Ticket): State => {
    calls.push(`inspect ${ticket.generation}`);
    const latest = scene(ticket.slot)?.latest;
    if (
      latest === undefined ||
      latest.generation !== ticket.generation ||
      latest.token !== ticket.token
    )
      throw new Error('no such job generation');
    return latest.state;
  };
  return {
    started,
    calls,
    supervisor: {
      start: async (directory) => {
        started.push(directory);
        throw new Error('the steered supervisor starts nothing');
      },
      inspect: answer,
      cancel: (ticket) => {
        calls.push('cancel');
        return answer(ticket);
      },
      recover: (directory) => {
        calls.push('recover');
        const latest = scene(directory)?.latest;
        return latest === undefined
          ? undefined
          : { slot: directory, generation: latest.generation, token: latest.token };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// A stub resource of provider `none` whose `reap` gives a fixed answer.

interface ReapCall {
  readonly resource: string;
  readonly acquisition: string;
  readonly entry: string;
  readonly lease: string | null;
}
function stubAdapter(answer: EndOutcome, events: string[], reaps: ReapCall[]): ResourceAdapter {
  const unconfirmed: EndOutcome = { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
  return {
    provider: 'none',
    adapterVersion: 1,
    lease: async () => ({ outcome: 'refused', reason: 'unavailable' }),
    release: async () => unconfirmed,
    status: async () => ({ available: null, leases: null, reason: null }),
    cancel: async () => unconfirmed,
    reap: async (resource, holder, lease) => {
      events.push('reap');
      reaps.push({
        resource: resource.name,
        acquisition: holder.acquisition,
        entry: holder.entry,
        lease,
      });
      return answer;
    },
  };
}

// ---------------------------------------------------------------------------------------------

interface WorldOptions {
  readonly load?: number;
  readonly deadlineMs?: number;
  readonly scenes?: ReadonlyMap<string, Scene>;
  readonly adapter?: ResourceAdapter;
}
interface World {
  readonly slots: Slots;
  readonly steered: Steered;
}
function open(root: string, options: WorldOptions = {}): World {
  const base = settings({
    load: options.load ?? 2,
    lanes: 1,
    acquisitionDeadlineMs: options.deadlineMs ?? 400,
  });
  const config: ExecutionSettings =
    options.adapter === undefined
      ? base
      : { ...base, resources: [{ name: 'db', provider: 'none' }] };
  const steered = steeredSupervisor(options.scenes ?? new Map());
  const slots = openSlotsWith(
    {
      stateRoot: root,
      settings: config,
      ...(options.adapter === undefined
        ? {}
        : { resources: bindResources(config, new Map([['none', options.adapter]])) }),
    },
    { identity: probe, supervisor: steered.supervisor, pollMs: 25 },
  );
  return { slots, steered };
}

type Attempt =
  | { readonly kind: 'released'; readonly value: unknown }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'error'; readonly error: unknown };

/** One operator release, its refusal read either as a thrown `SlotRefusal` or a refused outcome. */
async function attempt(
  slots: Slots,
  held: string,
  recorder: OperatorReleaseOptions['record'],
): Promise<Attempt> {
  try {
    const value: unknown = await slots.operatorRelease(held, { record: recorder });
    if (typeof value === 'object' && value !== null) {
      const fields = value as Record<string, unknown>;
      if (fields['outcome'] === 'refused')
        return { kind: 'refused', code: String(fields['reason'] ?? fields['code']) };
    }
    return { kind: 'released', value };
  } catch (error) {
    if (error instanceof SlotRefusal) return { kind: 'refused', code: error.code };
    return { kind: 'error', error };
  }
}
function show(result: Attempt): string {
  if (result.kind === 'refused') return `refused ${result.code}`;
  if (result.kind === 'error') return `error ${String(result.error)}`;
  return 'released';
}

/** `leasesUnconfirmed` as a count, whichever of number, list or flag the entry carries. */
function unconfirmedCount(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (Array.isArray(value)) return value.length;
  throw new Error(`leasesUnconfirmed of an unexpected form: ${JSON.stringify(value)}`);
}

async function until(done: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const refusal = (code: string) => (error: unknown) =>
  error instanceof SlotRefusal && error.code === code;

// ---------------------------------------------------------------------------------------------
// The oracle.

type JobCase =
  | { readonly kind: 'none' }
  | { readonly kind: 'job'; readonly state: State }
  | {
      readonly kind: 'reserved';
      readonly generation: number;
      readonly marker: boolean;
      readonly latest?: { readonly generation: number; readonly state: State };
    }
  | { readonly kind: 'unreadable' };
type LeaseCase = 'none' | 'ended' | 'unconfirmed';

type Expectation =
  | { readonly kind: 'refused'; readonly codes: readonly string[] }
  | {
      readonly kind: 'released';
      readonly job: OperatorJob;
      readonly leasesUnconfirmed: boolean;
      readonly keepsJobDirectory: boolean;
    }
  /** Nothing is released; the contract names no refusal code. */
  | { readonly kind: 'kept' }
  /** The contract does not decide between a release as `job` and a refusal `codes`. */
  | { readonly kind: 'either'; readonly job: OperatorJob; readonly codes: readonly string[] };

const terminal: ReadonlySet<string> = new Set(['confirmed-end', 'launch-failed', 'crash-cleanup']);
const working: ReadonlySet<string> = new Set(['running', 'reserved', 'stop-requested']);

function latestState(job: JobCase): State | undefined {
  if (job.kind === 'job') return job.state;
  if (job.kind === 'reserved' && job.latest?.generation === job.generation) return job.latest.state;
  return undefined;
}

function oracle(holder: HolderCase, job: JobCase, lease: LeaseCase): Expectation {
  const leasesUnconfirmed = lease === 'unconfirmed';
  const released = (kind: OperatorJob): Expectation => ({
    kind: 'released',
    job: kind,
    leasesUnconfirmed,
    keepsJobDirectory: kind === 'unconfirmed' || kind === 'start_unconfirmed',
  });
  const state = latestState(job);
  if (holder !== 'ended') {
    // Never released unless the holder is proven ended; with a job the supervisor still works on
    // the README leaves open which of the two refusals comes first.
    const code = holder === 'living' ? 'holder_living' : 'holder_unknown';
    return {
      kind: 'refused',
      codes: state !== undefined && working.has(state.state) ? [code, 'run_active'] : [code],
    };
  }
  // Without an answer of the supervisor it is not shown that it no longer works on the job.
  if (job.kind === 'unreadable') return { kind: 'kept' };
  if (job.kind === 'none') return released('none');
  if (state !== undefined) {
    if (terminal.has(state.state)) return released('ended');
    if (working.has(state.state)) return { kind: 'refused', codes: ['run_active'] };
    // `unconfirmed`: the README names no reason the supervisor resolves by itself.
    return { kind: 'either', job: 'unconfirmed', codes: ['run_active'] };
  }
  // A reserved start whose generation never appeared: no job while its marker stands, else the
  // launch may have begun.
  if (job.kind === 'reserved') return released(job.marker ? 'none' : 'start_unconfirmed');
  throw new Error('unreachable');
}

// ---------------------------------------------------------------------------------------------
// The scenario runner: builds the record, the job directory and the steered supervisor, calls
// the operator release once and checks the outcome the oracle demands.

interface Case {
  readonly name: string;
  readonly holder: HolderCase;
  readonly job: JobCase;
  readonly lease?: LeaseCase;
  readonly entry?: 'load' | 'window';
}

const ended = (): State => ({
  state: 'confirmed-end',
  root: { pid: 4321, created: '133000000000000001' },
  exitCode: 0,
  output: 'complete',
  lostBytes: 0,
});

async function runCase(t: TestContext, item: Case): Promise<void> {
  const lease = item.lease ?? 'none';
  const entry = item.entry ?? 'load';
  const held = acquisition(1);
  const root = stateRoot(t);
  const directory = jobDirectory(root, held);
  const events: string[] = [];
  const reaps: ReapCall[] = [];
  const scenes = new Map<string, Scene>();
  let job: HoldSpec['job'] = null;
  switch (item.job.kind) {
    case 'none':
      break;
    case 'job':
      job = { generation: 1, token: jobToken };
      mkdirSync(directory, { recursive: true });
      scenes.set(key(directory), {
        latest: { generation: 1, token: jobToken, state: item.job.state },
      });
      break;
    case 'reserved': {
      job = { generation: item.job.generation, token: reservedToken };
      mkdirSync(directory, { recursive: true });
      if (item.job.marker) writeFileSync(join(directory, `unstarted-${item.job.generation}`), '');
      const latest = item.job.latest;
      scenes.set(
        key(directory),
        latest === undefined
          ? {}
          : { latest: { generation: latest.generation, token: jobToken, state: latest.state } },
      );
      break;
    }
    case 'unreadable':
      job = { generation: 1, token: jobToken };
      mkdirSync(dirname(directory), { recursive: true });
      writeFileSync(directory, 'not a directory');
      scenes.set(key(directory), { unreadable: true });
      break;
  }
  const adapter =
    lease === 'none'
      ? undefined
      : stubAdapter(
          lease === 'ended'
            ? { outcome: 'ended' }
            : { outcome: 'unconfirmed', reason: 'end_unconfirmed' },
          events,
          reaps,
        );
  const leases: LeaseEntry[] =
    adapter === undefined
      ? []
      : [{ resource: 'db', provider: 'none', adapterVersion: 1, lease: 'lease-1' }];
  const holder = identities[item.holder]();
  writeState(root, holdState({ acquisition: held, entry, holder, job, leases }));
  const { slots, steered } = open(root, { scenes, ...(adapter === undefined ? {} : { adapter }) });

  const before = readState(root);
  const recorded: { entry: OperatorReleaseEntry; heldOnDisk: boolean; unchangedOnDisk: boolean }[] =
    [];
  const recorder: OperatorReleaseOptions['record'] = (given) => {
    events.push('record');
    const onDisk = readState(root);
    recorded.push({
      entry: given,
      heldOnDisk: heldAcquisitions(onDisk).includes(held),
      unchangedOnDisk: sameContent(onDisk, before),
    });
  };
  const result = await attempt(slots, held, recorder);
  const after = readState(root);
  const expected = oracle(item.holder, item.job, lease);
  t.diagnostic(
    `expected ${JSON.stringify(expected)}, observed ${show(result)}` +
      (recorded[0] === undefined ? '' : ` with job ${String(recorded[0].entry.job)}`) +
      `; supervisor ${steered.calls.join(', ') || 'not asked'}`,
  );
  assert.deepEqual(steered.started, [], 'the operator release starts no job');

  const assertKept = async () => {
    assert.equal(recorded.length, 0, 'record is not called when nothing is released');
    assert.deepEqual(content(after), content(before), 'the record is unchanged');
    assert.ok((await slots.status()).holds.some((hold) => hold.acquisition === held));
  };
  const assertReleased = async (kind: OperatorJob, leasesUnconfirmed: boolean, keeps: boolean) => {
    assert.equal(result.kind, 'released', show(result));
    assert.equal(recorded.length, 1, 'record is called exactly once');
    const [first] = recorded;
    assert.ok(first !== undefined);
    assert.ok(first.heldOnDisk, 'record is called while the hold is still in the record');
    assert.equal(first.entry.acquisition, held);
    assert.equal(first.entry.entry, entry);
    assert.equal(first.entry.label, 'verify');
    assert.deepEqual({ ...first.entry.holder }, { ...holder });
    assert.equal(first.entry.job, kind);
    // The outcome names the leases whose end stayed unconfirmed; the entry, logged first, names
    // the leases the hold records (contract after the redesign of round 1).
    const outcome = (result as { readonly value: Record<string, unknown> }).value;
    const count = unconfirmedCount(outcome['leasesUnconfirmed']);
    assert.equal(count > 0, leasesUnconfirmed, 'leasesUnconfirmed');
    if (Array.isArray(outcome['leasesUnconfirmed']) && leasesUnconfirmed)
      assert.ok(JSON.stringify(outcome['leasesUnconfirmed']).includes('db'));
    assert.deepEqual([...first.entry.leases], adapter === undefined ? [] : ['db']);
    if (adapter !== undefined) {
      assert.deepEqual(reaps, [{ resource: 'db', acquisition: held, entry, lease: 'lease-1' }]);
      assert.deepEqual(events, ['record', 'reap'], 'the log comes before any lease end');
    }
    assert.ok(!heldAcquisitions(after).includes(held), 'the hold is removed');
    assert.deepEqual(
      after.reaped
        .filter((reaped) => reaped.acquisition === held)
        .map(({ reapedAt: _, ...rest }) => rest),
      [{ acquisition: held, entry, holder, reason: 'holder_ended' }],
    );
    const status = await slots.status();
    assert.ok(!status.holds.some((hold) => hold.acquisition === held));
    assert.ok(status.reaped.some((reaped) => reaped.acquisition === held));
    if (keeps) assert.ok(existsSync(directory), 'the job directory of an unconfirmed end stays');
    // The entry goes to `record` before anything of the hold changes (first comparison: a
    // disagreement on this point; the implementation follows it since the redesign of round 1).
    assert.ok(first.unchangedOnDisk, 'record is called before the record changes');
  };

  switch (expected.kind) {
    case 'refused':
      assert.equal(result.kind, 'refused', show(result));
      assert.ok(result.kind === 'refused' && expected.codes.includes(result.code), show(result));
      assert.deepEqual(reaps, [], 'no lease is reaped on a refusal');
      await assertKept();
      break;
    case 'kept':
      // Case "ended holder, unreadable job directory": the supervisor gives no answer about the
      // hold's job, so it is not shown that it no longer works on it (claim 10: no release while
      // the supervisor still works on the job). First comparison: a disagreement; the
      // implementation keeps the hold since the redesign of round 1.
      assert.notEqual(result.kind, 'released', show(result));
      assert.deepEqual(reaps, [], 'no lease is reaped when nothing is released');
      await assertKept();
      break;
    case 'released':
      await assertReleased(expected.job, expected.leasesUnconfirmed, expected.keepsJobDirectory);
      break;
    case 'either':
      if (result.kind === 'released') await assertReleased(expected.job, false, true);
      else {
        assert.ok(result.kind === 'refused' && expected.codes.includes(result.code), show(result));
        await assertKept();
      }
      break;
  }
}

// ---------------------------------------------------------------------------------------------

test(
  'fixture: the host probe judges the three holders as the oracle assumes',
  helperOptions(),
  () => {
    assert.equal(probe.state(identities.living()), 'living');
    assert.equal(probe.state(identities.ended()), 'ended');
    assert.equal(probe.state(identities.unknown()), 'unknown');
  },
);

const cases: readonly Case[] = [
  // Holder states.
  { name: 'living holder, no job', holder: 'living', job: { kind: 'none' } },
  {
    name: 'unknown holder (other platform form), no job',
    holder: 'unknown',
    job: { kind: 'none' },
  },
  { name: 'ended holder, no job', holder: 'ended', job: { kind: 'none' } },
  { name: 'living holder, confirmed end', holder: 'living', job: { kind: 'job', state: ended() } },
  {
    name: 'living holder, running job',
    holder: 'living',
    job: { kind: 'job', state: { state: 'running' } },
  },
  {
    name: 'unknown holder, running job',
    holder: 'unknown',
    job: { kind: 'job', state: { state: 'running' } },
  },
  {
    name: 'living holder, lease reap ended',
    holder: 'living',
    job: { kind: 'none' },
    lease: 'ended',
  },
  {
    name: 'ended holder, running job, lease reap ended',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'running' } },
    lease: 'ended',
  },
  // Job states with the holder proven ended.
  { name: 'ended holder, confirmed-end', holder: 'ended', job: { kind: 'job', state: ended() } },
  {
    name: 'ended holder, launch-failed',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'launch-failed' } },
  },
  {
    name: 'ended holder, crash-cleanup',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'crash-cleanup' } },
  },
  {
    name: 'ended holder, running',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'running' } },
  },
  {
    name: 'ended holder, reserved',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'reserved' } },
  },
  {
    name: 'ended holder, stop-requested',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'stop-requested' } },
  },
  {
    name: 'ended holder, unconfirmed with a reason the README does not name',
    holder: 'ended',
    job: { kind: 'job', state: { state: 'unconfirmed', reason: 'oracle-unnamed-reason' } },
  },
  {
    name: 'ended holder, reserved start with its unstarted marker',
    holder: 'ended',
    job: { kind: 'reserved', generation: 1, marker: true },
  },
  {
    name: 'ended holder, reserved start without its unstarted marker',
    holder: 'ended',
    job: { kind: 'reserved', generation: 1, marker: false },
  },
  {
    name: 'ended holder, reserved start of generation 2 without marker after an ended generation 1',
    holder: 'ended',
    job: {
      kind: 'reserved',
      generation: 2,
      marker: false,
      latest: { generation: 1, state: ended() },
    },
  },
  {
    name: 'ended holder, reserved start whose generation is running',
    holder: 'ended',
    job: {
      kind: 'reserved',
      generation: 1,
      marker: false,
      latest: { generation: 1, state: { state: 'running' } },
    },
  },
  {
    name: 'ended holder, reserved start whose generation reached a confirmed end',
    holder: 'ended',
    job: {
      kind: 'reserved',
      generation: 1,
      marker: false,
      latest: { generation: 1, state: ended() },
    },
  },
  { name: 'ended holder, unreadable job directory', holder: 'ended', job: { kind: 'unreadable' } },
  {
    name: 'ended holder, window hold, confirmed-end',
    holder: 'ended',
    job: { kind: 'job', state: ended() },
    entry: 'window',
  },
  // Leases.
  {
    name: 'ended holder, lease reap ended',
    holder: 'ended',
    job: { kind: 'none' },
    lease: 'ended',
  },
  {
    name: 'ended holder, lease reap unconfirmed',
    holder: 'ended',
    job: { kind: 'none' },
    lease: 'unconfirmed',
  },
];

for (const item of cases)
  test(`operator release: ${item.name}`, helperOptions(), (t) => runCase(t, item));

test(
  'operator release: record throws, nothing is released; the twin then releases',
  helperOptions(),
  async (t) => {
    const root = stateRoot(t);
    const held = acquisition(1);
    const holder = identities.ended();
    const events: string[] = [];
    const reaps: ReapCall[] = [];
    const adapter = stubAdapter({ outcome: 'ended' }, events, reaps);
    writeState(
      root,
      holdState({
        acquisition: held,
        entry: 'load',
        holder,
        job: null,
        leases: [{ resource: 'db', provider: 'none', adapterVersion: 1, lease: 'lease-1' }],
      }),
    );
    const { slots } = open(root, { adapter });
    const before = readState(root);
    let calls = 0;
    const failed = await attempt(slots, held, () => {
      calls += 1;
      throw new Error('operator log unavailable');
    });
    const afterFailure = readState(root);
    assert.notEqual(failed.kind, 'released', show(failed));
    assert.equal(calls, 1);
    const slotsOf = (state: SlotState) => state.load.map((hold) => [hold.acquisition, hold.slots]);
    assert.deepEqual(slotsOf(afterFailure), slotsOf(before), 'the hold stays held');
    assert.deepEqual(afterFailure.reaped, before.reaped, 'nothing is recorded as reaped');
    assert.ok((await slots.status()).holds.some((hold) => hold.acquisition === held));

    let twinCalls = 0;
    const twin = await attempt(slots, held, () => {
      twinCalls += 1;
    });
    assert.equal(twin.kind, 'released', show(twin));
    assert.equal(twinCalls, 1);
    assert.ok(!heldAcquisitions(readState(root)).includes(held));
    // Once released, the hold is no longer held.
    const again = await attempt(slots, held, () => {});
    assert.deepEqual(again, { kind: 'refused', code: 'not_held' });

    // When `record` throws nothing changes (first comparison: a disagreement on the ended lease; the
    // implementation follows it since the redesign of round 1).
    assert.deepEqual(content(afterFailure), content(before), 'the record is unchanged');
  },
);

test(
  'operator release: not_held for an unknown acquisition and for a waiting contender',
  helperOptions(),
  async (t) => {
    const root = stateRoot(t);
    const waiting = acquisition(7);
    writeState(
      root,
      record({
        revision: 1,
        waiting: [
          {
            acquisition: waiting,
            holder: identities.ended(),
            label: 'earlier',
            request: 'load',
            lanes: 1,
            arrival: 1,
            arrivedAt: at,
            deadline: far,
          },
        ],
      }),
    );
    const { slots } = open(root);
    let calls = 0;
    const recorder = () => {
      calls += 1;
    };
    assert.deepEqual(await attempt(slots, acquisition(9), recorder), {
      kind: 'refused',
      code: 'not_held',
    });
    assert.deepEqual(await attempt(slots, waiting, recorder), {
      kind: 'refused',
      code: 'not_held',
    });
    assert.equal(calls, 0);
  },
);

test(
  'twin: a slot the operator release freed is taken within capacity',
  helperOptions(),
  async (t) => {
    const root = stateRoot(t);
    const held = acquisition(1);
    const directory = jobDirectory(root, held);
    mkdirSync(directory, { recursive: true }); // a reserved start whose marker is gone
    writeState(
      root,
      holdState({
        acquisition: held,
        entry: 'load',
        holder: identities.ended(),
        job: { generation: 1, token: reservedToken },
        leases: [],
      }),
    );
    const { slots } = open(root, {
      load: 1,
      deadlineMs: 300,
      scenes: new Map([[key(directory), {}]]),
    });
    await assert.rejects(
      slots.acquire({ request: 'load', lanes: 1 }, { label: 'twin' }),
      refusal('deadline_passed'),
    );
    const report = await slots.reap();
    assert.deepEqual(report.released, []);
    assert.deepEqual(
      report.kept.map((kept) => [kept.acquisition, kept.reason]),
      [[held, 'run_unconfirmed']],
    );
    const result = await attempt(slots, held, () => {});
    assert.equal(result.kind, 'released', show(result));
    // The freed slot is taken at once; a long deadline keeps a slow host's first round out of it.
    const { slots: twin } = open(root, { load: 1, deadlineMs: 60000 });
    const hold = await twin.acquire({ request: 'load', lanes: 1 }, { label: 'twin' });
    assert.deepEqual([...hold.slots], [1]);
    await hold.release();
  },
);

test('twin: a living holder slot is never freed and never taken', helperOptions(), async (t) => {
  const root = stateRoot(t);
  const held = acquisition(1);
  writeState(
    root,
    holdState({
      acquisition: held,
      entry: 'load',
      holder: identities.living(),
      job: null,
      leases: [],
    }),
  );
  const { slots } = open(root, { load: 1, deadlineMs: 300 });
  assert.deepEqual(await attempt(slots, held, () => {}), {
    kind: 'refused',
    code: 'holder_living',
  });
  await assert.rejects(
    slots.acquire({ request: 'load', lanes: 1 }, { label: 'twin' }),
    refusal('deadline_passed'),
  );
  assert.ok((await slots.status()).holds.some((hold) => hold.acquisition === held));
});

// ---------------------------------------------------------------------------------------------
// The `queued` notice.

interface Notice {
  readonly acquisition: string;
  readonly window: boolean;
  readonly waitingOnDisk: boolean;
}
function spy(root: string, fail = false) {
  const calls: Notice[] = [];
  const queued: AcquireOptions['queued'] = (wait) => {
    calls.push({
      acquisition: wait.acquisition,
      window: wait.window,
      waitingOnDisk: readState(root).waiting.some((item) => item.acquisition === wait.acquisition),
    });
    if (fail) throw new Error('notice failed');
  };
  return { calls, queued };
}
function assertOneNotice(calls: readonly Notice[], window: boolean): void {
  assert.equal(calls.length, 1, 'queued is called exactly once');
  const [first] = calls;
  assert.ok(first !== undefined);
  assert.match(first.acquisition, /^[0-9a-f]{32}$/);
  assert.equal(first.window, window, 'window');
  assert.ok(first.waitingOnDisk, 'the request has joined the queue when the notice comes');
}

test('queued: not called when admitted at once', helperOptions(), async (t) => {
  const root = stateRoot(t);
  // A long deadline: an admission at once never races a slow host's first round.
  const { slots } = open(root, { deadlineMs: 60000 });
  const notice = spy(root);
  const hold = await slots.acquire(
    { request: 'load', lanes: 1 },
    { label: 'first', queued: notice.queued },
  );
  assert.equal(notice.calls.length, 0);
  await hold.release();
  const window = await slots.acquire(
    { request: 'exclusive' },
    { label: 'first', queued: notice.queued },
  );
  assert.equal(notice.calls.length, 0);
  await window.release();
});

for (const fail of [false, true])
  test(
    `queued: called once, window false, then admitted${fail ? ' (a throwing notice changes nothing)' : ''}`,
    helperOptions(),
    async (t) => {
      const root = stateRoot(t);
      const { slots } = open(root, { load: 1, deadlineMs: 30_000 });
      const first = await slots.acquire({ request: 'load', lanes: 1 }, { label: 'first' });
      const notice = spy(root, fail);
      const pending = slots.acquire(
        { request: 'load', lanes: 1 },
        { label: 'second', queued: notice.queued },
      );
      pending.catch(() => {});
      await until(() => notice.calls.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 200)); // several polls
      assertOneNotice(notice.calls, false);
      await first.release();
      const second = await pending;
      assert.equal(second.acquisition, notice.calls[0]!.acquisition);
      assert.equal(notice.calls.length, 1);
      await second.release();
    },
  );

interface WaitCase {
  readonly name: string;
  readonly window: boolean;
  /** Sets up the blocker; returns what to end after the wait. */
  readonly block: (slots: Slots, root: string) => Promise<(() => Promise<void>) | undefined>;
  readonly request:
    { readonly request: 'load'; readonly lanes: number } | { readonly request: 'exclusive' };
}
const earlier = (request: 'load' | 'exclusive') => async (_: Slots, root: string) => {
  const base = {
    acquisition: acquisition(7),
    holder: identities.living(),
    label: 'earlier',
    arrival: 1,
    arrivedAt: at,
    deadline: far,
  };
  writeState(
    root,
    record({
      revision: 1,
      waiting: [
        request === 'load'
          ? { ...base, request: 'load', lanes: 1 }
          : { ...base, request: 'exclusive' },
      ],
    }),
  );
  return undefined;
};
const waitCases: readonly WaitCase[] = [
  {
    name: 'load request while the window is held',
    window: true,
    request: { request: 'load', lanes: 1 },
    block: async (slots) => {
      const hold = await slots.acquire({ request: 'exclusive' }, { label: 'blocker' });
      return () => hold.release();
    },
  },
  {
    name: 'window request while a load slot is held',
    window: true,
    request: { request: 'exclusive' },
    block: async (slots) => {
      const hold = await slots.acquire({ request: 'load', lanes: 1 }, { label: 'blocker' });
      return () => hold.release();
    },
  },
  {
    name: 'load request behind an earlier window contender',
    window: true,
    request: { request: 'load', lanes: 1 },
    block: earlier('exclusive'),
  },
  {
    name: 'load request behind an earlier load contender',
    window: false,
    request: { request: 'load', lanes: 1 },
    block: earlier('load'),
  },
];

for (const item of waitCases)
  test(
    `queued: ${item.name} gives window ${item.window}, once, until the deadline`,
    helperOptions(),
    async (t) => {
      const root = stateRoot(t);
      // The blocker is admitted at once through a world with a long deadline; the waiting request
      // joins the queue in its first round, well inside its own 2 s, and is refused at that deadline.
      const { slots: blockers } = open(root, { load: 2, deadlineMs: 60000 });
      const { slots } = open(root, { load: 2, deadlineMs: 2000 });
      const end = await item.block(blockers, root);
      const notice = spy(root);
      await assert.rejects(
        slots.acquire(item.request, { label: 'second', queued: notice.queued }),
        refusal('deadline_passed'),
      );
      assertOneNotice(notice.calls, item.window);
      const status = await slots.status();
      assert.ok(
        !status.waiting.some((waiting) => waiting.acquisition === notice.calls[0]!.acquisition),
        'it left the queue',
      );
      if (end !== undefined) await end();
    },
  );
