// N load slots and one exclusive window in platform-neutral Node (REQ-SLOTS-001, -003, -004;
// record 0007 decisions 6, 8 and 9). Admission is decided on one slot-state record through
// compare-and-set; whether a process lives and whether a run ended is asked of the supervisor.
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { removeEntry, whileChanging } from '@temrax/core';
import {
  slotStateLocation,
  type BoundResource,
  type EndOutcome,
  type ExecutionSettings,
  type LeaseHolder,
  type SlotBackend,
} from '@temrax/core/execution';
import {
  parseSlotState,
  type CancelRequest,
  type LeaseEntry,
  type LoadHold,
  type ProcessIdentity,
  type ReapedEntry,
  type SlotState,
  type WindowHold,
} from '@temrax/schema/slot-state';
import {
  HelperFailure,
  helperFailureOf,
  helperRecordOf,
  hostSupervisor,
  prepareJobFolder,
  settleFailedLaunch,
  runEnvironment,
  identityProbe,
  terminalStates,
  type HelperFailureRecord,
  type HostSupervisor,
  type IdentityProbe,
  type IdentityState,
  type State,
  type Ticket,
} from '@temrax/supervisor/host';
import {
  admit,
  capacityFor,
  dequeue,
  earlierThan,
  emptyState,
  enqueue,
  findHold,
  holdsOf,
  reapEntries,
  removeHold,
  replaceHold,
  waitingLimit,
  type Entry,
  type FoundHold,
  type SlotRequest,
} from './admission.ts';
import { saveEnd, savedEnd } from './saved-end.ts';
import { fileSlotBackend } from './file-backend.ts';
import { identityRefusal, SlotRefusal } from './refusal.ts';

export interface SlotsOptions {
  /** Absolute state folder of the host, for example the CLI's `<home>/.temrax/state`. */
  readonly stateRoot: string;
  /** `executionSettings(config)` of the effective configuration. */
  readonly settings: ExecutionSettings;
  /** Configured resources with their adapters (`bindResources`); none by default. */
  readonly resources?: ReadonlyMap<string, BoundResource>;
  /** Replaceable destination of the slot state; the file backend at the state location by default. */
  readonly backend?: SlotBackend;
}
/** Replacements for tests; the defaults are the host's supervisor and identity. */
export interface SlotSeams {
  readonly identity?: IdentityProbe;
  readonly supervisor?: HostSupervisor;
  /** Interval of waiting and run polls; 250 milliseconds by default. */
  readonly pollMs?: number;
  /** Longest wait for the file backend's state lock; 60 seconds by default. */
  readonly lockWaitMs?: number;
  /** Longest wait without an answering look while a job runs; 30 seconds by default. */
  readonly missedLookMs?: number;
}
export type AcquireRequest =
  { readonly request: 'load'; readonly lanes?: number } | { readonly request: 'exclusive' };
export interface AcquireOptions {
  /** Identifier shown in the record: a lowercase letter, then letters, digits, `_` or `-`. */
  readonly label: string;
  /** Names of configured resources to lease for the hold. */
  readonly resources?: readonly string[];
  readonly signal?: AbortSignal;
  /** Called once when the request joins the queue, before it waits; it must not throw. */
  readonly queued?: (wait: QueuedWait) => void;
}
/** What a queued request waits behind, as the record stood when it joined the queue. */
export interface QueuedWait {
  /** The acquisition the request will hold under. */
  readonly acquisition: string;
  /** The exclusive window is held, requested by this request, or requested by an earlier waiter. */
  readonly window: boolean;
}
export interface RunCommand {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  /** Added to the inherited environment and the resources' run environment. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * `false`: the command receives exactly `env` and the resources' run environment, nothing of this
   * process's own environment. Inherited when absent.
   */
  readonly inherit?: boolean;
}
export interface RunOptions {
  readonly output?: (channel: 'stdout' | 'stderr', bytes: Buffer) => void;
  /** Called every `reportIntervalMs` with the run's elapsed milliseconds. */
  readonly report?: (elapsedMs: number) => void;
}
export type RunOutcome =
  | {
      readonly outcome: 'ended';
      readonly exitCode: number;
      readonly output: 'complete' | 'incomplete';
      readonly cancel: CancelRequest['reason'] | null;
    }
  | {
      readonly outcome: 'launch_failed' | 'crash_cleanup';
      readonly cancel: CancelRequest['reason'] | null;
      /** The helper failure the launch failed on, its cause unchanged; the job is proven ended. */
      readonly helper?: HelperFailureRecord;
    }
  | {
      readonly outcome: 'unconfirmed';
      readonly reason: string;
      /** The helper failure that left the end unproven, when one did. */
      readonly helper?: HelperFailureRecord;
    };
export type CancelOutcome =
  | { readonly outcome: 'ended' }
  | {
      readonly outcome: 'unconfirmed';
      readonly reason: 'end_unconfirmed';
      /** The helper failure that left the end unproven, when one did. */
      readonly helper?: HelperFailureRecord;
    }
  | { readonly outcome: 'refused'; readonly reason: 'not_held' };
export interface Hold {
  readonly acquisition: string;
  readonly entry: Entry;
  /** Load slot numbers; empty for the window. */
  readonly slots: readonly number[];
  /** Epoch milliseconds of the runtime limit. */
  readonly deadline: number;
  /** Run environment from the resource leases; never persisted. */
  readonly environment: Readonly<Record<string, string>>;
  /** Runs the protected command through the supervisor and waits for its confirmed end. */
  run(command: RunCommand, options?: RunOptions): Promise<RunOutcome>;
  cancelRequested(): Promise<boolean>;
  /** Ends the leases and frees the hold; refuses while its run has no confirmed end. */
  release(): Promise<void>;
}
export type KeptReason =
  'holder_living' | 'holder_unknown' | 'run_unconfirmed' | 'lease_unconfirmed';
export interface ReapReport {
  readonly released: readonly ReapedEntry[];
  readonly kept: readonly {
    readonly acquisition: string;
    readonly entry: Entry | 'waiting';
    readonly reason: KeptReason;
  }[];
}
export interface HoldView {
  readonly acquisition: string;
  readonly entry: Entry;
  readonly label: string;
  readonly slots: readonly number[];
  readonly holder: ProcessIdentity;
  readonly holderState: IdentityState;
  readonly acquiredAt: string;
  readonly deadline: string;
  readonly running: boolean;
  readonly cancel: CancelRequest | null;
}
export interface SlotStatus {
  readonly revision: number;
  readonly holds: readonly HoldView[];
  readonly waiting: readonly {
    readonly acquisition: string;
    readonly label: string;
    readonly request: 'load' | 'exclusive';
    readonly arrival: number;
    readonly deadline: string;
    readonly holderState: IdentityState;
  }[];
  readonly reaped: readonly ReapedEntry[];
}
/** What the supervisor says of a hold's latest job once its holder is proven ended. */
export type OperatorJob = 'none' | 'ended' | 'unconfirmed' | 'start_unconfirmed';
/** The facts of one operator release, handed to the caller's log before anything changes. */
export interface OperatorReleaseEntry {
  readonly acquisition: string;
  readonly entry: Entry;
  readonly label: string;
  readonly holder: ProcessIdentity;
  readonly job: OperatorJob;
  /** Resources the hold records leases of; their adapters are asked to end them. */
  readonly leases: readonly string[];
}
export interface OperatorReleaseOptions {
  /** Writes the entry to the operator's log; when it throws, nothing changes. */
  readonly record: (entry: OperatorReleaseEntry) => void;
}
export type OperatorReleaseOutcome =
  | ({
      readonly outcome: 'released';
      /** Resources whose adapter did not report the lease ended; they left the record unconfirmed. */
      readonly leasesUnconfirmed: readonly string[];
    } & OperatorReleaseEntry)
  | {
      readonly outcome: 'refused';
      readonly reason: 'not_held' | 'holder_living' | 'holder_unknown' | 'run_active';
    };
export interface Slots {
  /** Waits in arrival order until the request is admitted, its deadline passes or it is aborted. */
  acquire(request: AcquireRequest, options: AcquireOptions): Promise<Hold>;
  /** Read only: holds, waiting contenders and recent reaps, with what the supervisor knows. */
  status(): Promise<SlotStatus>;
  /** The only way to end a protected run: records the request, stops the job, awaits its end. */
  cancel(acquisition: string): Promise<CancelOutcome>;
  /** The release after a crash: frees what proven-ended holders left. */
  reap(): Promise<ReapReport>;
  /**
   * The operator's release of one hold no other path can end: only when its holder is proven
   * ended and the supervisor no longer works on its job; logged through `record` first.
   */
  operatorRelease(
    acquisition: string,
    options: OperatorReleaseOptions,
  ): Promise<OperatorReleaseOutcome>;
}

const labelPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const acquisitionPattern = /^[0-9a-f]{32}$/;
const leasePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const reportStateEveryMs = 1000;
/** The pause between two looks at a job that is seen running or only owes its receipt. */
const shortPollMs = 20;
const outputStallMs = 5000;
// Two time limits of the longest synchronous Windows helper check (15 s) and six of `identity`
// (5 s): one or more brief stalls under load are asked again before giving up.
const defaultMissedLookMs = 30_000;
// Failed looks while a job runs that may be transient (helper timeout or transient check failure).
// Policy refusals, changed helpers, identity mismatches, unreadable records and launch/end states
// are never in this set and end the wait at once.
const retryableMissedLooks = new Set(['identity-unavailable', 'helper-failed']);
const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
const sameIdentity = (a: ProcessIdentity, b: ProcessIdentity) =>
  a.pid === b.pid && a.created === b.created;
const isTerminal = (state: State) => terminalStates.includes(state.state);
/**
 * The job token a hold records while a run start is reserved and its job not yet known. The
 * supervisor draws random version 4 tokens, so this all-zero token never names a real job.
 */
const pendingToken = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');
const sameJob = (a: LoadHold['job'], b: LoadHold['job']) =>
  a === null ? b === null : b !== null && a.generation === b.generation && a.token === b.token;
// States the supervisor resolves by itself while its helper still works.
const settling = new Set(['starting', 'writer-outstanding', 'cleanup-pending']);
// Settling states whose normal progress must not be aborted by an earlier transient missed look's
// disk-persisted first cause (`cleanup-pending` is deliberately excluded so job end stays strict).
const recoveredSettlingReasons = new Set(['starting', 'writer-outstanding']);
// Unconfirmed ends whose helper the supervisor proved ended: the POSIX keeper is not living, the
// Windows keeper ended without its request record. Only these let the operator release a hold.
const helperEnded = new Set(['keeper-lost', 'witness-lost']);

/** Folder of the protected runs' job directories, beside and never inside the state location. */
export function slotJobRoot(stateRoot: string, stateDir: string): string {
  return slotStateLocation(stateRoot, stateDir) + '.jobs';
}

export function openSlots(options: SlotsOptions): Slots {
  return openSlotsWith(options, {});
}

export function openSlotsWith(options: SlotsOptions, seams: SlotSeams): Slots {
  if (typeof options.stateRoot !== 'string' || !isAbsolute(options.stateRoot))
    throw new SlotRefusal('invalid_request');
  mkdirSync(options.stateRoot, { recursive: true, mode: 0o700 });
  const stateRoot = realpathSync.native(options.stateRoot);
  const { settings } = options;
  const slots = settings.slots;
  const location = slotStateLocation(stateRoot, slots.stateDir);
  const jobRoot = slotJobRoot(stateRoot, slots.stateDir);
  const identity = seams.identity ?? identityProbe();
  const supervisor = seams.supervisor ?? hostSupervisor;
  const pollMs = seams.pollMs ?? 250;
  const missedLookMs = seams.missedLookMs ?? defaultMissedLookMs;
  const resources = options.resources ?? new Map<string, BoundResource>();
  const backend =
    options.backend ??
    fileSlotBackend(location, identity, {
      ...(seams.lockWaitMs === undefined ? {} : { lockWaitMs: seams.lockWaitMs }),
    });
  const jobDirectory = (acquisition: string) => join(jobRoot, acquisition);

  async function load(): Promise<{ text: string | null; state: SlotState }> {
    let text: string | null;
    try {
      text = await backend.read();
    } catch (error) {
      throw error instanceof SlotRefusal ? error : new SlotRefusal('state_unreadable');
    }
    if (text === null) return { text, state: emptyState };
    try {
      return { text, state: parseSlotState(text) };
    } catch {
      throw new SlotRefusal('state_unreadable');
    }
  }
  async function commit(expected: string | null, next: SlotState): Promise<boolean> {
    const text = JSON.stringify(next) + '\n';
    try {
      parseSlotState(text);
    } catch {
      throw new SlotRefusal('state_conflict');
    }
    try {
      return await backend.compareAndSet(expected, text);
    } catch (error) {
      throw error instanceof SlotRefusal ? error : new SlotRefusal('state_unreadable');
    }
  }
  /** Applies `change` to the current record until its write wins; `null` writes nothing. */
  async function update<T>(
    change: (state: SlotState) => { readonly next: SlotState | null; readonly result: T },
  ): Promise<T> {
    for (;;) {
      const { text, state } = await load();
      const { next, result } = change(state);
      if (next === null || (await commit(text, next))) return result;
    }
  }

  /**
   * The latest job of a hold: its directory's newest ticket, never older than the job the record
   * names (a newer generation a crash left unrecorded is taken). `pending` while a start the record
   * reserved has no job of that generation yet; `unreadable` when unprovable. Only after holder
   * death can a saved end answer `ended` for a broken history.
   */
  function latestJob(
    hold: LoadHold | WindowHold,
    holderEnded = false,
  ): Ticket | 'pending' | 'unreadable' | 'ended' | undefined {
    const directory = jobDirectory(hold.acquisition);
    const recorded = hold.job;
    const pending = recorded !== null && recorded.token === pendingToken;
    let newest: Ticket | undefined;
    // Absence counts only when the operating system says the directory does not exist; a lookup
    // that fails otherwise (no access, a file in the path) proves nothing. A hold whose record
    // names no job never reserved a start, and only a reserved start launches, so it has no job
    // whatever the lookup answers.
    const unknown = recorded === null ? undefined : 'unreadable';
    let present: boolean;
    try {
      present = lstatSync(directory).isDirectory();
      if (!present) return unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return unknown;
      present = false;
    }
    if (present) {
      try {
        newest = supervisor.recover(directory);
      } catch (error) {
        // Never infer an end from the absence of readable history. Recheck only the exact
        // recorded ticket and only if we retained its end and no later generation exists.
        if (
          holderEnded &&
          recorded &&
          !pending &&
          (error instanceof SyntaxError ||
            (error instanceof Error && error.message === 'record-unreadable')) &&
          savedEnd(directory, hold.acquisition, recorded)
        ) {
          try {
            const current = supervisor.inspect({ slot: directory, ...recorded });
            if (isTerminal(current) || damaged(current)) return 'ended';
          } catch {
            return 'unreadable';
          }
        }
        return 'unreadable';
      }
    } else if (recorded !== null && !pending) return 'unreadable';
    if (recorded === null) return newest;
    if (pending)
      return newest !== undefined && newest.generation >= recorded.generation ? newest : 'pending';
    if (
      newest === undefined ||
      newest.generation < recorded.generation ||
      (newest.generation === recorded.generation && newest.token !== recorded.token)
    )
      return 'unreadable';
    return newest;
  }
  function damaged(state: State): boolean {
    return (
      state.state === 'unconfirmed' &&
      state.reason === 'record-unreadable' &&
      state.helper === undefined
    );
  }

  function matchesEnd(hold: LoadHold | WindowHold, job: Ticket, state: State) {
    return (
      damaged(state) &&
      sameJob(hold.job, job) &&
      savedEnd(jobDirectory(hold.acquisition), hold.acquisition, job)
    );
  }

  /** Marks a reserved start whose launch has not begun; removed right before the launch. */
  const unstarted = (acquisition: string, generation: number) =>
    join(jobDirectory(acquisition), `unstarted-${generation}`);
  function isUnstarted(hold: LoadHold | WindowHold): boolean {
    if (hold.job === null) return false;
    try {
      return lstatSync(unstarted(hold.acquisition, hold.job.generation)).isFile();
    } catch {
      return false;
    }
  }
  /**
   * Whether the hold's latest job reached a terminal state. A reserved start without its job is
   * no run only with positive evidence: its holder is proven ended (only the holding process starts
   * jobs) and the marker the holder removes before launching is still there. Without the marker the
   * launch may have begun, so the start stays unconfirmed.
   */
  function jobEnded(hold: LoadHold | WindowHold, holderEnded = false): boolean {
    const job = latestJob(hold, holderEnded);
    if (job === undefined || job === 'ended') return true;
    if (job === 'pending') return holderEnded && isUnstarted(hold);
    if (job === 'unreadable') return false;
    try {
      const state = supervisor.inspect(job);
      if (holderEnded && isTerminal(state)) {
        // A lease can still block this reap. Preserve the proof for the next one.
        saveEnd(jobDirectory(hold.acquisition), hold.acquisition, job);
      }
      return isTerminal(state) || (holderEnded && matchesEnd(hold, job, state));
    } catch {
      return false;
    }
  }
  function removeJobDirectory(acquisition: string): void {
    try {
      removeEntry(jobDirectory(acquisition), { recursive: true, maxRetries: 2 });
    } catch {
      // Best effort: a job directory left behind holds only ended records.
    }
  }

  /**
   * Ends every lease of a hold with its adapter; only `ended` counts. Ended leases leave the
   * record; anything else stays for a later release or reap.
   */
  async function endLeases(found: FoundHold, mode: 'release' | 'reap'): Promise<boolean> {
    const holder: LeaseHolder = { acquisition: found.hold.acquisition, entry: found.entry };
    const ended = new Set<string>();
    for (const lease of found.hold.leases) {
      const bound = resources.get(lease.resource);
      if (bound === undefined || bound.adapter.provider !== lease.provider) continue;
      let outcome: EndOutcome;
      try {
        outcome =
          mode === 'release' && lease.lease !== null
            ? await bound.adapter.release(bound.resource, holder, lease.lease)
            : await bound.adapter.reap(bound.resource, holder, lease.lease);
      } catch {
        continue;
      }
      if (outcome.outcome === 'ended') ended.add(lease.resource);
    }
    if (ended.size > 0)
      await update((state) => ({
        next: replaceHold(state, found.hold.acquisition, (hold) => ({
          ...hold,
          leases: hold.leases.filter((lease) => !ended.has(lease.resource)),
        })),
        result: undefined,
      }));
    return ended.size === found.hold.leases.length;
  }

  function validate(request: AcquireRequest, options: AcquireOptions): SlotRequest {
    if (typeof options.label !== 'string' || !labelPattern.test(options.label))
      throw new SlotRefusal('invalid_request');
    const names = options.resources ?? [];
    if (new Set(names).size !== names.length || names.some((name) => !resources.has(name)))
      throw new SlotRefusal('invalid_request');
    if (request.request === 'exclusive') {
      if (!slots.exclusive) throw new SlotRefusal('window_not_offered');
      return { request: 'exclusive' };
    }
    if (request.request !== 'load') throw new SlotRefusal('invalid_request');
    const lanes = request.lanes ?? 1;
    if (!Number.isSafeInteger(lanes) || lanes < 1 || lanes > slots.lanes || lanes > slots.load)
      throw new SlotRefusal('invalid_request');
    return { request: 'load', lanes };
  }

  async function acquire(request: AcquireRequest, options: AcquireOptions): Promise<Hold> {
    const wanted = validate(request, options);
    let me: ProcessIdentity;
    try {
      me = identity.current();
    } catch (error) {
      throw identityRefusal(error);
    }
    const acquisition = randomBytes(16).toString('hex');
    const arrivedAt = Date.now();
    const deadline = arrivedAt + slots.acquisitionDeadlineMs;
    const names = options.resources ?? [];
    const entry: Entry = wanted.request === 'exclusive' ? 'window' : 'load';
    const ended = new Set<string>();
    // A contender that arrived earlier blocks until its deadline passes or it is proven ended.
    const blocked = (state: SlotState, now: number) => {
      for (const contender of earlierThan(state, acquisition)) {
        if (Date.parse(contender.deadline) <= now) continue;
        const key = `${contender.holder.pid}:${contender.holder.created}`;
        if (ended.has(key)) continue;
        if (identity.state(contender.holder) !== 'ended') return true;
        ended.add(key);
      }
      return false;
    };
    const leave = () =>
      update((state) => ({ next: dequeue(state, acquisition), result: undefined }));
    let waiting = false;
    let admitted: LoadHold | WindowHold | undefined;
    while (admitted === undefined) {
      if (options.signal?.aborted) {
        await leave();
        throw new SlotRefusal('cancelled');
      }
      const { text, state } = await load();
      const now = Date.now();
      if (waiting && !state.waiting.some((contender) => contender.acquisition === acquisition))
        throw new SlotRefusal('state_conflict');
      // Past its deadline a contender is refused, even when room appeared while it slept.
      if (now >= deadline) {
        await leave();
        throw new SlotRefusal('deadline_passed');
      }
      const take = capacityFor(state, wanted, slots.load);
      if (take !== null && !blocked(state, now)) {
        const hold = {
          acquisition,
          holder: me,
          label: options.label,
          ...(take === 'window' ? {} : { slots: [...take] }),
          acquiredAt: iso(now),
          deadline: iso(now + slots.runtimeLimitMs),
          job: null,
          // Recorded before the adapters create anything, so a reap finds what a crash left.
          leases: names.map((name): LeaseEntry => ({
            resource: name,
            provider: resources.get(name)!.adapter.provider,
            adapterVersion: resources.get(name)!.adapter.adapterVersion,
            lease: null,
          })),
          cancel: null,
        } as LoadHold | WindowHold;
        if (await commit(text, admit(state, hold, entry))) admitted = hold;
        continue;
      }
      if (!waiting) {
        if (state.waiting.length >= waitingLimit) throw new SlotRefusal('state_busy');
        const contender = {
          acquisition,
          holder: me,
          label: options.label,
          ...(wanted.request === 'load'
            ? { request: 'load' as const, lanes: wanted.lanes }
            : { request: 'exclusive' as const }),
          arrivedAt: iso(arrivedAt),
          deadline: iso(deadline),
        };
        waiting = await commit(text, enqueue(state, contender));
        if (waiting && options.queued !== undefined) {
          const window =
            state.window !== null ||
            wanted.request === 'exclusive' ||
            state.waiting.some((earlier) => earlier.request === 'exclusive');
          try {
            options.queued({ acquisition, window });
          } catch {
            // A notice the caller could not take changes nothing in the queue.
          }
        }
        continue;
      }
      try {
        await delay(
          Math.max(1, Math.min(pollMs, deadline - Date.now())),
          undefined,
          options.signal ? { signal: options.signal } : {},
        );
      } catch {
        // An abort ends the pause; the loop leaves the queue.
      }
    }
    const hold = admitted;
    const found: FoundHold = { hold, entry };
    const environment: Record<string, string> = {};
    for (const name of names) {
      const bound = resources.get(name)!;
      let lease: string | undefined;
      let given: Readonly<Record<string, string>> = {};
      try {
        const outcome = await bound.adapter.lease({
          resource: bound.resource,
          holder: { acquisition, entry },
          deadline,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (outcome.outcome === 'leased' && leasePattern.test(outcome.lease)) {
          lease = outcome.lease;
          given = outcome.environment;
        }
      } catch {
        lease = undefined;
      }
      const clash = Object.entries(given).some(
        ([key, value]) => Object.hasOwn(environment, key) && environment[key] !== value,
      );
      if (lease === undefined || clash) {
        const current = findHold((await load()).state, acquisition) ?? found;
        if (await endLeases(current, 'reap'))
          await update((state) => ({ next: removeHold(state, acquisition), result: undefined }));
        throw new SlotRefusal('resource_refused');
      }
      const leased = lease;
      await update((state) => ({
        next: replaceHold(state, acquisition, (held) => ({
          ...held,
          leases: held.leases.map((item) =>
            item.resource === name ? { ...item, lease: leased } : item,
          ),
        })),
        result: undefined,
      }));
      Object.assign(environment, given);
    }
    return holdHandle(hold, entry, me, Object.freeze(environment));
  }

  function holdHandle(
    admitted: LoadHold | WindowHold,
    entry: Entry,
    me: ProcessIdentity,
    environment: Readonly<Record<string, string>>,
  ): Hold {
    const { acquisition } = admitted;
    const deadline = Date.parse(admitted.deadline);
    const own = async () => {
      const found = findHold((await load()).state, acquisition);
      if (!found) throw new SlotRefusal('not_held');
      if (!sameIdentity(found.hold.holder, me)) throw new SlotRefusal('not_holder');
      return found;
    };
    const requestCancel = (reason: CancelRequest['reason']) =>
      update((state) => {
        const found = findHold(state, acquisition);
        if (!found || found.hold.cancel !== null) return { next: null, result: undefined };
        return {
          next: replaceHold(state, acquisition, (hold) => ({
            ...hold,
            cancel: { requestedAt: iso(Date.now()), reason },
          })),
          result: undefined,
        };
      });

    // One lifecycle step at a time per hold in its holding process: a release cannot overlap a run
    // starting, and a run cannot start while the hold is being released.
    let phase: 'idle' | 'running' | 'releasing' | 'released' = 'idle';
    async function fenced<T>(step: 'running' | 'releasing', work: () => Promise<T>): Promise<T> {
      if (phase === 'running') throw new SlotRefusal('run_active');
      if (phase !== 'idle') throw new SlotRefusal('not_held');
      phase = step;
      let released = false;
      try {
        const result = await work();
        released = step === 'releasing';
        return result;
      } finally {
        phase = released ? 'released' : 'idle';
      }
    }

    async function runOnce(command: RunCommand, options: RunOptions): Promise<RunOutcome> {
      const found = await own();
      if (found.hold.cancel !== null) throw new SlotRefusal('cancel_requested');
      if (!jobEnded(found.hold)) throw new SlotRefusal('run_active');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SlotRefusal('deadline_passed');
      // The start is reserved in the record before anything launches, in one write that requires
      // no recorded cancellation and an unchanged job: from here on cancel, release and reap see a
      // run that has not ended, until the job is recorded or the reservation is withdrawn.
      const prior = found.hold.job;
      const previous = latestJob(found.hold);
      const generation =
        (typeof previous === 'object' ? previous.generation : (prior?.generation ?? 0)) + 1;
      // Positive evidence that the launch has not begun, for a reap after this process ends: the
      // marker exists before the reservation and goes right before the supervisor is called.
      const marker = unstarted(acquisition, generation);
      try {
        prepareJobFolder(jobDirectory(acquisition));
      } catch (error) {
        if (error instanceof HelperFailure)
          throw new SlotRefusal(error.record.outcome, error.record);
        throw new SlotRefusal('state_unreadable');
      }
      const launchBudget = deadline - Date.now();
      if (launchBudget <= 0) throw new SlotRefusal('deadline_passed');
      writeFileSync(marker, '', { mode: 0o600 });
      const withdraw = () =>
        update((state) => {
          const current = findHold(state, acquisition)?.hold.job ?? null;
          const mine =
            current !== null && current.token === pendingToken && current.generation === generation;
          return {
            next: mine
              ? replaceHold(state, acquisition, (hold) => ({ ...hold, job: prior }))
              : null,
            result: undefined,
          };
        }).catch(() => undefined);
      const reserved = await update((state) => {
        const current = findHold(state, acquisition);
        if (!current || !sameIdentity(current.hold.holder, me))
          return { next: null, result: 'not_held' as const };
        if (current.hold.cancel !== null)
          return { next: null, result: 'cancel_requested' as const };
        if (!sameJob(current.hold.job, prior)) return { next: null, result: 'run_active' as const };
        return {
          next: replaceHold(state, acquisition, (hold) => ({
            ...hold,
            job: { generation, token: pendingToken },
          })),
          result: 'reserved' as const,
        };
      });
      if (reserved !== 'reserved') {
        rmSync(marker, { force: true });
        throw new SlotRefusal(reserved);
      }
      try {
        unlinkSync(marker);
      } catch {
        // The evidence could not be withdrawn: launching now would let it lie.
        await withdraw();
        throw new SlotRefusal('state_unreadable');
      }
      const extra = { ...environment, ...(command.env ?? {}) };
      const capture = new AbortController();
      let closed = false;
      let outputAt = Date.now();
      let ticket: Ticket;
      let startFailed = false;
      // The helper failure a reserved launch failed on: decisive only once the job's state is read.
      let launchFailure: HelperFailure | undefined;
      try {
        try {
          ticket = await supervisor.start(jobDirectory(acquisition), {
            executable: command.executable,
            cwd: command.cwd,
            args: command.args,
            ...(command.inherit === false
              ? { env: extra }
              : Object.keys(extra).length > 0
                ? { env: runEnvironment(extra) }
                : {}),
            timeoutMs: Math.min(2147483647, launchBudget),
            capture: {
              output(channel, bytes) {
                if (bytes.length > 0) outputAt = Date.now();
                options.output?.(channel, bytes);
              },
              closed() {
                closed = true;
              },
              detach: capture.signal,
            },
          });
        } catch (error) {
          const reserved = error instanceof Error ? (error.cause as Ticket | undefined) : undefined;
          if (reserved === undefined || typeof reserved.slot !== 'string') {
            // Nothing was launched: withdraw the reservation, unless the record moved on.
            await withdraw();
            // A helper failure before the supervisor reserved anything: the job never started.
            if (error instanceof HelperFailure)
              throw new SlotRefusal(error.record.outcome, error.record);
            const reason = error instanceof Error ? error.message : '';
            throw new SlotRefusal(
              reason === 'occupied'
                ? 'run_active'
                : reason === 'identity-unavailable'
                  ? 'identity_unavailable'
                  : 'invalid_request',
              helperRecordOf(error),
            );
          }
          ticket = reserved;
          startFailed = true;
          launchFailure = helperFailureOf(error);
        }
        const job = { generation: ticket.generation, token: ticket.token };
        let jobRecorded = false;
        let stop = startFailed;
        const started = Date.now();
        let nextReport = started + slots.reportIntervalMs;
        // The first round records the job in place of the reservation and reads any cancellation.
        let nextStateRead = started;
        let stallSince: number | undefined;
        let missedLookSince: number | undefined;
        let missedLooks = 0;
        let firstMissedLook:
          { readonly reason: string; readonly helper?: HelperFailureRecord } | undefined;
        let hadRetryableMissedLook = false;
        let terminal: State;
        for (;;) {
          const now = Date.now();
          // The job's end is what this loop waits for; a record that cannot be read or written this
          // round only delays noticing a cancellation (the job's time limit still applies).
          if (!stop && now >= deadline) {
            stop = true;
            await requestCancel('runtime_limit').catch(() => undefined);
          }
          if ((!stop || !jobRecorded) && now >= nextStateRead) {
            nextStateRead = now + reportStateEveryMs;
            try {
              const cancelled = await update((state) => {
                const current = findHold(state, acquisition);
                if (!current) return { next: null, result: false };
                return {
                  next: jobRecorded
                    ? null
                    : replaceHold(state, acquisition, (hold) => ({ ...hold, job })),
                  result: current.hold.cancel !== null,
                };
              });
              jobRecorded = true;
              stop ||= cancelled;
            } catch (error) {
              // A helper failure behind the refused state read is not retried away: the wait ends
              // with its cause and the hold keeps the job (the job's own time limit still applies).
              // A launch that failed on its helper comes first: its one cancellation settles it
              // below, with its own cause.
              if (
                error instanceof SlotRefusal &&
                error.helper !== null &&
                launchFailure === undefined
              )
                return { outcome: 'unconfirmed', reason: error.code, helper: error.helper };
              // Otherwise retried next round; the reservation keeps every other operation from
              // seeing an end.
            }
          }
          if (launchFailure !== undefined) {
            // A launch that failed on its helper: one cancellation decides (`settleFailedLaunch`);
            // a throw included, anything but an ending state keeps the job with the launch's cause.
            const reserved = ticket;
            const settled = settleFailedLaunch(() => supervisor.cancel(reserved), launchFailure);
            if (!settled.proven)
              return { outcome: 'unconfirmed', reason: settled.reason, helper: settled.helper };
            terminal = settled.state;
            break;
          }
          // While the supervisor sees the job plainly running, there is nothing to inspect yet.
          const lookStarted = Date.now();
          const running = !stop && supervisor.seenRunning?.(ticket) === true;
          const state = running
            ? undefined
            : stop
              ? supervisor.cancel(ticket)
              : supervisor.inspect(ticket);
          const lookEnded = Date.now();
          if (state !== undefined && isTerminal(state)) {
            terminal = state;
            break;
          }
          if (state?.state === 'unconfirmed') {
            const policyBlocked =
              state.helper?.outcome === 'policy_blocked' || state.policyBlocked === true;
            const retryable = !stop && retryableMissedLooks.has(state.reason) && !policyBlocked;
            if (retryable) {
              hadRetryableMissedLook = true;
              missedLookSince ??= lookStarted;
              missedLooks += 1;
              firstMissedLook ??= {
                reason: state.reason,
                ...(state.helper === undefined ? {} : { helper: state.helper }),
              };
              if (missedLooks >= 2 && lookEnded - missedLookSince >= missedLookMs)
                return {
                  outcome: 'unconfirmed',
                  reason: firstMissedLook.reason,
                  ...(firstMissedLook.helper === undefined
                    ? {}
                    : { helper: firstMissedLook.helper }),
                };
            } else {
              // A prior retryable missed look leaves its first cause recorded on disk
              // (`withFirstCause`); do not let that record abort a healthy startup or pipe drain,
              // while keeping `cleanup-pending` (end of a job) strictly immediate.
              const recoveredSettling =
                !stop &&
                hadRetryableMissedLook &&
                recoveredSettlingReasons.has(state.reason) &&
                !policyBlocked;
              // A helper failure behind an unproven state ends the wait at once, with its cause.
              if (state.helper !== undefined && !recoveredSettling)
                return { outcome: 'unconfirmed', reason: state.reason, helper: state.helper };
              if (!settling.has(state.reason))
                return { outcome: 'unconfirmed', reason: state.reason };
              missedLookSince = undefined;
              missedLooks = 0;
              firstMissedLook = undefined;
              if (state.reason === 'writer-outstanding') {
                stallSince ??= lookEnded;
                if (lookEnded - Math.max(stallSince, outputAt) >= outputStallMs)
                  return {
                    outcome: 'unconfirmed',
                    reason: state.reason,
                    ...(state.helper === undefined ? {} : { helper: state.helper }),
                  };
              }
            }
          } else {
            missedLookSince = undefined;
            missedLooks = 0;
            firstMissedLook = undefined;
          }
          if (lookEnded >= nextReport) {
            nextReport = lookEnded + slots.reportIntervalMs;
            options.report?.(lookEnded - started);
          }
          // An empty job owes its receipt, which its keeper publishes next.
          const owed = state?.state === 'unconfirmed' && state.reason === 'writer-outstanding';
          const baseWait = Math.min(pollMs, running || owed ? shortPollMs : 200);
          const untilDeadline = stop ? baseWait : Math.max(1, deadline - lookEnded);
          const untilMissedLimit =
            missedLookSince === undefined
              ? baseWait
              : Math.max(1, missedLookMs - (lookEnded - missedLookSince));
          await delay(Math.min(baseWait, untilDeadline, untilMissedLimit));
        }
        saveEnd(jobDirectory(acquisition), acquisition, ticket);
        const drainUntil = Date.now() + outputStallMs;
        while (!closed && Date.now() < drainUntil) await delay(10);
        // After a launch that failed on its helper, nothing read later replaces the proven outcome
        // and its cause: a cancel reason that cannot be read is no reason.
        const cancel =
          launchFailure === undefined
            ? (findHold((await load()).state, acquisition)?.hold.cancel?.reason ?? null)
            : await load()
                .then((loaded) => findHold(loaded.state, acquisition)?.hold.cancel?.reason ?? null)
                .catch(() => null);
        if (terminal.state !== 'confirmed-end')
          return {
            outcome: terminal.state === 'launch-failed' ? 'launch_failed' : 'crash_cleanup',
            cancel,
            ...(launchFailure === undefined ? {} : { helper: launchFailure.record }),
          };
        return {
          outcome: 'ended',
          exitCode: terminal.exitCode,
          output: closed && terminal.output === 'complete' ? 'complete' : 'incomplete',
          cancel,
        };
      } finally {
        capture.abort();
      }
    }

    async function releaseOnce(): Promise<void> {
      const found = await own();
      if (!jobEnded(found.hold)) throw new SlotRefusal('run_active');
      if (!(await endLeases(found, 'release'))) throw new SlotRefusal('end_unconfirmed');
      await update((state) => {
        const current = findHold(state, acquisition);
        if (!current || !sameIdentity(current.hold.holder, me))
          return { next: null, result: undefined };
        return { next: removeHold(state, acquisition), result: undefined };
      });
      removeJobDirectory(acquisition);
    }

    return {
      acquisition,
      entry,
      slots: entry === 'load' ? (admitted as LoadHold).slots : [],
      deadline,
      environment,
      run: (command, options = {}) =>
        fenced('running', () => whileChanging(() => runOnce(command, options))),
      cancelRequested: async () => (await own()).hold.cancel !== null,
      release: () => fenced('releasing', releaseOnce),
    };
  }

  async function cancel(acquisition: string): Promise<CancelOutcome> {
    if (typeof acquisition !== 'string' || !acquisitionPattern.test(acquisition))
      return { outcome: 'refused', reason: 'not_held' };
    const held = await update((state) => {
      const found = findHold(state, acquisition);
      if (!found) return { next: null, result: false };
      if (found.hold.cancel !== null) return { next: null, result: true };
      return {
        next: replaceHold(state, acquisition, (hold) => ({
          ...hold,
          cancel: { requestedAt: iso(Date.now()), reason: 'requested' },
        })),
        result: true,
      };
    });
    if (!held) return { outcome: 'refused', reason: 'not_held' };
    const until = Date.now() + slots.cancelWaitMs;
    for (;;) {
      const found = findHold((await load()).state, acquisition);
      if (!found) return { outcome: 'ended' };
      const job = latestJob(found.hold);
      if (typeof job === 'object') {
        try {
          const state = supervisor.cancel(job);
          if (isTerminal(state)) {
            saveEnd(jobDirectory(acquisition), acquisition, job);
            return { outcome: 'ended' };
          }
          // A helper failure is not waited out: the end stays unconfirmed, with its cause.
          if (state.state === 'unconfirmed' && state.helper !== undefined)
            return { outcome: 'unconfirmed', reason: 'end_unconfirmed', helper: state.helper };
        } catch {
          // Unprovable this round; the wait continues until the cancel wait passes.
        }
      }
      if (Date.now() >= until) return { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
      await delay(Math.min(pollMs, 200));
    }
  }

  async function reap(): Promise<ReapReport> {
    const { state } = await load();
    const released: ReapedEntry[] = [];
    const kept: { acquisition: string; entry: Entry | 'waiting'; reason: KeptReason }[] = [];
    for (const found of holdsOf(state)) {
      const { hold, entry } = found;
      const life = identity.state(hold.holder);
      if (life !== 'ended') {
        kept.push({
          acquisition: hold.acquisition,
          entry,
          reason: life === 'living' ? 'holder_living' : 'holder_unknown',
        });
        continue;
      }
      if (!jobEnded(hold, true)) {
        kept.push({ acquisition: hold.acquisition, entry, reason: 'run_unconfirmed' });
        continue;
      }
      if (!(await endLeases(found, 'reap'))) {
        kept.push({ acquisition: hold.acquisition, entry, reason: 'lease_unconfirmed' });
        continue;
      }
      released.push({
        acquisition: hold.acquisition,
        entry,
        holder: hold.holder,
        reapedAt: iso(Date.now()),
        reason: 'holder_ended',
      });
    }
    for (const contender of state.waiting) {
      if (identity.state(contender.holder) === 'ended')
        released.push({
          acquisition: contender.acquisition,
          entry: 'waiting',
          holder: contender.holder,
          reapedAt: iso(Date.now()),
          reason: 'holder_ended',
        });
    }
    if (released.length > 0)
      await update((current) => ({ next: reapEntries(current, released), result: undefined }));
    for (const entry of released)
      if (entry.entry !== 'waiting') removeJobDirectory(entry.acquisition);
    return { released, kept };
  }

  /**
   * The latest job of a hold whose holder is proven ended, released by the operator only with the
   * supervisor's positive evidence that no helper of the job works any more: no job; a terminal
   * job; a reserved start whose generation never appeared (the supervisor publishes a generation
   * before it starts any process); or an unconfirmed end whose helper the supervisor proved ended.
   * Anything else is `active`: the supervisor works on it, or its records do not tell.
   */
  function jobOfEndedHolder(hold: LoadHold | WindowHold): OperatorJob | 'active' {
    const job = latestJob(hold, true);
    if (job === 'ended') return 'ended';
    if (job === undefined) return 'none';
    if (job === 'pending') return isUnstarted(hold) ? 'none' : 'start_unconfirmed';
    if (job === 'unreadable') return 'active';
    let state: State;
    try {
      state = supervisor.inspect(job);
    } catch {
      return 'active';
    }
    if (isTerminal(state) || matchesEnd(hold, job, state)) return 'ended';
    if (state.state === 'unconfirmed' && helperEnded.has(state.reason)) return 'unconfirmed';
    return 'active';
  }

  async function operatorRelease(
    acquisition: string,
    options: OperatorReleaseOptions,
  ): Promise<OperatorReleaseOutcome> {
    const refused = (reason: Extract<OperatorReleaseOutcome, { outcome: 'refused' }>['reason']) =>
      ({ outcome: 'refused', reason }) as const;
    if (typeof acquisition !== 'string' || !acquisitionPattern.test(acquisition))
      return refused('not_held');
    const current = findHold((await load()).state, acquisition);
    if (!current) return refused('not_held');
    const life = identity.state(current.hold.holder);
    if (life !== 'ended') return refused(life === 'living' ? 'holder_living' : 'holder_unknown');
    const job = jobOfEndedHolder(current.hold);
    if (job === 'active') return refused('run_active');
    const entry: OperatorReleaseEntry = {
      acquisition,
      entry: current.entry,
      label: current.hold.label,
      holder: current.hold.holder,
      job,
      leases: current.hold.leases.map((lease) => lease.resource),
    };
    // Logged before anything of the hold changes: its leases, its record, its job directory.
    options.record(entry);
    await endLeases(current, 'reap');
    const after = findHold((await load()).state, acquisition);
    if (!after || !sameIdentity(after.hold.holder, current.hold.holder)) return refused('not_held');
    const leasesUnconfirmed = after.hold.leases.map((lease) => lease.resource);
    const released = await update((state) => {
      const next = reapEntries(state, [
        {
          acquisition,
          entry: current.entry,
          holder: current.hold.holder,
          reapedAt: iso(Date.now()),
          reason: 'holder_ended',
        },
      ]);
      return { next, result: next !== null };
    });
    if (!released) return refused('not_held');
    // The job directory of a job whose end is unconfirmed stays as the supervisor's evidence.
    if (job === 'none' || job === 'ended') removeJobDirectory(acquisition);
    return { outcome: 'released', ...entry, leasesUnconfirmed };
  }

  async function status(): Promise<SlotStatus> {
    const { state } = await load();
    return {
      revision: state.revision,
      holds: holdsOf(state).map(({ hold, entry }) => ({
        acquisition: hold.acquisition,
        entry,
        label: hold.label,
        slots: entry === 'load' ? (hold as LoadHold).slots : [],
        holder: hold.holder,
        holderState: identity.state(hold.holder),
        acquiredAt: hold.acquiredAt,
        deadline: hold.deadline,
        running: !jobEnded(hold),
        cancel: hold.cancel,
      })),
      waiting: state.waiting.map((contender) => ({
        acquisition: contender.acquisition,
        label: contender.label,
        request: contender.request,
        arrival: contender.arrival,
        deadline: contender.deadline,
        holderState: identity.state(contender.holder),
      })),
      reaped: state.reaped,
    };
  }

  return { acquire, status, cancel, reap, operatorRelease };
}
