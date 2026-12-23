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
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileSlotBackend, slotJobRoot, SlotRefusal, type Slots } from '@temrax/slots';
import {
  hostSupervisor,
  identityProbe,
  jobProcesses,
  terminalStates,
} from '@temrax/supervisor/host';
import type { RunningStep } from './commands/leftovers.ts';
import type { Host } from './host.ts';
import { live } from './native-slot.ts';
import { CliRefusal } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { verifyPlaces, type OwnedPlaces } from './verify-plan.ts';

/** The job directories of one verification, below its own folder. */
const VERIFY_JOBS = ['adapter', 'listing'] as const;
/** The note of a step: an empty folder named after the acquisition and the state folder of its slot. */
const STEP = /^step-([0-9a-f]{32})-([a-z0-9][a-z0-9_-]*)$/u;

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
function topOf(folder: string): string {
  for (let at = folder; ; at = dirname(at)) {
    if (!isGone(join(at, '.git'))) return at;
    if (dirname(at) === at) return folder;
  }
}

function checkoutOf(repository: string): Checkout {
  try {
    const path = topOf(realpathSync.native(repository));
    const { dev, ino } = statSync(path, { bigint: true });
    return { path: short(path), folder: short(`${dev}:${ino}`) };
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

/** What the last job of a job directory left behind. Only a confirmed end is `nothing`. */
function leftIn(jobDirectory: string): 'nothing' | 'running' | 'unconfirmed' {
  const records = recordsOf(jobDirectory);
  try {
    const ticket = hostSupervisor.recover(records);
    if (ticket === undefined) return 'nothing';
    const state = hostSupervisor.inspect(ticket);
    if (terminalStates.includes(state.state)) return 'nothing';
    if (live(state)) return 'running';
  } catch {
    // Unreadable records prove nothing.
  }
  // A folder is moved away whole before it is removed, and a slot removes the one of a step once its
  // job has ended. So a missing one holds nothing any more.
  return isGone(records) ? 'nothing' : 'unconfirmed';
}

/** As `leftIn`, but records that are changing at this moment get time to say what became of it. */
async function settled(jobDirectory: string): Promise<ReturnType<typeof leftIn>> {
  for (let look = 1; ; look += 1) {
    const left = leftIn(jobDirectory);
    if (left !== 'unconfirmed' || look === LOOKS) return left;
    await delay(AGAIN_MS);
  }
}
const isDone = (folder: string) => jobsIn(folder).every((job) => leftIn(job) === 'nothing');

function discard(jobRoot: string, name: string): void {
  try {
    const aside = name.startsWith(REMOVED) ? name : REMOVED + randomUUID();
    if (aside !== name) renameSync(join(jobRoot, name), join(jobRoot, aside));
    rmSync(join(jobRoot, aside), { recursive: true, force: true });
  } catch {
    // Something still reads it, such as a virus scanner. A later verification removes it.
  }
}

/** Refuses while an earlier verification of this checkout left a job without a confirmed end. */
async function checkEarlierJobs(jobRoot: string, own: Owner): Promise<void> {
  const refuse = async (jobDirectory: string, running: string) => {
    const left = await settled(jobDirectory);
    if (left === 'running') throw new CliRefusal('checkout_busy', running);
    if (left === 'unconfirmed') throw unconfirmed(jobDirectory);
  };
  for (const name of readdirSync(jobRoot)) {
    const [, path, folder, run] = ownFolder.exec(name) ?? [];
    if (run !== undefined && run !== own.run && same({ path: path!, folder: folder! }, own))
      for (const job of jobsIn(join(jobRoot, name)))
        await refuse(
          job,
          'A job of an earlier Temrax verification still runs in this checkout. Start again when it has ended.',
        );
  }
  // Up to 1.0 all checkouts shared these two. A job there may belong to this checkout.
  for (const job of VERIFY_JOBS)
    await refuse(
      join(jobRoot, job),
      'An older version of Temrax verifies on this computer and does not say in which checkout. Start again when it has ended.',
    );
}

/** What the user does about a job without a confirmed end. */
export const unconfirmedCure = (jobDirectory: string) =>
  `End every process it may have left (restart the computer), then move this folder away: ${jobDirectory}`;

const unconfirmed = (jobDirectory: string) =>
  new CliRefusal(
    'end_unconfirmed',
    `An earlier Temrax verification left a job without a confirmed end. ${unconfirmedCure(jobDirectory)}`,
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
  createPrivateFolder(state, host.platform, host.environment);
  const places = verifyPlaces(state);
  const { jobRoot } = places;
  const identity = identityProbe();
  const record = fileSlotBackend(join(jobRoot, 'owners'), identity);
  /** Changes the record in one step, from the owners whose process is not proven ended. */
  const change = async (next: (living: readonly Owner[]) => readonly Owner[]) => {
    for (;;) {
      const text = await record.read();
      const living = ownersOf(text).filter(
        (owner) => !over.has(owner.run) && identity.state(owner) !== 'ended',
      );
      if (await record.compareAndSet(text, recordOf(next(living)))) return living;
    }
  };

  let own: Owner;
  try {
    mkdirSync(jobRoot, { recursive: true });
    const me = { ...checkoutOf(repository), run: randomBytes(8).toString('hex') };
    await change((living) => {
      if (living.some((owner) => same(owner, me)))
        throw new CliRefusal(
          'checkout_busy',
          'Another Temrax verification is running in this checkout. Start again when it has ended.',
        );
      own = { ...me, ...identity.current() };
      return [...living, own];
    });
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    // A refusal of the record, or what the system says when its folder is none or is not ours.
    const code = error instanceof SlotRefusal ? error.code : 'state_unreadable';
    throw new CliRefusal(
      code,
      `Temrax cannot read which verifications are running (${code}). When none is, move this folder away: ${join(jobRoot, 'owners')}`,
    );
  }

  try {
    await checkEarlierJobs(jobRoot, own!);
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
      if (isDone(join(jobRoot, nameOf(own)))) discard(jobRoot, nameOf(own));
      // An owner enters the record before its folder exists. So a folder seen before the record is
      // read belongs to an owner in it, or to one that is gone.
      const names = readdirSync(jobRoot);
      const reports = readdirSync(places.root).filter((name) => ownReports.test(name));
      const living = await change((owners) => owners.filter(({ run }) => run !== own.run));
      const owned = new Set(living.map(({ run }) => run));
      for (const name of names) {
        const run = ownFolder.exec(name)?.[3];
        if (name.startsWith(REMOVED)) discard(jobRoot, name);
        else if (run !== undefined && !owned.has(run) && isDone(join(jobRoot, name)))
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
