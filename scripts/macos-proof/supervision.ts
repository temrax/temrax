// The proof's own client of the keeper: start, inspect, cancel, reap and recover for one job
// directory, with the replacement lock of the shared contract. It mirrors the record reading of the
// Linux adapter for this proof only; it is not the supervisor package.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { info, plist, probe, system } from './facts.ts';

export type Mode = 'coalition' | 'group';
export interface Tools {
  readonly helper: string;
  readonly keeper: string;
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

export const folderOf = (ticket: Pick<Ticket, 'slot' | 'generation'>) =>
  join(ticket.slot, 'generation-' + ticket.generation);
export const labelOf = (ticket: Ticket) => 'temrax.macos-proof.' + ticket.token;
export const terminal = (state: State) =>
  state.state === 'confirmed-end' ||
  state.state === 'crash-cleanup' ||
  state.state === 'launch-failed';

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

/** `living`, `ended` or `unknown` for a recorded `<pid>` and `<boot session>:<unique id>`. */
function identityState(
  tools: Tools,
  pid: string,
  identity: string,
): 'living' | 'ended' | 'unknown' {
  const [boot, unique] = identity.split(':');
  if (boot !== tools.boot) return 'unknown';
  const facts = info(tools.helper, Number(pid));
  if (facts.error === 3) return 'ended';
  if (facts.error !== undefined || facts.uniqueid === undefined) return 'unknown';
  // A zombie has exited; another unique ID means the PID now names another process.
  if (facts.status === 5 || String(facts.uniqueid) !== unique) return 'ended';
  return 'living';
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
    if (!keeper) {
      try {
        lstatSync(join(folder, 'launch-error'));
        return { state: 'launch-failed', reason: 'launch-error' };
      } catch {
        return { state: 'reserved' };
      }
    }
    // Liveness first, records second: a keeper that wrote its receipt and exited in between is
    // then read with its receipt, never as lost.
    const living = identityState(tools, keeper[1]!, keeper[2]!);
    const receipt = record(folder, 'receipt', ticket.token);
    const root = record(folder, 'root', ticket.token);
    if (receipt) {
      if (receipt.length !== 7 || !root || receipt[1] !== root[1] || receipt[2] !== root[2])
        return { state: 'unconfirmed', reason: 'record-unreadable' };
      return { state: 'confirmed-end', exitCode: Number(receipt[3]), output: receipt[4]! };
    }
    if (record(folder, 'cleanup', ticket.token)) return { state: 'crash-cleanup' };
    if (record(folder, 'read-error', ticket.token))
      return { state: 'unconfirmed', reason: 'pipe-read-failed' };
    if (living === 'unknown') return { state: 'unconfirmed', reason: 'identity-unknown' };
    if (living === 'ended') return { state: 'unconfirmed', reason: 'keeper-lost' };
    return { state: record(folder, 'cancel', ticket.token) ? 'stop-requested' : 'running' };
  } catch {
    return { state: 'unconfirmed', reason: 'record-unreadable' };
  }
}

/** Starts a job unless the slot's latest job has no terminal state (the replacement lock). */
export async function start(
  tools: Tools,
  slot: string,
  mode: Mode,
  command: Command,
): Promise<Ticket> {
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  const previous = recover(slot);
  if (previous && !terminal(inspect(tools, previous))) throw new Error('occupied');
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
  if (mode === 'coalition') {
    const file = join(folder, 'job.plist');
    writeFileSync(
      file,
      plist(labelOf(ticket), [tools.keeper, ...args], folder, join(folder, 'keeper.log')),
    );
    const result = system('/bin/launchctl', ['bootstrap', tools.domain, file]);
    if (result.status !== 0) {
      writeFileSync(join(folder, 'launch-error'), result.stderr);
      return ticket;
    }
  } else {
    spawn(tools.keeper, args, { detached: true, stdio: 'ignore' }).unref();
  }
  const deadline = Date.now() + 15000;
  while (inspect(tools, ticket).state === 'reserved' && Date.now() < deadline) await delay(20);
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
  const coalition = Number(record(folder, 'coalition', ticket.token)?.[1]);
  if (!Number.isSafeInteger(coalition) || coalition <= 0 || coalition === tools.coalition)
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

/** Removes a finished coalition job from launchd; a running keeper is left alone. */
export function retire(tools: Tools, ticket: Ticket): void {
  if (ticket.mode === 'coalition' && terminal(inspect(tools, ticket)))
    system('/bin/launchctl', ['bootout', tools.domain + '/' + labelOf(ticket)]);
}
