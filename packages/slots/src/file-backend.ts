// The file destination of slot state (record 0008 decision 2): one record per state location,
// guarded by a lock the operating system's exclusive file creation decides and whose owner the
// supervisor identifies. The lock files and the record are the external boundary: read exactly.
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SlotBackend } from '@temrax/core/execution';
import type { IdentityProbe, ProcessIdentity } from '@temrax/supervisor/host';
import { identityRefusal, SlotRefusal } from './refusal.ts';

export interface FileBackendOptions {
  /** Longest wait for the state lock while its owner lives or cannot be proven ended. */
  readonly lockWaitMs?: number;
}

const stateName = 'state.json';
const lockPrefix = 'lock-';
const token = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const pidText = /^[1-9][0-9]{0,9}$/;
const createdText =
  /^(?:[1-9][0-9]{16,17}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9]{1,20})$/;
const maximumStateBytes = 4 * 1024 * 1024;
const maximumLockBytes = 256;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const transient = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = new Int32Array(new SharedArrayBuffer(4));
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** The owner a lock file names, or `undefined` when the file does not name one exactly. */
export function lockOwner(location: string, name: string): ProcessIdentity | undefined {
  const own = name.slice(lockPrefix.length);
  if (!name.startsWith(lockPrefix) || !token.test(own)) return undefined;
  try {
    const path = join(location, name);
    if (!lstatSync(path).isFile()) return undefined;
    const bytes = readFileSync(path);
    if (bytes.length > maximumLockBytes) return undefined;
    const fields = utf8.decode(bytes).split('\n');
    const [bound, pid, created] = fields;
    if (fields.length !== 3 || bound !== own || !pidText.test(pid!) || !createdText.test(created!))
      return undefined;
    if (Number(pid) > 0xffffffff) return undefined;
    return { pid: Number(pid), created: created! };
  } catch {
    return undefined;
  }
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error;
  }
}

/** The record's text exactly, `null` only when none was ever written. */
function readState(location: string): string | null {
  const path = join(location, stateName);
  try {
    if (!lstatSync(path).isFile()) throw new SlotRefusal('state_unreadable');
  } catch (error) {
    if (code(error) === 'ENOENT') return null;
    if (error instanceof SlotRefusal) throw error;
    throw new SlotRefusal('state_unreadable');
  }
  try {
    const bytes = readFileSync(path);
    if (bytes.length > maximumStateBytes) throw new Error('oversized');
    return utf8.decode(bytes);
  } catch {
    throw new SlotRefusal('state_unreadable');
  }
}

function writeState(location: string, text: string): void {
  const temporary = join(location, `state-${randomUUID()}.tmp`);
  writeFileSync(temporary, text, { flag: 'wx', flush: true, mode: 0o600 });
  // A virus scanner or indexer may hold the record for a moment on Windows; the rename is
  // retried a few times and otherwise fails, leaving the previous record in place.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, join(location, stateName));
      return;
    } catch (error) {
      if (!transient.has(code(error) ?? '') || attempt === 9) {
        removeIfPresent(temporary);
        throw error;
      }
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

/**
 * A slot backend over one folder. Every read and write holds the state lock: the caller publishes
 * its own `lock-<token>` file and holds the lock only when no other lock file is present. A lock
 * file goes only with its owner or once the supervisor proves its owner ended; a lock file that
 * names no owner exactly is never removed.
 */
export function fileSlotBackend(
  location: string,
  identity: IdentityProbe,
  options: FileBackendOptions = {},
): SlotBackend {
  const lockWaitMs = options.lockWaitMs ?? 60000;
  let me: ProcessIdentity | undefined;
  const prepared = () => {
    mkdirSync(location, { recursive: true, mode: 0o700 });
    if (!lstatSync(location).isDirectory()) throw new SlotRefusal('state_unreadable');
    try {
      me ??= identity.current();
    } catch (error) {
      throw identityRefusal(error);
    }
    return me;
  };

  async function locked<T>(critical: () => T): Promise<T> {
    const owner = prepared();
    const own = randomUUID();
    const lock = join(location, lockPrefix + own);
    const pending = join(location, `pending-${own}`);
    const content = [own, owner.pid, owner.created].join('\n');
    const deadline = Date.now() + lockWaitMs;
    let seen = new Set<string>();
    for (;;) {
      writeFileSync(pending, content, { flag: 'wx', flush: true, mode: 0o600 });
      renameSync(pending, lock);
      let others: string[];
      try {
        others = readdirSync(location).filter(
          (name) => name.startsWith(lockPrefix) && name !== lockPrefix + own,
        );
        if (others.length === 0) return critical();
      } finally {
        removeIfPresent(lock);
      }
      // Ask the supervisor about an owner only when its lock outlived one round of waiting.
      for (const name of others) {
        if (!seen.has(name)) continue;
        const holder = lockOwner(location, name);
        if (holder === undefined) continue;
        const before = identity.lastFailure?.() ?? null;
        const life = identity.state(holder);
        if (life === 'ended') removeIfPresent(join(location, name));
        const failure = life === 'unknown' ? (identity.lastFailure?.() ?? null) : null;
        // A helper failure behind the unknown answer ends the wait with its cause; the lock stays.
        if (failure !== null && failure !== before) throw new SlotRefusal(failure.outcome, failure);
      }
      seen = new Set(others);
      if (Date.now() >= deadline) throw new SlotRefusal('state_busy');
      await delay(5 + Math.floor(Math.random() * 20));
    }
  }

  return {
    kind: 'file',
    read: () => locked(() => readState(location)),
    compareAndSet: (expected, next) =>
      locked(() => {
        if (readState(location) !== expected) return false;
        writeState(location, next);
        return true;
      }),
  };
}
