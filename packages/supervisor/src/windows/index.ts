import { commandDigest, connectIO, validateIO, firstErrorBytes } from '../io.ts';
import type { CommandIO } from '../io.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { generations, startRequest, type StartRequest } from '../generations.ts';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  callCause,
  classifyHelper,
  firstCause,
  HelperFailure,
  LaunchUnconfirmed,
  recordFirstCause,
  withFirstCause,
} from '../helper.ts';
import type { HelperFailureRecord } from '../helper.ts';
import type { ArtifactRecord, PublishHost } from '../artifact.ts';
import {
  heldDetail,
  provisionRefusal,
  publishHost,
  publishVersion,
  readArtifactRecord,
  releaseArtifact,
  useArtifact,
  writeArtifactRecord,
} from '../artifact.ts';
import { checkOwnedFolder, FOLDER_TIMEOUT_MS } from './folders.ts';
import { StorageTimeout } from './storage-reader.ts';
import {
  checkedWindowsHelper,
  chooseVersion,
  FIRST_START_MS,
  keeperArguments,
  provision,
  retiredKeeper,
  windowsBuilder,
} from './provision.ts';

export { checkOwnedFolder };

export interface Ticket {
  readonly slot: string;
  readonly generation: number;
  readonly token: string;
}
export interface Command extends CommandIO {
  readonly timeoutMs?: number;
  /** Optional absolute epoch deadline (ms): all elapsed time before keeper dispatch counts against it. */
  readonly deadline?: number;
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
}
interface Identity {
  readonly pid: number;
  readonly created: string;
}
export type State =
  | {
      readonly state: 'unconfirmed';
      readonly reason: string;
      /** The helper failure that left the end unproven, when one did; its cause unchanged. */
      readonly helper?: HelperFailureRecord;
    }
  | {
      readonly state: 'reserved' | 'running' | 'stop-requested';
      readonly root?: Identity;
      /** The job's recorded first helper failure, for diagnosis; the job has not ended. */
      readonly helper?: HelperFailureRecord;
    }
  | { readonly state: 'launch-failed' | 'crash-cleanup' }
  | {
      readonly state: 'confirmed-end';
      readonly root: Identity;
      readonly exitCode: number;
      readonly output: 'complete' | 'incomplete';
      readonly lostBytes: number;
    };

export interface OccupiedDetail {
  readonly slot: string;
  readonly generation: number;
  readonly since: string | null;
  readonly state: State['state'];
  readonly reason: string | null;
}

export interface SlotDiagnosis {
  readonly generation: number | null;
  readonly state: State['state'] | 'unused';
  readonly reason: string | null;
  readonly root: Identity | null;
  readonly since: string | null;
  readonly helper: HelperFailureRecord | null;
}

export function generationSince(folder: string): string | null {
  for (const target of [join(folder, 'request'), folder]) {
    try {
      const stat = lstatSync(target);
      if (Number.isFinite(stat.mtimeMs)) return new Date(stat.mtimeMs).toISOString();
    } catch {
      // fall through
    }
  }
  return null;
}

/** The refusal of a start whose reservation another program held, as the cause's detail begins. */
export const RESERVATION_HELD = 'reservation-held';
const nonce = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const unknown = (reason: string, failure?: HelperFailure): State =>
  failure === undefined
    ? { state: 'unconfirmed', reason }
    : { state: 'unconfirmed', reason, helper: failure.record };
const directory = (t: Pick<Ticket, 'slot' | 'generation'>) =>
  join(t.slot, 'generation-' + t.generation);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function fields(folder: string, name: string) {
  const file = join(folder, name);
  try {
    if (!lstatSync(file).isFile()) throw new Error('invalid-record');
    return readFileSync(file, 'utf8').split('\n');
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}
function identity(parts?: string[]): Identity | undefined {
  if (
    !parts ||
    parts.length !== 3 ||
    !/^[1-9]\d{0,9}$/.test(parts[1]!) ||
    !/^[1-9]\d{16,17}$/.test(parts[2]!)
  )
    return;
  const pid = Number(parts[1]);
  if (pid <= 0xffffffff) return { pid, created: parts[2]! };
}
function confirmed(record: string[], root: Identity | undefined): State {
  if (record.length === 2 && record[1] === 'launch-failed' && !root)
    return { state: 'launch-failed' };
  const [, state, pid, born, code, output, lost] = record;
  if (
    record.length === 7 &&
    state === 'confirmed-end' &&
    root &&
    pid === String(root.pid) &&
    born === root.created &&
    /^(0|[1-9]\d*)$/.test(code!) &&
    Number(code) <= 0xffffffff &&
    (output === 'complete' || output === 'incomplete') &&
    /^(0|[1-9]\d*)$/.test(lost!) &&
    Number.isSafeInteger(Number(lost)) &&
    (output === 'incomplete' || lost === '0')
  ) {
    return { state, root, exitCode: Number(code), output, lostBytes: Number(lost) };
  }
  return unknown('record-unreadable');
}
interface RequestRecord {
  id: string;
  token: string;
  command: string;
  parent: Identity;
}
function requestAt(folder: string): RequestRecord | undefined {
  const record = fields(folder, 'request');
  if (!record) return;
  const [id, token, command, pid, created] = record;
  const parent = identity([token!, pid!, created!]);
  if (record.length !== 5 || !nonce.test(id!) || !nonce.test(token!) || !command || !parent)
    throw new Error('record-unreadable');
  return { id: id!, token: token!, command, parent };
}
// One helper call, with the classification of its failure. Nothing is retried: a call that gave no
// usable answer is reported with what Node and the operating system said.
// A helper version with its one check: `checked()` runs the check and gives the path to start.
interface Helper {
  readonly path: string;
  checked(): string;
}
const helperOfArtifact = (artifact: ArtifactRecord): Helper => ({
  path: artifact.path,
  checked: () => checkedWindowsHelper(artifact),
});
function native(exe: Helper, args: string[]) {
  // The version passes the one check immediately before every call; a refusal throws, nothing runs.
  const path = exe.checked();
  const since = Date.now();
  const result = spawnSync(path, keeperArguments(path, args), {
    windowsHide: true,
    timeout: FIRST_START_MS,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout,
    ran: result.error === undefined && result.status !== null,
    failure: (detail: string | null = null) =>
      classifyHelper(callCause(args[0]!, path, result, detail), since),
  };
}
// This process's creation time, by the helper that first answered it exactly. It cannot change
// while this process lives, and no other process's is ever kept. Another helper is asked itself, so
// each has run once before a reservation names it: one that is refused or gives no answer here
// proves the job not started, as at its registration.
const ownCreated = new Map<string, string>();
function ownCreation(exe: Helper): string {
  const known = ownCreated.get(exe.path);
  if (known !== undefined) return known;
  let birth: ReturnType<typeof native>;
  try {
    birth = native(exe, ['birth', String(process.pid)]);
  } catch (error) {
    throw provisionRefusal(error);
  }
  if (!birth.ran || birth.status !== 0) throw birth.failure();
  if (!/^[1-9]\d{16,17}$/.test(birth.stdout)) throw birth.failure('unreadable-answer');
  ownCreated.set(exe.path, birth.stdout);
  return birth.stdout;
}
// 0 for the same living process, 3 when it ended; otherwise the failure, its cause kept.
function living(exe: Helper, target: Identity): 0 | 3 | HelperFailure {
  const answer = native(exe, ['identity', String(target.pid), target.created]);
  return answer.ran && (answer.status === 0 || answer.status === 3)
    ? answer.status
    : answer.failure();
}
// The keepers this process started, by ticket, until Node reports their exit. Node holds the handle
// of each: a question through it reaches exactly that process, whatever becomes of its number.
const startedKeepers = new Map<string, ChildProcess>();
/** Whether the job's keeper is one this process started and Windows says that it runs now. */
function runsHere(t: Ticket, keeper: Identity): boolean {
  const child = startedKeepers.get(t.token);
  return child !== undefined && child.pid === keeper.pid && child.kill(0);
}
function inspectWith(exe: Helper, t: Ticket, mutate = true): State {
  if (!Number.isSafeInteger(t.generation) || t.generation < 1 || !nonce.test(t.token))
    return unknown('invalid-ticket');
  const folder = directory(t);
  if (!lstatSync(folder).isDirectory()) return unknown('record-unreadable');
  const owner = fields(folder, 'keeper');
  const request = requestAt(folder);
  if (request && request.token !== t.token) return unknown('identity-mismatch');
  if (request && !owner) {
    const parent = living(exe, request.parent);
    // Without an answer the spawner may still launch: unproven, with the helper's cause.
    if (parent instanceof HelperFailure) return unknown('identity-unavailable', parent);
    if (parent === 3) {
      if (!mutate) return unknown('launch-undecided');
      // The helper binds itself via the same exclusive file before it can create any process.
      const sealed = native(exe, ['seal', folder, t.token]);
      if (sealed.ran && sealed.status === 0) return { state: 'launch-failed' };
      // A seal loses its race only to the helper's own binding, which the record then shows;
      // any other failed or unread answer proves nothing and keeps its cause.
      if (!fields(folder, 'keeper')) return unknown('seal-failed', sealed.failure());
      return unknown('starting');
    }
    return isStopRequested(folder, t.token) ? { state: 'stop-requested' } : unknown('starting');
  }
  if (request && owner?.length === 2 && owner[0] === t.token && owner[1] === 'retired')
    return { state: 'launch-failed' };
  const keeper = identity(owner);
  if (!keeper || owner![0] !== t.token) return unknown('identity-mismatch');
  // Check identity first. Evidence read after confirmed death can no longer race a writer. A
  // receipt decides whether its keeper lives or not, and a keeper of this process needs no helper
  // to be seen running; that it ended is always the helper's answer.
  const received = fields(folder, 'receipt') !== undefined;
  const asked = !received && !runsHere(t, keeper);
  const live = asked ? living(exe, keeper) : 0;
  // A failed identity call stays the cause of every unproven answer read after it.
  const seen = live instanceof HelperFailure ? live : undefined;
  let decided: State;
  try {
    decided = ((): State => {
      const intent = fields(folder, 'intent'),
        rootRecord = fields(folder, 'root'),
        receipt = fields(folder, 'receipt');
      const readError = fields(folder, 'read-error');
      if (readError)
        return unknown(
          readError.length === 2 && readError[0] === t.token && /^[0-9]+$/.test(readError[1]!)
            ? 'pipe-read-failed'
            : 'record-unreadable',
        );
      const root = identity(rootRecord);
      if (intent && (intent.length !== 2 || intent[0] !== t.token || intent[1] !== 'launch'))
        return unknown('record-unreadable');
      if (rootRecord && (!root || rootRecord[0] !== t.token)) return unknown('record-unreadable');
      if (receipt) {
        // The recorded version is checked for every end after its receipt was read: it may have had
        // nothing to answer, and it may have changed while it answered.
        exe.checked();
        if (!intent || receipt[0] !== t.token) return unknown('record-unreadable');
        // A fast root may publish its identity and exit between the two reads.
        const terminalRoot = fields(folder, 'root');
        if (terminalRoot && (!identity(terminalRoot) || terminalRoot[0] !== t.token))
          return unknown('record-unreadable');
        return confirmed(receipt, identity(terminalRoot));
      }
      if (received || (!intent && root)) return unknown('record-unreadable');
      if (live === 3) {
        if (!intent) return { state: 'launch-failed' };
        if (!request) return unknown('witness-lost');
        if (!mutate) return unknown('keeper-lost');
        const cleanup = native(exe, ['cleanup', request.token]);
        // Only 0 confirms an empty job; any other answer or none keeps its cause.
        if (!cleanup.ran || cleanup.status !== 0)
          return unknown('cleanup-pending', cleanup.failure());
        const ended = root ? living(exe, root) : 3;
        if (ended instanceof HelperFailure) return unknown('cleanup-pending', ended);
        if (ended !== 3) return unknown('cleanup-pending');
        return { state: 'crash-cleanup' };
      }
      if (live instanceof HelperFailure) return unknown('identity-unavailable', live);
      const empty = fields(folder, 'empty');
      if (empty)
        return unknown(
          empty.length === 2 && empty[0] === t.token && empty[1] === 'zero-members'
            ? 'writer-outstanding'
            : 'record-unreadable',
        );
      return {
        state: isStopRequested(folder, t.token) ? 'stop-requested' : root ? 'running' : 'reserved',
        root,
      };
    })();
  } catch (error) {
    // A version the check refused is its own answer, never hidden behind an earlier failure.
    if (seen !== undefined && !refusedVersion(error)) return unknown('record-unreadable', seen);
    throw error;
  }
  return seen !== undefined && decided.state === 'unconfirmed' && decided.helper === undefined
    ? { ...decided, helper: seen.record }
    : decided;
}
function isStopRequested(folder: string, token: string) {
  try {
    return lstatSync(join(folder, 'cancel-' + token)).isDirectory();
  } catch (error) {
    if (!absent(error)) throw error;
    return false;
  }
}
// The helper a job started with: its generation's artifact record, checked against the recorded
// digest. A generation reserved before artifacts were recorded, or recorded with the retired keeper
// compiled at run time, is answered by the current keeper: same verbs, records and job names.
function helperOf(t: Ticket): Helper {
  const record = readArtifactRecord(directory(t));
  return helperOfArtifact(record === undefined || retiredKeeper(record) ? provision() : record);
}
const refusedVersion = (error: unknown) =>
  error instanceof Error && error.message === 'artifact-unavailable';
// A job whose recorded helper is gone, changed or outside a checked store is never inspected with
// another one: unproven.
function inspectRecorded(t: Ticket, mutate = true): State {
  try {
    return inspectWith(helperOf(t), t, mutate);
  } catch (error) {
    // The check refused the version before one of the inspection's calls: unproven.
    if (refusedVersion(error)) return unknown('artifact-unavailable');
    // A store check or a build that failed answers nothing about the job: unproven, cause kept.
    if (error instanceof HelperFailure) return unknown('helper-failed', error);
    throw error;
  }
}

/**
 * Non-mutating read-only diagnosis of a Windows job directory for `temrax doctor`:
 * never calls `seal`, never calls `cleanup`, and never writes into the job directory.
 */
export function diagnose(slot: string): SlotDiagnosis {
  try {
    const resolved = resolve(slot);
    checkOwnedFolder(resolved);
    const tickets = history(resolved, 'all');
    const latest = tickets.at(-1);
    if (!latest) {
      return {
        generation: null,
        state: 'unused',
        reason: null,
        root: null,
        since: null,
        helper: null,
      };
    }
    const folder = directory(latest);
    const since = generationSince(folder);
    const state = inspectRecorded(latest, false);
    const kept = ['confirmed-end', 'launch-failed', 'crash-cleanup'].includes(state.state)
      ? null
      : (firstCause(folder) ?? ('helper' in state ? (state.helper ?? null) : null));
    return {
      generation: latest.generation,
      state: state.state,
      reason: state.state === 'unconfirmed' ? state.reason : null,
      root: 'root' in state && state.root ? state.root : null,
      since,
      helper: kept,
    };
  } catch (error) {
    if (error instanceof HelperFailure) {
      return {
        generation: null,
        state: 'unconfirmed',
        reason: 'helper-failed',
        root: null,
        since: null,
        helper: error.record,
      };
    }
    return {
      generation: null,
      state: 'unconfirmed',
      reason: 'record-unreadable',
      root: null,
      since: null,
      helper: null,
    };
  }
}
function inspectionFailure(error: unknown): State {
  return error instanceof HelperFailure
    ? unknown('helper-failed', error)
    : unknown('record-unreadable');
}

function inspectOwned(ticket: Ticket): State {
  if (!validTicket(ticket)) return unknown('invalid-ticket');
  let state: State;
  try {
    state = inspectRecorded(ticket);
  } catch (error) {
    state = inspectionFailure(error);
  }
  return withFirstCause(directory(ticket), state);
}
const validTicket = (t: Ticket) =>
  typeof t.slot === 'string' &&
  Number.isSafeInteger(t.generation) &&
  t.generation >= 1 &&
  nonce.test(t.token);
export function reap(ticket: Ticket): State {
  try {
    checkOwnedFolder(ticket.slot);
  } catch (error) {
    const state = inspectionFailure(error);
    return validTicket(ticket) ? withFirstCause(directory(ticket), state) : state;
  }
  return inspectOwned(ticket);
}
export const inspect = reap;

function currentRequest(ticket: Ticket): boolean {
  const folder = directory(ticket);
  return (
    generations(ticket.slot, 'latest').at(-1) === ticket.generation &&
    requestAt(folder)?.token === ticket.token &&
    !isStopRequested(folder, ticket.token)
  );
}

/** Only the slot wait can repeat the ownership read, before inspection or cause persistence. */
export async function inspectWaiting(
  ticket: Ticket,
  deadline: number,
  current: () => Promise<boolean>,
): Promise<State> {
  try {
    checkOwnedFolder(ticket.slot);
  } catch (error) {
    const failed = inspectionFailure(error);
    if (!validTicket(ticket)) return failed;
    const keep = () => withFirstCause(directory(ticket), failed);
    if (!(error instanceof HelperFailure) || error.record.outcome !== 'helper_start_failed')
      return keep();
    const { cause } = error.record;
    if (
      !(error instanceof StorageTimeout) &&
      !(cause.call === 'owner-check' && cause.code === 'ETIMEDOUT')
    )
      return keep();
    try {
      if (!(deadline - Date.now() > FOLDER_TIMEOUT_MS)) return keep();
      if (error instanceof StorageTimeout) await error.retire();
      if (!(await current()) || deadline - Date.now() <= FOLDER_TIMEOUT_MS) return keep();
      checkOwnedFolder(ticket.slot);
      if (!currentRequest(ticket) || Date.now() >= deadline) return keep();
      // Read only. Neither seal nor cleanup can be decided by a delayed observation.
      const state = inspectRecorded(ticket, false);
      if (!(await current()) || !currentRequest(ticket) || Date.now() >= deadline) return keep();
      if (state.state === 'unconfirmed' && state.reason !== 'writer-outstanding') return keep();
      return withFirstCause(directory(ticket), state);
    } catch {
      // A second miss, refusal or unreadable hold leaves the first failure and the hold intact.
      return keep();
    }
  }
  return inspectOwned(ticket);
}
/**
 * Whether a job this process started plainly still runs: its keeper lives and has published nothing
 * about an end, so an inspection could not answer more. A wait asks this between inspections. It
 * is no answer about the job: after `false`, also for a job of another process, `inspect` decides.
 */
export function seenRunning(ticket: Ticket): boolean {
  try {
    const folder = directory(ticket);
    const owner = fields(folder, 'keeper');
    const keeper = identity(owner);
    return (
      keeper !== undefined &&
      owner![0] === ticket.token &&
      runsHere(ticket, keeper) &&
      !['receipt', 'empty', 'read-error'].some((name) => existsSync(join(folder, name)))
    );
  } catch {
    // An unreadable record is for the inspection to name.
    return false;
  }
}

// Reads the numbers of the processes in a job object. It opens the job for queries alone, so nothing
// here can change it, and the pinned keeper needs no verb for it.
const MEMBERS = `import ctypes, sys
kernel = ctypes.WinDLL("kernel32")
kernel.OpenJobObjectW.restype = ctypes.c_void_p
job = kernel.OpenJobObjectW(4, 0, sys.argv[1])
if not job: sys.exit(3)
ids = (ctypes.c_size_t * 4097)()
kernel.QueryInformationJobObject(ctypes.c_void_p(job), 3, ids, ctypes.sizeof(ids), None)
print(*ids[1 : 1 + (ids[0] >> 32)])`;

/** The processes a job holds now, whoever their parent is. Empty when the system does not say. */
export function members(ticket: Ticket): readonly number[] {
  if (!nonce.test(ticket.token)) return [];
  const { status, stdout } = spawnSync(
    helperOfArtifact(provision()).checked(),
    ['-I', '-S', '-B', '-c', MEMBERS, `Global\\Temrax.Job.${ticket.token}`],
    { windowsHide: true, timeout: FIRST_START_MS, encoding: 'utf8' },
  );
  return status === 0 ? (stdout.match(/[0-9]+/gu) ?? []).map(Number) : [];
}

function history(slot: string, read: 'latest' | 'all'): Ticket[] {
  const tickets: Ticket[] = [];
  for (const generation of generations(slot, read)) {
    const folder = directory({ slot, generation });
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error('invalid-generation');
    } catch {
      throw new Error('invalid-generation');
    }
    const token = requestAt(folder)?.token ?? fields(folder, 'keeper')?.[0];
    if (!token || !nonce.test(token)) throw new Error('record-unreadable');
    tickets.push({ slot, generation, token });
  }
  return tickets;
}
export function recover(slot: string): Ticket | undefined {
  checkOwnedFolder(slot);
  return history(resolve(slot), 'latest').at(-1);
}
export function cancel(ticket: Ticket): State {
  const state = inspect(ticket);
  if (
    state.state === 'running' ||
    state.state === 'reserved' ||
    (state.state === 'unconfirmed' &&
      ['starting', 'pipe-read-failed', 'identity-unavailable', 'seal-failed'].includes(
        state.reason,
      ))
  ) {
    // A helper failure already seen is the answer: a second inspection never replaces it. A
    // marker that cannot be written never replaces the state's kept cause either.
    const seen = state.state === 'unconfirmed' && state.helper !== undefined;
    const kept = 'helper' in state && state.helper !== undefined;
    try {
      mkdirSync(join(directory(ticket), 'cancel-' + ticket.token));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        if (kept) return state;
        throw error;
      }
    }
    if (seen) return state;
    return inspect(ticket);
  }
  return state;
}
/**
 * Starts a job in the job directory `slot` under the request ID `requestId` (a fresh one when
 * omitted). One request ID is started by one caller at a time; a retry of a request is sequential
 * and returns the request's ticket. A `HelperFailure` from `start` proves only that this call
 * reserved nothing: a caller that reuses an ID concurrently must not infer the request's state from
 * it.
 */
export async function start(
  slot: string,
  command: Command,
  requestId?: string,
  host: PublishHost = publishHost,
): Promise<Ticket> {
  const request = startRequest(requestId);
  if (!nonce.test(request.id)) throw new Error('invalid-request-id');
  validateIO(command);
  const timeout = command.timeoutMs ?? 3600000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error('invalid-deadline');
  // An explicit absolute `deadline` (such as `executionWith`) bounds all elapsed time until keeper
  // dispatch, including provisioning, `birth`, reservation waits and `exe.checked()`. Without one,
  // `timeoutMs` is the relative keeper timeout and only reservation wait time counts against it.
  const deadlineAt =
    command.deadline !== undefined && Number.isFinite(command.deadline)
      ? host.now() + Math.min(timeout, Math.max(0, command.deadline - Date.now()))
      : undefined;
  return startAttempt(slot, command, request, host, timeout, deadlineAt, 0);
}

async function startAttempt(
  slot: string,
  command: Command,
  start: StartRequest,
  host: PublishHost,
  timeout: number,
  deadlineAt: number | undefined,
  waitedMs: number,
): Promise<Ticket> {
  // The job directory is checked as before; an earlier start of this request answers with its
  // ticket before any helper version is provisioned, so a provisioning refusal (a helper failure:
  // proven not started) can only come from a request that has no reservation.
  checkOwnedFolder(slot);
  slot = resolve(slot);
  const fingerprint = commandDigest(command, [
    command.executable,
    command.cwd,
    command.args,
    timeout,
  ]);
  const prior = history(slot, start.read);
  for (const ticket of start.read === 'all' ? prior : []) {
    const request = requestAt(directory(ticket));
    if (request?.id === start.id) {
      if (request.command !== fingerprint) throw new Error('request-conflict');
      return ticket;
    }
  }
  const artifact = chooseVersion();
  const exe = helperOfArtifact(artifact);
  if (
    !isAbsolute(command.executable) ||
    !isAbsolute(command.cwd) ||
    !statSync(command.executable).isFile() ||
    !statSync(command.cwd).isDirectory() ||
    !command.args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
  )
    throw new Error('invalid-command');
  const previous = prior.at(-1);
  if (previous) {
    // The earlier job's answer with its first cause, as every other inspection gives it, from the
    // helper that job started with.
    const folder = directory(previous);
    const state = withFirstCause(folder, inspectRecorded(previous));
    if (!['confirmed-end', 'crash-cleanup', 'launch-failed'].includes(state.state)) {
      // A helper store that would refuse every job is named before the unproven earlier one.
      if (state.state === 'unconfirmed') provision();
      const occupied: OccupiedDetail = {
        slot,
        generation: previous.generation,
        since: generationSince(folder),
        state: state.state,
        reason: state.state === 'unconfirmed' ? state.reason : null,
      };
      // The earlier job may still run; its kept cause, if any, travels with the refusal.
      throw Object.assign(new Error('occupied'), {
        helper: 'helper' in state ? (state.helper ?? null) : null,
        occupied,
      });
    }
  }
  const ticket = { slot, generation: (previous?.generation ?? 0) + 1, token: randomUUID() };
  const attempt = join(slot, 'attempt-' + ticket.token);
  mkdirSync(attempt);
  const folder = directory(ticket);
  const staged = join(attempt, 'reservation');
  mkdirSync(staged);
  // Before the reservation exists: a failure here proves the job never started.
  const created = ownCreation(exe);
  writeFileSync(
    join(staged, 'request'),
    [start.id, ticket.token, fingerprint, process.pid, created].join('\n'),
    { flag: 'wx', flush: true },
  );
  // The generation records the helper version it starts with; every later answer runs that one.
  writeArtifactRecord(staged, artifact);
  useArtifact(artifact, folder, ticket.token, windowsBuilder);
  // The reservation is new files in a new folder, as a helper version is: the rename waits while
  // another program holds them and no reservation stands at the name, bounded by what remains of
  // the job's own time limit.
  const waitBudget = deadlineAt !== undefined ? deadlineAt - host.now() : timeout - waitedMs;
  if (waitBudget <= 0) {
    releaseArtifact(artifact, ticket.token, host);
    throw new Error('launch-timeout');
  }
  const waitStarted = deadlineAt === undefined ? host.now() : 0;
  let placed: ReturnType<typeof publishVersion>;
  try {
    placed = publishVersion(staged, folder, host, waitBudget);
  } catch (error) {
    releaseArtifact(artifact, ticket.token, host);
    throw error;
  }
  const totalWaited =
    deadlineAt === undefined ? waitedMs + Math.max(0, host.now() - waitStarted) : waitedMs;
  if (placed !== 'published') {
    releaseArtifact(artifact, ticket.token, host);
    // Held for the whole wait: nothing was reserved, so the job is proven not started.
    if (placed === 'held')
      throw classifyHelper(
        callCause('reserve', slot, {}, heldDetail(RESERVATION_HELD, attempt)),
        Date.now(),
      );
    // Another start reserved this generation first; the request is judged against it anew.
    if (!lstatSync(folder).isDirectory()) throw new Error('invalid-reservation');
    return startAttempt(slot, command, start, host, timeout, deadlineAt, totalWaited);
  }
  const remaining = Math.ceil(
    deadlineAt !== undefined ? deadlineAt - host.now() : timeout - totalWaited,
  );
  if (remaining <= 0) {
    // Rename itself finished only after the job's time limit had elapsed; retire the unbound
    // reservation without launching the keeper.
    try {
      native(exe, ['seal', folder, ticket.token]);
    } catch {
      // An unsealed reservation is settled via LaunchUnconfirmed below.
    }
    const failure = new Error('launch-timeout');
    if (inspectRecorded(ticket).state === 'launch-failed') throw failure;
    throw new LaunchUnconfirmed(ticket, failure);
  }
  try {
    return await launchReserved(exe, ticket, attempt, command, remaining, deadlineAt, host);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'launch-timeout' &&
      inspectRecorded(ticket).state === 'launch-failed'
    )
      throw error;
    throw new LaunchUnconfirmed(ticket, error);
  }
}

// The pauses between the looks at a launch that is not confirmed yet: most confirm soon, and a
// look only reads files.
const LAUNCH_PAUSES_MS = [5, 10, 25] as const;

async function launchReserved(
  exe: Helper,
  ticket: Ticket,
  attempt: string,
  command: Command,
  remainingTimeout: number,
  deadlineAt: number | undefined,
  host: PublishHost,
): Promise<Ticket> {
  const folder = directory(ticket);
  const verb = command.capture ? 'stream' : 'file';
  const since = Date.now();
  // A child that never bound the exclusive keeper file cannot have created a root. Whether the
  // seal held is read from the job's state afterwards, never assumed; a seal that fails proves
  // nothing and replaces nothing.
  const retireUnbound = () => {
    try {
      if (!fields(folder, 'keeper')) native(exe, ['seal', folder, ticket.token]);
    } catch {
      // An unreadable binding record leaves the reservation to the job's state.
    }
  };
  // What made the launch fail, classified with its cause before the seal runs (a seal refused
  // later cannot lend the launch its record); then the reservation is retired if it can be.
  // The helper's own first error line before the launch was confirmed (stream launches).
  let errors = (): Buffer => Buffer.alloc(0);
  const failed = (report: Parameters<typeof callCause>[2]) => {
    const failure = classifyHelper(
      callCause(verb, exe.path, { stderr: errors(), ...report }),
      since,
    );
    // The launch's failure is the job's first cause, recorded before anything else can fail.
    recordFirstCause(folder, failure.record);
    retireUnbound();
    return failure;
  };
  // The version passes the one check immediately before the launch; a refusal leaves the
  // reservation to the job's state.
  const path = exe.checked();
  // Re-judge an absolute deadline right at dispatch to the keeper, after every intervening check.
  const timeout = deadlineAt !== undefined ? Math.ceil(deadlineAt - host.now()) : remainingTimeout;
  if (timeout <= 0) {
    retireUnbound();
    throw new Error('launch-timeout');
  }
  let child;
  try {
    child = spawn(
      path,
      keeperArguments(path, [
        verb,
        folder,
        attempt,
        ticket.token,
        command.executable,
        command.cwd,
        String(timeout),
        ...command.args,
      ]),
      {
        detached: true,
        windowsHide: true,
        stdio: command.capture ? 'pipe' : 'ignore',
        ...(command.env ? { env: command.env } : {}),
      },
    );
  } catch (error) {
    // Node throws here when process creation failed (an application-control refusal is `UNKNOWN`).
    throw failed({ error });
  }
  connectIO(child, command);
  errors = firstErrorBytes(child);
  let outputClosed = false;
  child.once('close', () => {
    outputClosed = true;
  });
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    // A process that was created has a number; a later question about it that failed is no launch error.
    if (child.pid === undefined) spawnError ??= error;
  });
  if (child.pid !== undefined) {
    startedKeepers.set(ticket.token, child);
    child.once('exit', () => startedKeepers.delete(ticket.token));
  }
  child.unref();
  const deadline = Date.now() + 15000;
  let looks = 0;
  do {
    if (spawnError) {
      throw failed({ error: spawnError });
    }
    // The helper ran and reported a setup failure (the workload's own start included): no helper
    // failure; the job's receipt decides, as for any launch the helper refused.
    const setup = () => fields(attempt, 'error');
    const error = setup();
    if (error) {
      retireUnbound();
      throw new Error(error[0]);
    }
    if (fields(folder, 'root')?.[0] === ticket.token) return ticket;
    if (child.exitCode !== null || child.signalCode !== null) {
      const reported = setup();
      if (reported) {
        retireUnbound();
        throw new Error(reported[0]);
      }
      // The helper died: its last error output may still be in flight; wait for it, briefly.
      const until = Date.now() + 1000;
      while (!outputClosed && Date.now() < until) await delay(10);
      throw failed({ status: child.exitCode, signal: child.signalCode });
    }
    await delay(LAUNCH_PAUSES_MS[Math.min(looks++, LAUNCH_PAUSES_MS.length - 1)]);
  } while (Date.now() < deadline);
  throw new Error('launch-timeout');
}
