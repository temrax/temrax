import { commandDigest, connectIO, validateIO } from '../io.ts';
import type { CommandIO } from '../io.ts';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepare } from './compiler.ts';

export interface Ticket {
  readonly slot: string;
  readonly generation: number;
  readonly token: string;
}
export interface Command extends CommandIO {
  readonly timeoutMs?: number;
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
  | { readonly state: 'launch-failed' | 'crash-cleanup' }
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
function native(exe: string, args: string[]) {
  return spawnSync(exe, args, { windowsHide: true, timeout: 5000, encoding: 'utf8' });
}
function living(exe: string, target: Identity) {
  return native(exe, ['identity', String(target.pid), target.created]).status;
}
function inspectWith(exe: string, t: Ticket): State {
  if (!Number.isSafeInteger(t.generation) || t.generation < 1 || !nonce.test(t.token))
    return unknown('invalid-ticket');
  const folder = directory(t);
  if (!lstatSync(folder).isDirectory()) return unknown('record-unreadable');
  const owner = fields(folder, 'keeper');
  const request = requestAt(folder);
  if (request && request.token !== t.token) return unknown('identity-mismatch');
  if (request && !owner) {
    if (living(exe, request.parent) === 3) {
      // The helper binds itself via the same exclusive file before it can create any process.
      if (native(exe, ['seal', folder, t.token]).status === 0) return { state: 'launch-failed' };
    }
    return isStopRequested(folder, t.token) ? { state: 'stop-requested' } : unknown('starting');
  }
  if (request && owner?.length === 2 && owner[0] === t.token && owner[1] === 'retired')
    return { state: 'launch-failed' };
  const keeper = identity(owner);
  if (!keeper || owner![0] !== t.token) return unknown('identity-mismatch');
  // Check identity first. Evidence read after confirmed death can no longer race a writer.
  const live = living(exe, keeper);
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
    if (!intent || receipt[0] !== t.token) return unknown('record-unreadable');
    // A fast root may publish its identity and exit between the two reads.
    const terminalRoot = fields(folder, 'root');
    if (terminalRoot && (!identity(terminalRoot) || terminalRoot[0] !== t.token))
      return unknown('record-unreadable');
    return confirmed(receipt, identity(terminalRoot));
  }
  if (!intent && root) return unknown('record-unreadable');
  if (live === 3) {
    if (!intent) return { state: 'launch-failed' };
    if (!request) return unknown('witness-lost');
    if (native(exe, ['cleanup', request.token]).status !== 0 || (root && living(exe, root) !== 3))
      return unknown('cleanup-pending');
    return { state: 'crash-cleanup' };
  }
  if (live !== 0) return unknown('identity-unavailable');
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
}
function isStopRequested(folder: string, token: string) {
  try {
    return lstatSync(join(folder, 'cancel-' + token)).isDirectory();
  } catch (error) {
    if (!absent(error)) throw error;
    return false;
  }
}
export function reap(ticket: Ticket): State {
  try {
    return inspectWith(prepare(ticket.slot), ticket);
  } catch {
    return unknown('record-unreadable');
  }
}
export const inspect = reap;

function history(slot: string): Ticket[] {
  const tickets: Ticket[] = [];
  const generations = readdirSync(slot).filter((name) => name.startsWith('generation-'));
  for (let generation = 1; generation <= generations.length; generation++) {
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
  prepare(slot);
  return history(resolve(slot)).at(-1);
}
export function cancel(ticket: Ticket): State {
  const state = inspect(ticket);
  if (
    state.state === 'running' ||
    state.state === 'reserved' ||
    (state.state === 'unconfirmed' && ['starting', 'pipe-read-failed'].includes(state.reason))
  ) {
    try {
      mkdirSync(join(directory(ticket), 'cancel-' + ticket.token));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return inspect(ticket);
  }
  return state;
}
export async function start(
  slot: string,
  command: Command,
  requestId: string = randomUUID(),
): Promise<Ticket> {
  if (!nonce.test(requestId)) throw new Error('invalid-request-id');
  validateIO(command);
  const timeout = command.timeoutMs ?? 3600000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error('invalid-deadline');
  const exe = prepare(slot);
  slot = resolve(slot);
  const fingerprint = commandDigest(command, [
    command.executable,
    command.cwd,
    command.args,
    timeout,
  ]);
  const prior = history(slot);
  for (const ticket of prior) {
    const request = requestAt(directory(ticket));
    if (request?.id === requestId) {
      if (request.command !== fingerprint) throw new Error('request-conflict');
      return ticket;
    }
  }
  if (
    !isAbsolute(command.executable) ||
    !isAbsolute(command.cwd) ||
    !statSync(command.executable).isFile() ||
    !statSync(command.cwd).isDirectory() ||
    !command.args.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
  )
    throw new Error('invalid-command');
  const previous = prior.at(-1);
  if (
    previous &&
    !['confirmed-end', 'crash-cleanup', 'launch-failed'].includes(inspectWith(exe, previous).state)
  )
    throw new Error('occupied');
  const ticket = { slot, generation: (previous?.generation ?? 0) + 1, token: randomUUID() };
  const attempt = join(slot, 'attempt-' + ticket.token);
  mkdirSync(attempt);
  const folder = directory(ticket);
  const staged = join(attempt, 'reservation');
  mkdirSync(staged);
  const birth = native(exe, ['birth', String(process.pid)]);
  if (birth.status !== 0 || !/^[1-9]\d{16,17}$/.test(birth.stdout))
    throw new Error('identity-unavailable');
  writeFileSync(
    join(staged, 'request'),
    [requestId, ticket.token, fingerprint, process.pid, birth.stdout].join('\n'),
    { flag: 'wx', flush: true },
  );
  try {
    renameSync(staged, folder);
  } catch (error) {
    if (
      !['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      ) ||
      !lstatSync(folder).isDirectory()
    )
      throw error;
    return start(slot, command, requestId);
  }
  try {
    return await launchReserved(exe, ticket, attempt, command, timeout);
  } catch {
    throw new Error('launch-unconfirmed', { cause: ticket });
  }
}

async function launchReserved(
  exe: string,
  ticket: Ticket,
  attempt: string,
  command: Command,
  timeout: number,
): Promise<Ticket> {
  const folder = directory(ticket);
  // A child that never bound the exclusive keeper file cannot have created a root.
  const retireUnbound = () => {
    if (!fields(folder, 'keeper')) native(exe, ['seal', folder, ticket.token]);
  };
  let child;
  try {
    child = spawn(
      exe,
      [
        command.capture ? 'stream' : 'file',
        folder,
        attempt,
        ticket.token,
        command.executable,
        command.cwd,
        String(timeout),
        ...command.args,
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: command.capture ? 'pipe' : 'ignore',
        ...(command.env ? { env: command.env } : {}),
      },
    );
  } catch (error) {
    retireUnbound();
    throw error;
  }
  connectIO(child, command);
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 15000;
  do {
    if (spawnError) {
      retireUnbound();
      throw spawnError;
    }
    const error = fields(attempt, 'error');
    if (error) {
      retireUnbound();
      throw new Error(error[0]);
    }
    if (fields(folder, 'root')?.[0] === ticket.token) return ticket;
    if (child.exitCode !== null || child.signalCode !== null) {
      retireUnbound();
      throw new Error('launch-unconfirmed', { cause: ticket });
    }
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error('launch-unconfirmed', { cause: ticket });
}
