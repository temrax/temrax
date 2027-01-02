import { commandDigest, validateIO } from '../io.ts';
import type { CommandIO } from '../io.ts';
import { randomUUID } from 'node:crypto';
import { generations, type StartRequest } from '../generations.ts';
import {
  linkSync,
  unlinkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { release } from 'node:os';
import { decodeNativePath, isPathText } from '@temrax/core';
import { withFirstCause } from '../helper.ts';
import { darwinBuilder, darwinIdentity, validBirth } from '../darwin/provision.ts';
import { coalitionOf, emptyCoalition } from '../darwin/evidence.ts';
import { retireService } from '../darwin/launch.ts';
import {
  readArtifactRecord,
  releaseArtifact,
  useArtifact,
  writeArtifactRecord,
} from '../artifact.ts';
import type { ArtifactRecord, HelperArtifact } from '../artifact.ts';
import { posixBuilder } from './compiler.ts';
import type { OccupiedDetail, Ticket, State } from '../windows/index.ts';

export type { OccupiedDetail, Ticket, State };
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
export interface Identity {
  readonly pid: number;
  readonly created: string;
}
export interface Command extends CommandIO {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}
export interface Request {
  readonly id: string;
  readonly token: string;
  readonly command: string;
  readonly parent: Identity;
}
export const unknown = (reason: string): State => ({ state: 'unconfirmed', reason });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const birth = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9]+$/;
export const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
export const directory = (ticket: Pick<Ticket, 'slot' | 'generation'>) =>
  join(ticket.slot, 'generation-' + ticket.generation);

const desktop = process.platform === 'darwin';
export function requirePlatform(): void {
  if (desktop) return;
  if (process.platform !== 'linux') throw new Error('unsupported-platform');
  if (/microsoft/i.test(release()) && !/wsl2/i.test(release()))
    throw new Error('unsupported-wsl-version');
  readFileSync('/proc/self/task/' + process.pid + '/children');
  // Windows interop descendants are outside Linux ancestry. Refuse that environment.
  if (process.env.WSL_INTEROP) throw new Error('unsupported-wsl-interop');
  const registry = '/proc/sys/fs/binfmt_misc';
  if (!statSync(registry).isDirectory()) throw new Error('platform-unavailable');
  const registrations = readdirSync(registry);
  if (
    registrations.includes('status') &&
    readFileSync(join(registry, 'status'), 'utf8').trim() === 'disabled'
  )
    return;
  for (const name of registrations) {
    if (name === 'status' || name === 'register') continue;
    const entry = readFileSync(join(registry, name), 'utf8');
    if (
      entry.startsWith('enabled\n') &&
      (/^interpreter .*\/init$/m.test(entry) || /^magic 4d5a/im.test(entry))
    )
      throw new Error('unsupported-wsl-interop');
  }
}
export function canonicalPath(path: string): string {
  if (!isPathText(path) || path.includes('\0') || !isAbsolute(path))
    throw new Error('invalid-path');
  return decodeNativePath(realpathSync.native(path, { encoding: 'buffer' }));
}
function text(folder: string, name: string): string | undefined {
  const file = join(folder, name);
  try {
    if (!lstatSync(file).isFile()) throw new Error('record-unreadable');
    return decodeNativePath(readFileSync(file));
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
}
export function processIdentity(pid: number): Identity | undefined {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!uuid.test(boot) || !Number.isSafeInteger(pid) || pid <= 0)
    throw new Error('identity-unavailable');
  let record: string;
  try {
    record = readFileSync('/proc/' + pid + '/stat', 'utf8');
  } catch (error) {
    if (absent(error)) return;
    throw error;
  }
  const closing = record.lastIndexOf(')');
  const fields = record.slice(closing + 2).split(' ');
  if (closing < 1 || !/^[0-9]+$/.test(fields[19] ?? '')) throw new Error('identity-unavailable');
  if (fields[0] === 'Z' || fields[0] === 'X') return;
  return { pid, created: boot + ':' + fields[19] };
}
function validIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Identity;
  return (
    Number.isSafeInteger(candidate.pid) &&
    candidate.pid > 0 &&
    typeof candidate.created === 'string' &&
    (desktop
      ? validBirth(candidate.created) && candidate.pid <= 0x7fffffff
      : birth.test(candidate.created))
  );
}
function isLiving(identity: Identity, artifact: ArtifactRecord | undefined): boolean {
  const current = artifact ? darwinIdentity(artifact, identity.pid) : processIdentity(identity.pid);
  return current?.created === identity.created;
}
function recordedIdentity(record: string | undefined, token: string): Identity | undefined {
  if (record === undefined) return;
  const fields = record.split('\n');
  const result = { pid: Number(fields[1]), created: fields[2]! };
  if (
    fields.length !== 3 ||
    fields[0] !== token ||
    (desktop && String(result.pid) !== fields[1]) ||
    !validIdentity(result)
  )
    throw new Error('identity-mismatch');
  return result;
}
export function requestAt(folder: string): Request {
  const raw = text(folder, 'request');
  if (!raw) throw new Error('record-unreadable');
  const request = JSON.parse(raw) as Request;
  if (
    !request ||
    !uuid.test(request.id) ||
    !uuid.test(request.token) ||
    typeof request.command !== 'string' ||
    !validIdentity(request.parent)
  )
    throw new Error('record-unreadable');
  return request;
}
export function history(slot: string, read: 'latest' | 'all' = 'all'): Ticket[] {
  return generations(slot, read).map((generation) => {
    const folder = directory({ slot, generation });
    if (!lstatSync(folder).isDirectory()) throw new Error('record-unreadable');
    return { slot, generation, token: requestAt(folder).token };
  });
}
export function seal(folder: string, token: string): void {
  publishOnce(folder, 'keeper', token + '\nretired');
}
function publishOnce(folder: string, name: string, contents: string) {
  const staged = join(folder, 'seal-' + randomUUID());
  writeFileSync(staged, contents, { flag: 'wx', flush: true, mode: 0o600 });
  try {
    linkSync(staged, join(folder, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    unlinkSync(staged);
  }
}
function receiptState(folder: string, token: string, receipt: string): State {
  const root = recordedIdentity(text(folder, 'root'), token);
  const fields = receipt.split('\n');
  const [bound, pid, created, exit, output, lost] = fields;
  if (
    fields.length !== 6 ||
    bound !== token ||
    !root ||
    String(root.pid) !== pid ||
    root.created !== created ||
    !/^[0-9]+$/.test(exit!) ||
    Number(exit) > 255 ||
    (output !== 'complete' && output !== 'incomplete') ||
    !/^[0-9]+$/.test(lost!) ||
    !Number.isSafeInteger(Number(lost)) ||
    (output === 'complete' && lost !== '0')
  )
    return unknown('record-unreadable');
  return { state: 'confirmed-end', root, exitCode: Number(exit), output, lostBytes: Number(lost) };
}
function inspectRecord(ticket: Ticket): State {
  requirePlatform();
  if (!Number.isSafeInteger(ticket.generation) || ticket.generation < 1 || !uuid.test(ticket.token))
    return unknown('invalid-ticket');
  const folder = directory(ticket);
  if (!lstatSync(folder).isDirectory()) return unknown('record-unreadable');
  const request = requestAt(folder);
  if (request.token !== ticket.token) return unknown('identity-mismatch');
  const artifact = desktop ? readArtifactRecord(folder) : undefined;
  if (desktop && !artifact) return unknown('record-unreadable');
  let owner = text(folder, 'keeper');
  if (owner === undefined) {
    if (!isLiving(request.parent, artifact)) {
      seal(folder, ticket.token);
      owner = text(folder, 'keeper');
    }
    if (owner === undefined) return unknown('starting');
  }
  if (owner === ticket.token + '\nretired') {
    if (
      desktop &&
      ['root', 'receipt', 'read-error'].some((name) => text(folder, name) !== undefined)
    )
      return unknown('record-unreadable');
    return { state: 'launch-failed' };
  }
  const keeper = recordedIdentity(owner, ticket.token)!;
  const living = isLiving(keeper, artifact);
  if (text(folder, 'read-error') !== undefined) return unknown('pipe-read-failed');
  const receipt = text(folder, 'receipt');
  if (!artifact) {
    if (receipt !== undefined) return receiptState(folder, ticket.token, receipt);
    if (!living) return unknown('keeper-lost');
  }
  const root = recordedIdentity(text(folder, 'root'), ticket.token);
  const stop = text(folder, 'cancel');
  if (stop !== undefined && stop !== ticket.token) return unknown('record-unreadable');
  if (artifact) {
    const record = text(folder, 'coalition');
    if (record === undefined) return unknown('identity-mismatch');
    const binding = coalitionOf(record, ticket.token, keeper, root);
    // After keeper loss even a truncated decimal can name an absent coalition.
    // Remember the exact binding seen while the keeper was alive.
    let seen = text(folder, 'observed-coalition');
    if (living && seen === undefined) {
      publishOnce(folder, 'observed-coalition', record);
      seen = text(folder, 'observed-coalition');
    }
    if (seen !== undefined && seen !== record) return unknown('identity-mismatch');
    const result = receipt === undefined ? undefined : receiptState(folder, ticket.token, receipt);
    if (result && result.state !== 'confirmed-end') return result;
    // The keeper alone can publish a receipt after draining both streams.
    // Let it exit before unloading its service. Never turn a loss into a test result.
    if (!living) {
      if (!result && !seen) return unknown('keeper-lost');
      if (emptyCoalition(artifact, binding)) return result ?? { state: 'crash-cleanup' };
      // A complete receipt survives reboot. An absent coalition number on
      // another boot is never a cleanup proof for a job without a receipt.
      if (result) {
        const current = darwinIdentity(artifact, process.pid);
        if (current && !current.created.startsWith(binding.boot + ':')) return result;
      }
      return unknown('keeper-lost');
    }
  }
  return {
    state: stop ? 'stop-requested' : root ? 'running' : 'reserved',
    ...(root ? { root } : {}),
  };
}
function terminal(state: State) {
  return (
    state.state === 'confirmed-end' ||
    state.state === 'launch-failed' ||
    state.state === 'crash-cleanup'
  );
}
export function reap(ticket: Ticket): State {
  let state: State;
  try {
    state = inspectRecord(ticket);
    if (desktop && terminal(state)) retireService(directory(ticket), ticket.token);
  } catch {
    state = unknown('record-unreadable');
  }
  // The job's first helper failure, recorded once in its generation folder, is the cause.
  return typeof ticket.slot === 'string' &&
    Number.isSafeInteger(ticket.generation) &&
    ticket.generation >= 1 &&
    uuid.test(ticket.token)
    ? withFirstCause(directory(ticket), state)
    : state;
}
export const inspect = reap;
export function cancel(ticket: Ticket): State {
  const state = inspect(ticket);
  if (
    state.state === 'running' ||
    state.state === 'reserved' ||
    (state.state === 'unconfirmed' && state.reason === 'starting')
  ) {
    const folder = directory(ticket);
    try {
      publishOnce(folder, 'cancel', ticket.token);
    } catch (error) {
      // The keeper needs only the name. Even a full disk may allow an empty
      // file. Never overwrite a complete record left by another caller.
      try {
        writeFileSync(join(folder, 'cancel'), '', { flag: 'wx', mode: 0o600 });
      } catch {
        // Preserve the original publication error.
      }
      throw error;
    }
    return inspect(ticket);
  }
  return state;
}
/** A diagnostic snapshot also checks requests whose generations have already ended. */
export function recover(slot: string, read: 'latest' | 'all' = 'latest'): Ticket | undefined {
  requirePlatform();
  return history(canonicalPath(resolve(slot)), read).at(-1);
}
export function validateCommand(command: Command): number {
  validateIO(command);
  canonicalPath(command.executable);
  canonicalPath(command.cwd);
  if (
    !statSync(command.executable).isFile() ||
    !statSync(command.cwd).isDirectory() ||
    !Array.isArray(command.args) ||
    !command.args.every((argument) => isPathText(argument) && !argument.includes('\0'))
  )
    throw new Error('invalid-command');
  const timeout = command.timeoutMs ?? 3600000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)
    throw new Error('invalid-deadline');
  return timeout;
}
/**
 * The ticket of an earlier start of `requestId` in `slot`, or `undefined` when there is none; the
 * same request with another command or deadline refuses `request-conflict`.
 */
export function replayed(
  slot: string,
  command: Command,
  requestId: string,
  timeout: number,
): Ticket | undefined {
  if (!uuid.test(requestId)) throw new Error('invalid-request-id');
  const fingerprint = commandDigest(command, [
    command.executable,
    command.cwd,
    command.args,
    timeout,
  ]);
  for (const ticket of history(slot)) {
    const request = requestAt(directory(ticket));
    if (request.id === requestId) {
      if (request.command !== fingerprint) throw new Error('request-conflict');
      return ticket;
    }
  }
  return undefined;
}
export function reserve(
  slot: string,
  command: Command,
  start: StartRequest,
  timeout: number,
  artifact: HelperArtifact,
): { ticket: Ticket; launch: boolean } {
  if (!uuid.test(start.id)) throw new Error('invalid-request-id');
  const fingerprint = commandDigest(command, [
    command.executable,
    command.cwd,
    command.args,
    timeout,
  ]);
  const prior = history(slot, start.read);
  for (const ticket of start.read === 'all' ? prior : []) {
    const request = requestAt(directory(ticket));
    if (request.id === start.id) {
      if (request.command !== fingerprint) throw new Error('request-conflict');
      return { ticket, launch: false };
    }
  }
  const previous = prior.at(-1);
  if (previous) {
    const state = inspect(previous);
    if (!terminal(state)) {
      const occupied: OccupiedDetail = {
        slot,
        generation: previous.generation,
        since: generationSince(directory(previous)),
        state: state.state,
        reason: state.state === 'unconfirmed' ? state.reason : null,
      };
      throw Object.assign(new Error('occupied'), {
        helper: 'helper' in state ? (state.helper ?? null) : null,
        occupied,
      });
    }
  }
  const ticket = { slot, generation: (previous?.generation ?? 0) + 1, token: randomUUID() };
  const parent = desktop ? darwinIdentity(artifact, process.pid) : processIdentity(process.pid);
  if (!parent) throw new Error('identity-unavailable');
  const staged = join(slot, 'attempt-' + ticket.token);
  mkdirSync(staged, { mode: 0o700 });
  writeFileSync(
    join(staged, 'request'),
    JSON.stringify({ id: start.id, token: ticket.token, command: fingerprint, parent }),
    { flag: 'wx', flush: true, mode: 0o600 },
  );
  // The generation records the keeper version it starts with.
  writeArtifactRecord(staged, artifact);
  useArtifact(artifact, directory(ticket), ticket.token, desktop ? darwinBuilder : posixBuilder);
  try {
    renameSync(staged, directory(ticket));
  } catch (error) {
    releaseArtifact(artifact, ticket.token);
    if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return reserve(slot, command, start, timeout, artifact);
  }
  return { ticket, launch: true };
}
