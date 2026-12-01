import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepare } from './compiler.ts';

export interface Ticket {
  readonly slot: string;
  readonly generation: number;
  readonly token: string;
}
export interface Command {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
}
interface Identity {
  readonly pid: number;
  readonly created: string;
}
export type State =
  | { readonly state: 'unconfirmed'; readonly reason: string }
  | { readonly state: 'reserved' | 'running' | 'stop-requested'; readonly root?: Identity }
  | { readonly state: 'launch-failed' }
  | {
      readonly state: 'confirmed-end';
      readonly root: Identity;
      readonly exitCode: number;
      readonly output: 'complete' | 'incomplete';
      readonly lostBytes: number;
    };

const nonce = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const unknown = (reason: string): State => ({ state: 'unconfirmed', reason });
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
function inspectWith(exe: string, t: Ticket): State {
  if (!Number.isSafeInteger(t.generation) || t.generation < 1 || !nonce.test(t.token))
    return unknown('invalid-ticket');
  const folder = directory(t);
  if (!lstatSync(folder).isDirectory()) return unknown('record-unreadable');
  const owner = fields(folder, 'keeper');
  const keeper = identity(owner);
  if (!keeper || owner![0] !== t.token) return unknown('identity-mismatch');
  // Check identity first. Evidence read after confirmed death can no longer race a writer.
  const live = spawnSync(exe, ['identity', String(keeper.pid), keeper.created], {
    windowsHide: true,
    timeout: 5000,
  });
  const intent = fields(folder, 'intent'),
    rootRecord = fields(folder, 'root'),
    receipt = fields(folder, 'receipt');
  const root = identity(rootRecord);
  if (intent && (intent.length !== 2 || intent[0] !== t.token || intent[1] !== 'launch'))
    return unknown('record-unreadable');
  if (rootRecord && (!root || rootRecord[0] !== t.token)) return unknown('record-unreadable');
  if (receipt) {
    if (!intent || receipt[0] !== t.token) return unknown('record-unreadable');
    // A fast root may publish its identity and exit between the two reads.
    const terminalRoot = fields(folder, 'root');
    if (terminalRoot && (!identity(terminalRoot) || terminalRoot[0] !== t.token))
      return unknown('record-unreadable');
    return confirmed(receipt, identity(terminalRoot));
  }
  if (!intent && root) return unknown('record-unreadable');
  if (live.status === 3) return intent ? unknown('witness-lost') : { state: 'launch-failed' };
  if (live.status !== 0) return unknown('identity-unavailable');
  const empty = fields(folder, 'empty');
  if (empty)
    return unknown(
      empty.length === 2 && empty[0] === t.token && empty[1] === 'zero-members'
        ? 'writer-outstanding'
        : 'record-unreadable',
    );
  let request = false;
  try {
    request = lstatSync(join(folder, 'cancel-' + t.token)).isDirectory();
  } catch (error) {
    if (!absent(error)) throw error;
  }

  return { state: request ? 'stop-requested' : root ? 'running' : 'reserved', root };
}
export function reap(ticket: Ticket): State {
  try {
    return inspectWith(prepare(ticket.slot), ticket);
  } catch {
    return unknown('record-unreadable');
  }
}
export const inspect = reap;

function latest(slot: string): Ticket | undefined {
  let current: Ticket | undefined;
  const generations = readdirSync(slot).filter((name) => name.startsWith('generation-'));
  for (let generation = 1; generation <= generations.length; generation++) {
    const folder = directory({ slot, generation });
    try {
      if (!lstatSync(folder).isDirectory()) throw new Error('invalid-generation');
    } catch {
      throw new Error('invalid-generation');
    }
    const token = fields(folder, 'keeper')?.[0];
    if (!token || !nonce.test(token)) throw new Error('record-unreadable');
    current = { slot, generation, token };
  }
  return current;
}
export function recover(slot: string): Ticket | undefined {
  prepare(slot);
  return latest(resolve(slot));
}
export function cancel(ticket: Ticket): State {
  const state = inspect(ticket);
  if (state.state === 'running' || state.state === 'reserved') {
    try {
      mkdirSync(join(directory(ticket), 'cancel-' + ticket.token));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return inspect(ticket);
  }
  return state;
}
export async function start(slot: string, command: Command): Promise<Ticket> {
  if (
    !isAbsolute(command.executable) ||
    !isAbsolute(command.cwd) ||
    !statSync(command.executable).isFile() ||
    !statSync(command.cwd).isDirectory() ||
    !command.args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
  )
    throw new Error('invalid-command');
  const exe = prepare(slot);
  slot = resolve(slot);
  const previous = latest(slot);
  if (previous && !['confirmed-end', 'launch-failed'].includes(inspectWith(exe, previous).state))
    throw new Error('occupied');
  const ticket = { slot, generation: (previous?.generation ?? 0) + 1, token: randomUUID() };
  const attempt = join(slot, 'attempt-' + ticket.token);
  mkdirSync(attempt);
  const folder = directory(ticket);
  const child = spawn(
    exe,
    ['keeper', folder, attempt, ticket.token, command.executable, command.cwd, ...command.args],
    { detached: true, windowsHide: true, stdio: 'ignore' },
  );
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 15000;
  do {
    if (spawnError) throw spawnError;
    const error = fields(attempt, 'error');
    if (error) throw new Error(error[0]);
    if (fields(folder, 'root')?.[0] === ticket.token) return ticket;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error('launch-unconfirmed', { cause: ticket });
}
