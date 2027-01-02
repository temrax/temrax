// One verification at a time in a checkout, any number of checkouts at a time
// (`docs/design/verify-command.md`, "One verification per checkout").
//
// The stack adapter and the listing of the tests run as supervised jobs, one after another in a job
// directory. A job without a confirmed end blocks the next one there, since what it left may still
// read or write the checkout. So each verification owns its checkout from before its first job until
// after its last, with job directories of its own, and starts only when no earlier verification of
// the same checkout left such a job. Other checkouts are not concerned. A step of the plan runs in a
// load slot, which has its own job directory. The verification notes it before the step starts, so a
// test that outlives its Temrax counts as well.
//
// The owners stand in one record for all checkouts, guarded as the slot state is. An owner leaves
// it by itself or once the supervisor proves that its process ended, never by time. A folder of job
// directories goes only when its owner is gone and its last jobs have a confirmed end. So nothing
// piles up but what still blocks its checkout, and `temrax doctor` names that.
//
// A command that was stopped from outside (an agent's time limit, a closed terminal) leaves its
// tests running, and nobody can take their result any more. Each verification notes who started it
// in its own folder. The next verification of the same checkout ends such a job when that process
// is proven ended, and says so; a job whose starter lives or cannot be judged is never ended.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { executionDefaults } from '@temrax/core/execution';
import { fileSlotBackend, openSlots, slotJobRoot, SlotRefusal, type Slots } from '@temrax/slots';
import {
  helperRecordOf,
  helperStore,
  hostSupervisor,
  identityProbe,
  jobProcesses,
  terminalStates,
  type HelperCause,
  type HelperFailureRecord,
} from '@temrax/supervisor/host';
import { folderAdvice, ownershipDenied } from './adapter-diagnostic.ts';
import type { RunningStep } from './commands/leftovers.ts';
import type { Host } from './host.ts';
import { deniedAccess, isSandboxPlatform, macAdvice } from './mac-advice.ts';
import { live } from './native-slot.ts';
import { CliRefusal } from './outcome.ts';
import { createPrivateFolder, placesOf, windowsRuntimeAdvice } from './places.ts';
import { verifyPlaces, type OwnedPlaces } from './verify-plan.ts';

/** The job directories of one verification, below its own folder. */
const VERIFY_JOBS = ['adapter', 'listing'] as const;
/** The note of a step: an empty folder named after the acquisition and the state folder of its slot. */
const STEP = /^step-([0-9a-f]{32})-([a-z0-9][a-z0-9_-]*)$/u;
/** The note of who started a verification, in its folder: the process by number and birth time. */
const STARTER = 'starter';
/** Optional evidence that a later checkout at another path got the same inode. */
const BIRTH = 'checkout-birth';
/** How long the end of a job that was left behind is waited for after it was asked to stop. */
const END_WAIT_MS = 120_000;
/** What a command says, on standard error, after it ended what a stopped command left. */
export const ENDED_EARLIER =
  'An earlier Temrax command was stopped before it finished. Its tests have been ended, starting again.';
const BUSY =
  'Another Temrax verification is running in this checkout. Start again when it has ended.';
const BUSY_JOB =
  'A job of an earlier Temrax verification still runs in this checkout. Start again when it has ended.';
const OWNER_CHECK_REFUSED = 'not owned by the user alone, or writable by others: ';

function helperFolder(cause: HelperCause): string | null {
  if (cause.detail?.startsWith(OWNER_CHECK_REFUSED)) {
    const folder = cause.detail.slice(OWNER_CHECK_REFUSED.length);
    if (folder !== '') return folder;
  }
  try {
    return helperStore();
  } catch {
    return null;
  }
}

function windowsHelperMessage(helper: HelperFailureRecord): string {
  if (helper.outcome === 'policy_blocked') return 'Windows policy blocked the verification helper.';
  const { cause } = helper;
  if (
    cause.call === 'owner-check' &&
    cause.code === null &&
    cause.signal === null &&
    cause.status === 1 &&
    cause.detail?.startsWith(OWNER_CHECK_REFUSED)
  ) {
    const folder = cause.detail.slice(OWNER_CHECK_REFUSED.length);
    if (folder !== '')
      return `The Windows helper folder is not owned by this user alone or is writable by other accounts: ${folder}. Check the folder's ownership and access list before retrying.`;
  }
  // A port timeout in the storage reader has no system error code.
  const timedOut =
    cause.code === 'ETIMEDOUT' ||
    (cause.call === 'storage-reader' && cause.detail === 'storage check timed out');
  const folder = helperFolder(cause);
  const where = folder ? ` for ${folder}` : '';
  const advice =
    'Run the command once more to rule out a one-off failure; if it ends the same way, run temrax doctor.';
  return timedOut
    ? `The Windows helper did not answer in time${where}. ${advice}`
    : `The Windows helper did not return a usable answer${where}. ${advice}`;
}

const windowsHelperRefusal = (helper: HelperFailureRecord) =>
  new CliRefusal(helper.outcome, windowsHelperMessage(helper));

const unconfirmedHelper = (helper: HelperFailureRecord) =>
  new CliRefusal(
    'end_unconfirmed',
    `An earlier Temrax verification left a job without a confirmed end. ${windowsHelperMessage(helper)}`,
  );

/** A checkout by its real path and by its folder's identity: either one alone names it. */
interface Checkout {
  readonly path: string;
  readonly folder: string;
}
interface Owner extends Checkout {
  readonly run: string;
  readonly pid: number;
  readonly created: string;
}

const short = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const ownFolder = /^([0-9a-f]{16})-([0-9a-f]{16})-([0-9a-f]{16})$/u;
const REMOVED = 'removed-';
/** The private report folder of a verification, by the start of its run: Windows limits paths. */
const REPORTS = 'reports-';
const ownReports = /^reports-([0-9a-f]{8})(?:-|$)/u;
const nameOf = ({ path, folder, run }: Checkout & { readonly run: string }) =>
  `${path}-${folder}-${run}`;

/**
 * A moved checkout keeps its folder's identity, and one made again at the same place keeps the
 * path. What an earlier job left can reach either, so both count.
 */
const same = (left: Checkout, right: Checkout) =>
  left.path === right.path || left.folder === right.folder;

/** The top of the work tree that holds `folder`: a job started below it works in the same files. */
export function checkoutRoot(folder: string): string | null {
  for (let at = folder; ; at = dirname(at)) {
    if (!isGone(join(at, '.git'))) return at;
    if (dirname(at) === at) return null;
  }
}

function checkoutOf(repository: string): Checkout & { readonly birth?: bigint } {
  try {
    const folder = realpathSync.native(repository);
    const path = checkoutRoot(folder) ?? folder;
    const { dev, ino, birthtimeNs, ctimeNs } = statSync(path, { bigint: true });
    // Linux can reuse the inode of a removed checkout immediately. Some filesystems
    // report no birth time or use the changing ctime instead. Neither proves reuse.
    const known = process.platform === 'linux' && birthtimeNs > 0n && birthtimeNs < ctimeNs;
    return {
      path: short(path),
      folder: short(`${dev}:${ino}`),
      ...(known ? { birth: birthtimeNs } : {}),
    };
  } catch {
    // Git refuses a folder that cannot be read, with a reason of its own.
    return { path: short(repository), folder: short(repository) };
  }
}

const LOOKS = 5;
const AGAIN_MS = 200;
/** The runs of this process that are over. One that could not leave the record owns nothing. */
const over = new Set<string>();

const field = /^[0-9a-f]{16}$/u;
/** The record exactly as this module writes it. Anything else is no record to act on. */
function ownersOf(text: string | null): readonly Owner[] {
  if (text === null) return [];
  try {
    const record = JSON.parse(text) as { schemaVersion?: unknown; owners?: unknown };
    const owners = record.owners as Owner[];
    if (
      record.schemaVersion === 1 &&
      owners.every(
        ({ path, folder, run, pid, created }) =>
          [path, folder, run].every((value) => field.test(value)) &&
          Number.isSafeInteger(pid) &&
          typeof created === 'string',
      )
    )
      return owners;
  } catch {
    // Refused below.
  }
  throw new SlotRefusal('state_unreadable');
}
const recordOf = (owners: readonly Owner[]) => JSON.stringify({ schemaVersion: 1, owners });

function isGone(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Where the supervisor keeps the records of a job directory: for a step in the folder of its slot. */
function recordsOf(jobDirectory: string): string {
  const [, acquisition, stateDir] = STEP.exec(basename(jobDirectory)) ?? [];
  if (acquisition === undefined) return jobDirectory;
  const stateRoot = resolve(jobDirectory, '..', '..', '..', '..');
  return join(slotJobRoot(stateRoot, stateDir!), acquisition);
}

/** The job directories in the folder of one verification. */
function jobsIn(folder: string): readonly string[] {
  let names: readonly string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    // Another verification can move it away at any moment.
    if (isGone(folder)) return [];
    throw error;
  }
  return names
    .filter((name) => VERIFY_JOBS.some((job) => job === name) || STEP.test(name))
    .map((name) => join(folder, name));
}

type LeftState =
  | { readonly kind: 'nothing' | 'running' | 'owner-denied' }
  | { readonly kind: 'unconfirmed'; readonly helper?: HelperFailureRecord };

/** What the last job of a job directory left behind. Only a confirmed end is `nothing`. */
function leftIn(jobDirectory: string, platform: NodeJS.Platform): LeftState {
  const records = recordsOf(jobDirectory);
  let ticket: ReturnType<typeof hostSupervisor.recover>;
  try {
    ticket = hostSupervisor.recover(records);
  } catch (error) {
    if (isGone(records)) return { kind: 'nothing' };
    const helper = platform === 'win32' ? helperRecordOf(error) : null;
    if (ownershipDenied(helper)) return { kind: 'owner-denied' };
    return helper ? { kind: 'unconfirmed', helper } : { kind: 'unconfirmed' };
  }
  if (ticket === undefined) return { kind: 'nothing' };
  try {
    const state = hostSupervisor.inspect(ticket);
    if (terminalStates.includes(state.state)) return { kind: 'nothing' };
    if (live(state)) return { kind: 'running' };
    if (
      platform === 'win32' &&
      state.state === 'unconfirmed' &&
      state.helper !== undefined &&
      !isGone(records)
    ) {
      return ownershipDenied(state.helper)
        ? { kind: 'owner-denied' }
        : { kind: 'unconfirmed', helper: state.helper };
    }
  } catch (error) {
    if (!isGone(records)) {
      const helper = platform === 'win32' ? helperRecordOf(error) : null;
      if (ownershipDenied(helper)) return { kind: 'owner-denied' };
      if (helper) return { kind: 'unconfirmed', helper };
    }
  }
  // A folder is moved away whole before it is removed, and a slot removes the one of a step once its
  // job has ended. So a missing one holds nothing any more.
  return isGone(records) ? { kind: 'nothing' } : { kind: 'unconfirmed' };
}

/** As `leftIn`, but records that are changing at this moment get time to say what became of it. */
async function settled(
  jobDirectory: string,
  platform: NodeJS.Platform,
): Promise<'nothing' | 'running'> {
  for (let look = 1; ; look += 1) {
    const left = leftIn(jobDirectory, platform);
    if (left.kind === 'running' || left.kind === 'nothing') return left.kind;
    // Never repeat a timed-out or failed Windows helper call (such as seal or cleanup) inside polling.
    if (left.kind === 'unconfirmed' && left.helper !== undefined)
      throw unconfirmedHelper(left.helper);
    if (look === LOOKS) throw unconfirmed(jobDirectory, left.kind === 'owner-denied');
    await delay(AGAIN_MS);
  }
}
const isDone = (folder: string, platform: NodeJS.Platform) =>
  jobsIn(folder).every((job) => leftIn(job, platform).kind === 'nothing');

function discard(jobRoot: string, name: string): void {
  try {
    const aside = name.startsWith(REMOVED) ? name : REMOVED + randomUUID();
    if (aside !== name) renameSync(join(jobRoot, name), join(jobRoot, aside));
    rmSync(join(jobRoot, aside), { recursive: true, force: true });
  } catch {
    // Something still reads it, such as a virus scanner. A later verification removes it.
  }
}

type Identity = ReturnType<typeof identityProbe>;

/** The slots a step's note names: the same state folder, with the settings every project starts from. */
function slotsOf(jobDirectory: string, stateDir: string): Slots {
  return openSlots({
    stateRoot: resolve(jobDirectory, '..', '..', '..', '..'),
    settings: { ...executionDefaults, slots: { ...executionDefaults.slots, stateDir } },
  });
}

/**
 * Whether the process that started the verification of `folder` is proven ended. Only its own
 * note, read exactly and answered by the operating system, proves it: a missing or other note
 * and a process nobody can judge count as living.
 */
function starterEnded(folder: string, identity: Identity): boolean {
  try {
    const note: unknown = JSON.parse(readFileSync(join(folder, STARTER), 'utf8'));
    if (typeof note !== 'object' || note === null) return false;
    // Exactly the two fields the writer writes; a record with anything more is another form.
    if (Object.keys(note).length !== 2) return false;
    const { pid, created } = note as { pid?: unknown; created?: unknown };
    if (!Number.isSafeInteger(pid) || typeof created !== 'string') return false;
    return identity.state({ pid: pid as number, created }) === 'ended';
  } catch {
    return false;
  }
}

/** Since when a running step holds its slot, until when at the latest, and the command that ends it. */
async function stepFacts(jobDirectory: string): Promise<string> {
  const [, acquisition, stateDir] = STEP.exec(basename(jobDirectory)) ?? [];
  if (acquisition === undefined) return '';
  try {
    const { holds } = await slotsOf(jobDirectory, stateDir!).status();
    const hold = holds.find((item) => item.acquisition === acquisition);
    if (hold === undefined) return '';
    const state = stateDir === executionDefaults.slots.stateDir ? '' : ` --state-dir ${stateDir}`;
    return ` Its tests run since ${hold.acquiredAt} and end by themselves at ${hold.deadline} at the latest. To end them now: temrax slot cancel --acquisition ${acquisition}${state}`;
  } catch {
    return '';
  }
}

/** The refusal for a job that still runs, with what is known of the step it runs in. */
const busy = async (sentence: string, jobDirectory: string | undefined) =>
  new CliRefusal(
    'checkout_busy',
    sentence + (jobDirectory === undefined ? '' : await stepFacts(jobDirectory)),
  );

/** The step of a verification's folder that is at its work, if any. */
function runningStepIn(folder: string, platform: NodeJS.Platform): string | undefined {
  return jobsIn(folder).find(
    (job) => STEP.test(basename(job)) && leftIn(job, platform).kind === 'running',
  );
}

type EndResult =
  { readonly ended: true } | { readonly ended: false; readonly helper?: HelperFailureRecord };

/**
 * Ends a job its starter left behind and waits for the confirmed end: a step through its slot,
 * which then lets the step go, any other job through the supervisor. False when the end stays
 * unconfirmed.
 */
async function endLeftBehind(jobDirectory: string, platform: NodeJS.Platform): Promise<EndResult> {
  const [, acquisition, stateDir] = STEP.exec(basename(jobDirectory)) ?? [];
  if (acquisition !== undefined) {
    try {
      const slots = slotsOf(jobDirectory, stateDir!);
      const answer = await slots.cancel(acquisition);
      if (answer.outcome === 'unconfirmed') return { ended: false };
      // The slot frees the hold of an ended holder; what it keeps for a lease is the slot's own.
      if (answer.outcome === 'ended') await slots.reap();
    } catch {
      // The slot could not say; the supervisor below still can.
    }
  }
  for (const until = Date.now() + END_WAIT_MS; ; await delay(AGAIN_MS)) {
    try {
      const ticket = hostSupervisor.recover(recordsOf(jobDirectory));
      if (ticket === undefined) return { ended: true };
      const state = hostSupervisor.cancel(ticket);
      if (terminalStates.includes(state.state)) return { ended: true };
      if (platform === 'win32' && state.state === 'unconfirmed' && state.helper !== undefined)
        return { ended: false, helper: state.helper };
    } catch (error) {
      if (isGone(recordsOf(jobDirectory))) return { ended: true };
      const helper = platform === 'win32' ? helperRecordOf(error) : null;
      if (helper !== null) return { ended: false, helper };
    }
    if (Date.now() >= until) return { ended: false };
  }
}

/**
 * Refuses while an earlier verification of this checkout left a job without a confirmed end. A job
 * that still runs is ended first when the process that started its verification is proven ended;
 * the answer is whether anything was ended.
 */
async function checkEarlierJobs(
  jobRoot: string,
  own: Owner,
  identity: Identity,
  birth: bigint | undefined,
  platform: NodeJS.Platform,
  failedEarlier: Set<string>,
): Promise<boolean> {
  let ended = false;
  for (const name of readdirSync(jobRoot)) {
    const [, path, folder, run] = ownFolder.exec(name) ?? [];
    if (run === undefined || run === own.run || !same({ path: path!, folder: folder! }, own))
      continue;
    const earlier = join(jobRoot, name);
    if (path !== own.path && birth !== undefined && starterEnded(earlier, identity)) {
      try {
        const old = readFileSync(join(earlier, BIRTH), 'utf8');
        if (/^[1-9][0-9]{0,19}\n$/u.test(old) && BigInt(old) < birth) continue;
      } catch {
        // Older versions have no such note. Keep the original path and inode checks.
      }
    }
    try {
      for (const job of jobsIn(earlier)) {
        const left = await settled(job, platform);
        if (left !== 'running') continue;
        if (!starterEnded(join(jobRoot, name), identity)) throw await busy(BUSY_JOB, job);
        const stopped = await endLeftBehind(job, platform);
        if (!stopped.ended)
          throw stopped.helper ? unconfirmedHelper(stopped.helper) : unconfirmed(job);
        ended = true;
      }
    } catch (error) {
      failedEarlier.add(name);
      throw error;
    }
  }
  const refuse = async (jobDirectory: string, running: string) => {
    const left = await settled(jobDirectory, platform);
    if (left === 'running') throw new CliRefusal('checkout_busy', running);
  };
  // Up to 1.0 all checkouts shared these two. A job there may belong to this checkout.
  for (const job of VERIFY_JOBS)
    await refuse(
      join(jobRoot, job),
      'An older version of Temrax verifies on this computer and does not say in which checkout. Start again when it has ended.',
    );
  return ended;
}

/** What the user does about a job without a confirmed end. */
export const unconfirmedCure = (jobDirectory: string) =>
  `End every process it may have left (restart the computer), then move this folder away: ${jobDirectory}`;

const unconfirmed = (jobDirectory: string, denied = false) =>
  new CliRefusal(
    'end_unconfirmed',
    `An earlier Temrax verification left a job without a confirmed end. ${denied ? folderAdvice(recordsOf(jobDirectory)) + ' ' : ''}${unconfirmedCure(jobDirectory)}`,
  );

/**
 * Runs `run` as the only verification of the checkout `repository`, with job directories of its
 * own. A second one is refused at once (`checkout_busy`).
 */
export async function ownCheckout<T>(
  host: Host,
  repository: string,
  run: (places: OwnedPlaces) => Promise<T>,
): Promise<T> {
  const { state } = placesOf(host.home);
  try {
    createPrivateFolder(state, host.platform, host.environment);
  } catch (error) {
    if (isSandboxPlatform(host.platform) && deniedAccess(error))
      throw new CliRefusal('state_unreadable', macAdvice(host, 'write'));
    throw error;
  }
  const places = verifyPlaces(state);
  const { jobRoot } = places;
  const identity = identityProbe();
  const record = fileSlotBackend(join(jobRoot, 'owners'), identity);
  // Both operations read under the lock. A denied read can arrive as state_unreadable.
  // A malformed record that we did read is diagnosed separately by ownersOf.
  function recordError(error: unknown): never {
    if (
      isSandboxPlatform(host.platform) &&
      error instanceof SlotRefusal &&
      error.code === 'state_unreadable'
    )
      throw new CliRefusal(error.code, macAdvice(host, 'read'));
    throw error;
  }
  /** Changes the record in one step, from the owners whose process is not proven ended. */
  const change = async (next: (living: readonly Owner[]) => readonly Owner[], match?: Checkout) => {
    for (;;) {
      const text = await record.read().catch(recordError);
      const living: Owner[] = [];
      for (const owner of ownersOf(text)) {
        if (over.has(owner.run)) continue;
        const before = host.platform === 'win32' ? (identity.lastFailure?.() ?? null) : null;
        const state = identity.state(owner);
        if (state === 'ended') continue;
        if (match !== undefined && same(owner, match) && state === 'unknown') {
          const after = host.platform === 'win32' ? (identity.lastFailure?.() ?? null) : null;
          if (after !== null && after !== before) throw windowsHelperRefusal(after);
        }
        living.push(owner);
      }
      if (await record.compareAndSet(text, recordOf(next(living))).catch(recordError))
        return living;
    }
  };

  let own: Owner;
  let birth: bigint | undefined;
  let other: Owner | undefined;
  try {
    mkdirSync(jobRoot, { recursive: true });
    const { birth: created, ...checkout } = checkoutOf(repository);
    birth = created;
    const me = { ...checkout, run: randomBytes(8).toString('hex') };
    await change((living) => {
      other = living.find((owner) => same(owner, me));
      if (other !== undefined) return living;
      own = { ...me, ...identity.current() };
      return [...living, own];
    }, me);
    // The other one lives, or nobody can judge it: it is told apart from nothing and never ended.
    if (other !== undefined)
      throw await busy(BUSY, runningStepIn(join(jobRoot, nameOf(other)), host.platform));
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    // The first identity lookup is wrapped by the lock. The caller's own probe can throw directly.
    const helper = host.platform === 'win32' ? helperRecordOf(error) : null;
    if (helper) throw windowsHelperRefusal(helper);
    // A refusal of the record, or what the system says when its folder is none or is not ours.
    const code = error instanceof SlotRefusal ? error.code : 'state_unreadable';
    if (host.platform === 'darwin' && code === 'helper_start_failed')
      throw new CliRefusal(code, macAdvice(host, 'helper'));
    if (isSandboxPlatform(host.platform) && deniedAccess(error))
      throw new CliRefusal(code, macAdvice(host, 'write'));
    if (code === 'identity_unavailable' && host.platform === 'win32' && process.arch !== 'x64')
      throw new CliRefusal(code, windowsRuntimeAdvice());
    throw new CliRefusal(
      code,
      `Temrax cannot read which verifications are running (${code}). When none is, move this folder away: ${join(jobRoot, 'owners')}`,
    );
  }

  const failedEarlier = new Set<string>();
  try {
    // Before the first job: whoever finds a job of this verification later can ask who started it.
    mkdirSync(join(jobRoot, nameOf(own!)), { recursive: true });
    writeFileSync(
      join(jobRoot, nameOf(own!), STARTER),
      JSON.stringify({ pid: own!.pid, created: own!.created }),
      { flag: 'wx' },
    );
    if (birth !== undefined) {
      try {
        writeFileSync(join(jobRoot, nameOf(own!), BIRTH), `${birth}\n`, { flag: 'wx' });
      } catch {
        // Without the extra evidence a later verification still checks every match.
      }
    }
    if (await checkEarlierJobs(jobRoot, own!, identity, birth, host.platform, failedEarlier))
      host.output('stderr', new TextEncoder().encode(ENDED_EARLIER + '\n'));
    return await run({
      ...places,
      jobs: join(jobRoot, nameOf(own!)),
      reports: join(places.root, REPORTS + own!.run.slice(0, 8)),
    });
  } finally {
    await leave();
  }

  /** Lets the checkout go and removes every folder nobody needs. The result stands whatever fails. */
  async function leave(): Promise<void> {
    over.add(own.run);
    try {
      if (isDone(join(jobRoot, nameOf(own)), host.platform)) discard(jobRoot, nameOf(own));
      // An owner enters the record before its folder exists. So a folder seen before the record is
      // read belongs to an owner in it, or to one that is gone.
      const names = readdirSync(jobRoot);
      const reports = readdirSync(places.root).filter((name) => ownReports.test(name));
      const living = await change((owners) => owners.filter(({ run }) => run !== own.run));
      const owned = new Set(living.map(({ run }) => run));
      for (const name of names) {
        const run = ownFolder.exec(name)?.[3];
        if (name.startsWith(REMOVED)) discard(jobRoot, name);
        else if (
          run !== undefined &&
          !owned.has(run) &&
          !failedEarlier.has(name) &&
          isDone(join(jobRoot, name), host.platform)
        )
          discard(jobRoot, name);
      }
      // A test that outlives its Temrax still writes its report. Its folder of jobs is there then.
      const kept = [
        ...owned,
        ...readdirSync(jobRoot).map((name) => ownFolder.exec(name)?.[3] ?? ''),
      ];
      for (const name of reports)
        if (!kept.some((run) => run.startsWith(ownReports.exec(name)![1]!)))
          rmSync(join(places.root, name), { recursive: true, force: true });
    } catch {
      // The next verification takes this one out of the record and tidies up in its place.
    }
  }
}

/** The slots for the steps of a verification. It notes each one before anything starts in it. */
export const notedSlots = (slots: Slots, { jobs }: OwnedPlaces, stateDir: string): Slots => ({
  ...slots,
  async acquire(request, options) {
    const hold = await slots.acquire(request, options);
    const note = join(jobs, `step-${hold.acquisition}-${stateDir}`);
    try {
      mkdirSync(note, { recursive: true });
    } catch (error) {
      await hold.release();
      throw error;
    }
    return {
      ...hold,
      async release() {
        await hold.release();
        // The slot lets a step go only after its confirmed end. What it cannot remove of the records
        // then proves nothing any more, so the note must not point at it.
        try {
          rmSync(note, { recursive: true, force: true, maxRetries: 2 });
        } catch {
          // Mostly the records are gone as well, and then the note says nothing.
        }
      },
    };
  },
});

/** The step this verification runs now, or `null`. It runs one at a time. */
export function runningStep({ jobs }: OwnedPlaces): RunningStep | null {
  for (const job of jobsIn(jobs).filter((path) => STEP.test(basename(path))))
    try {
      const ticket = hostSupervisor.recover(recordsOf(job));
      const state = ticket && hostSupervisor.inspect(ticket);
      if (state?.state === 'running' && state.root)
        return { root: state.root.pid, processes: () => jobProcesses(ticket!) };
    } catch {
      // Its slot let it go in between.
    }
  return null;
}

/**
 * Every job directory of verifications there is, those of versions up to 1.0 included, with the
 * folder of its records. Moving the first one away lets the checkout go.
 */
export function verifyJobDirectories(
  jobRoot: string,
): readonly { readonly jobDirectory: string; readonly records: string }[] {
  if (isGone(jobRoot)) return [];
  const folders = readdirSync(jobRoot).filter((name) => ownFolder.test(name));
  return [jobRoot, ...folders.map((name) => join(jobRoot, name))]
    .flatMap(jobsIn)
    .map((jobDirectory) => ({ jobDirectory, records: recordsOf(jobDirectory) }))
    .filter(({ records }) => !isGone(records));
}
