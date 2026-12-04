// The proof's own client of the keeper: start, inspect, cancel, reap and recover for one job
// directory, with the replacement lock of the shared contract. It mirrors the record reading of the
// Linux adapter for this proof only; it is not the supervisor package. Every record is read
// exactly: a record of another form never counts as proof of an end.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { info, plist, probe, system } from './facts.ts';

export type Mode = 'coalition' | 'group';
export interface Tools {
  readonly helper: string;
  readonly keeper: string;
  /** The boot session ID in lower case. */
  readonly boot: string;
  /** The resource coalition of this client; a job's coalition must differ from it. */
  readonly coalition: number;
  /** The launchd domain jobs are started in, `gui/<uid>`. */
  readonly domain: string;
}
export interface Ticket {
  readonly slot: string;
  readonly generation: number;
  readonly token: string;
  readonly mode: Mode;
}
export interface Command {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}
export type State =
  | { readonly state: 'confirmed-end'; readonly exitCode: number; readonly output: string }
  | { readonly state: 'crash-cleanup' }
  | { readonly state: 'launch-failed'; readonly reason: string }
  | { readonly state: 'reserved' | 'running' | 'stop-requested' }
  | { readonly state: 'unconfirmed'; readonly reason: string };
/** A start whose launchd reply is treated as lost: before the keeper bound, or after. */
export type LostReply = 'before-bind' | 'after-bind';

export const folderOf = (ticket: Pick<Ticket, 'slot' | 'generation'>) =>
  join(ticket.slot, 'generation-' + ticket.generation);
export const labelOf = (ticket: Ticket) => 'temrax.macos-proof.' + ticket.token;
export const terminal = (state: State) =>
  state.state === 'confirmed-end' ||
  state.state === 'crash-cleanup' ||
  state.state === 'launch-failed';

const pidText = /^[1-9][0-9]{0,9}$/;
const counterText = /^(?:0|[1-9][0-9]{0,18})$/;
const identityText = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[1-9][0-9]{0,19}$/;

/** A record's lines, or `undefined` when it is absent; another token or a link is unreadable. */
function record(folder: string, name: string, token: string): string[] | undefined {
  const file = join(folder, name);
  try {
    if (!lstatSync(file).isFile()) throw new Error('record-unreadable');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const fields = readFileSync(file, 'utf8').split('\n');
  if (fields[0] !== token) throw new Error('record-unreadable');
  return fields;
}
/** A `<token>`, `<pid>`, `<boot>:<unique id>` record of this boot. */
function identityRecord(fields: string[], tools: Tools): { pid: string; identity: string } {
  const [, pid, identity] = fields;
  if (
    fields.length !== 3 ||
    !pidText.test(pid!) ||
    !identityText.test(identity!) ||
    !identity!.startsWith(tools.boot + ':')
  )
    throw new Error('record-unreadable');
  return { pid: pid!, identity: identity! };
}

/** `living`, `ended` or `unknown` for a recorded process of this boot. */
function identityState(
  tools: Tools,
  pid: string,
  identity: string,
): 'living' | 'ended' | 'unknown' {
  const unique = identity.slice(tools.boot.length + 1);
  const facts = info(tools.helper, Number(pid));
  if (facts.error === 3) return 'ended';
  if (facts.error !== undefined || facts.uniqueid === undefined) return 'unknown';
  // A zombie has exited; another unique ID means the PID now names another process.
  if (facts.status === 5 || String(facts.uniqueid) !== unique) return 'ended';
  return 'living';
}

/**
 * The terminal receipt: token, root PID and identity as recorded, exit status, output state and
 * the coalition's tasks started and exited. In coalition mode the keeper must have been alone (one
 * member, at least the keeper and the root started); the baseline writes no counters (zero, zero).
 */
function receiptState(receipt: string[], root: { pid: string; identity: string }, mode: Mode) {
  const [, pid, identity, exit, output, started, exited] = receipt;
  if (
    receipt.length !== 7 ||
    pid !== root.pid ||
    identity !== root.identity ||
    !/^(?:0|[1-9][0-9]{0,2})$/.test(exit!) ||
    Number(exit) > 255 ||
    (output !== 'complete' && output !== 'incomplete') ||
    !counterText.test(started!) ||
    !counterText.test(exited!)
  )
    return undefined;
  const [first, last] = [BigInt(started!), BigInt(exited!)];
  const alone = mode === 'coalition' ? first >= 2n && first - last === 1n : first + last === 0n;
  return alone ? { exitCode: Number(exit), output: output! } : undefined;
}

export function recover(slot: string): Ticket | undefined {
  let names: string[];
  try {
    names = readdirSync(slot).filter((name) => /^generation-[1-9][0-9]*$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (names.length === 0) return undefined;
  const generation = Math.max(...names.map((name) => Number(name.slice(11))));
  const request = JSON.parse(readFileSync(join(folderOf({ slot, generation }), 'request'), 'utf8'));
  return { slot, generation, token: request.token, mode: request.mode };
}

export function inspect(tools: Tools, ticket: Ticket): State {
  const folder = folderOf(ticket);
  try {
    if (record(folder, 'refused', ticket.token))
      return { state: 'launch-failed', reason: 'refused' };
    const keeper = record(folder, 'keeper', ticket.token);
    if (!keeper) return { state: 'reserved' };
    // The client won the binding: the keeper can never fork a workload for this request.
    if (keeper.length === 2 && keeper[1] === 'retired')
      return { state: 'launch-failed', reason: 'sealed' };
    const bound = identityRecord(keeper, tools);
    // Liveness first, records second: a keeper that wrote its receipt and exited in between is
    // then read with its receipt, never as lost.
    const living = identityState(tools, bound.pid, bound.identity);
    const receipt = record(folder, 'receipt', ticket.token);
    const rootRecord = record(folder, 'root', ticket.token);
    const root = rootRecord ? identityRecord(rootRecord, tools) : undefined;
    if (receipt) {
      const end = root && receiptState(receipt, root, ticket.mode);
      if (!end) return { state: 'unconfirmed', reason: 'record-unreadable' };
      return { state: 'confirmed-end', ...end };
    }
    const cleanup = record(folder, 'cleanup', ticket.token);
    if (cleanup) {
      if (cleanup.length !== 1) return { state: 'unconfirmed', reason: 'record-unreadable' };
      return { state: 'crash-cleanup' };
    }
    if (record(folder, 'read-error', ticket.token))
      return { state: 'unconfirmed', reason: 'pipe-read-failed' };
    if (living === 'unknown') return { state: 'unconfirmed', reason: 'identity-unknown' };
    if (living === 'ended') return { state: 'unconfirmed', reason: 'keeper-lost' };
    const stop = record(folder, 'cancel', ticket.token);
    if (stop && stop.length !== 1) return { state: 'unconfirmed', reason: 'record-unreadable' };
    return { state: stop ? 'stop-requested' : 'running' };
  } catch {
    return { state: 'unconfirmed', reason: 'record-unreadable' };
  }
}

/**
 * Retires an unbound request by winning the keeper's own exclusive binding file: `true` when this
 * client won (the keeper will refuse to start a workload), `false` when the keeper bound first.
 */
export function seal(ticket: Ticket): boolean {
  const folder = folderOf(ticket);
  const staged = join(folder, 'seal-' + randomUUID());
  writeFileSync(staged, ticket.token + '\nretired', { flag: 'wx' });
  try {
    linkSync(staged, join(folder, 'keeper'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  } finally {
    unlinkSync(staged);
  }
}

/** Starts a job unless the slot's latest job has no terminal state (the replacement lock). */
export async function start(
  tools: Tools,
  slot: string,
  mode: Mode,
  command: Command,
  lostReply?: LostReply,
): Promise<Ticket> {
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  const previous = recover(slot);
  if (previous) {
    const state = inspect(tools, previous);
    if (!terminal(state)) throw new Error('occupied', { cause: state });
  }
  const ticket: Ticket = {
    slot,
    generation: (previous?.generation ?? 0) + 1,
    token: randomUUID(),
    mode,
  };
  const folder = folderOf(ticket);
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'request'), JSON.stringify({ token: ticket.token, mode }), {
    flag: 'wx',
  });
  const args = [
    folder,
    ticket.token,
    mode,
    String(command.timeoutMs),
    String(tools.coalition),
    command.cwd,
    command.program,
    ...command.args,
  ];
  // A lost reply before the keeper bound: the client seals first, and launchd starts the keeper
  // afterwards, which then finds the binding taken.
  if (lostReply === 'before-bind' && !seal(ticket)) throw new Error('seal-lost');
  let launched = true;
  if (mode === 'coalition') {
    const file = join(folder, 'job.plist');
    const log = join(folder, 'keeper.log');
    writeFileSync(file, plist(labelOf(ticket), [tools.keeper, ...args], folder, log));
    const result = system('/bin/launchctl', ['bootstrap', tools.domain, file]);
    if (result.status !== 0) {
      writeFileSync(join(folder, 'launch-error'), String(result.status) + '\n' + result.stderr);
      launched = false;
    }
  } else {
    try {
      const keeper = spawn(tools.keeper, args, { detached: true, stdio: 'ignore' });
      // A failed spawn leaves the request unbound; the seal below settles it.
      keeper.once('error', () => {});
      keeper.unref();
    } catch {
      launched = false;
    }
  }
  if (lostReply === 'before-bind') return ticket;
  // An unknown launch outcome (no reply, an error reply, or no binding in time) is settled by the
  // binding file: a sealed request is a launch that cannot start; a bound one runs.
  const deadline = Date.now() + 15000;
  while (launched && inspect(tools, ticket).state === 'reserved' && Date.now() < deadline)
    await delay(20);
  if (!launched || lostReply === 'after-bind' || inspect(tools, ticket).state === 'reserved')
    seal(ticket);
  return ticket;
}

export function cancel(tools: Tools, ticket: Ticket): State {
  try {
    writeFileSync(join(folderOf(ticket), 'cancel'), ticket.token, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return inspect(tools, ticket);
}

/** Members of a coalition by the kernel's count: `0` when it is gone, `undefined` when unknown. */
function coalitionMembers(tools: Tools, coalition: number): number | undefined {
  const usage = probe(tools.helper, ['usage', String(coalition)])[0] as {
    result?: number;
    error?: number;
    tasksStarted?: number;
    tasksExited?: number;
  };
  if (usage.result === -1 && usage.error === 3) return 0;
  if (usage.result !== 0 || usage.tasksStarted === undefined || usage.tasksExited === undefined)
    return undefined;
  return usage.tasksStarted - usage.tasksExited;
}

/**
 * After keeper loss in coalition mode: kill every member of the job's coalition and record a
 * crash cleanup once the kernel counts no member. Any other state is returned unchanged.
 */
export async function reap(tools: Tools, ticket: Ticket): Promise<State> {
  const state = inspect(tools, ticket);
  if (
    ticket.mode !== 'coalition' ||
    state.state !== 'unconfirmed' ||
    state.reason !== 'keeper-lost'
  )
    return state;
  const folder = folderOf(ticket);
  const recorded = record(folder, 'coalition', ticket.token);
  const coalition = Number(recorded?.[1]);
  if (
    recorded?.length !== 2 ||
    !counterText.test(recorded[1]!) ||
    !Number.isSafeInteger(coalition) ||
    coalition <= 0 ||
    coalition === tools.coalition
  )
    return { state: 'unconfirmed', reason: 'coalition-unknown' };
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const members = probe(tools.helper, ['all']).filter(
      (row) => Array.isArray(row.coalition) && row.coalition[0] === coalition,
    );
    for (const member of members) {
      try {
        process.kill(member.pid as number, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    if (members.length === 0 && coalitionMembers(tools, coalition) === 0) {
      writeFileSync(join(folder, 'cleanup'), ticket.token, { flag: 'wx' });
      return inspect(tools, ticket);
    }
    await delay(50);
  }
  return { state: 'unconfirmed', reason: 'cleanup-unconfirmed' };
}

/** The keeper of a job is sealed out, never bound, or proven ended. */
export function keeperGone(tools: Tools, ticket: Ticket): boolean {
  try {
    const keeper = record(folderOf(ticket), 'keeper', ticket.token);
    if (!keeper || (keeper.length === 2 && keeper[1] === 'retired')) return true;
    const bound = identityRecord(keeper, tools);
    return identityState(tools, bound.pid, bound.identity) === 'ended';
  } catch {
    return false;
  }
}

/** Removes a coalition job from launchd once its keeper no longer runs; a running keeper stays. */
export function retire(tools: Tools, ticket: Ticket): void {
  if (ticket.mode === 'coalition' && keeperGone(tools, ticket))
    system('/bin/launchctl', ['bootout', tools.domain + '/' + labelOf(ticket)]);
}
