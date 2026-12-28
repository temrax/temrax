// The collector is the journal's named owner (record 0008 decision 2). Ownership is a lock folder
// published complete by one rename, with a token of its own. A lock whose owner process is gone,
// or that is older than the stale limit, is retired by renaming it to a tombstone named by its
// token: a contender that read an older generation can never move a newer lock onto that name.
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class LockLost extends Error {
  readonly code = 'lock_lost';

  constructor() {
    super('lock_lost');
    this.name = 'LockLost';
  }
}

export interface Lease {
  /** The retired owner when this lease took over a stale lock. */
  readonly recovered: { readonly pid: number; readonly startedAt: string } | null;
  /** Throws `LockLost` when the lock is no longer this lease's. Call it right before a write. */
  guard(): void;
  release(): void;
}

export type LockOutcome =
  | { readonly status: 'acquired'; readonly lease: Lease }
  | { readonly status: 'busy' | 'unreadable' };

interface Owner {
  readonly pid: number;
  readonly startedAt: string;
  readonly token: string;
}

const tokenPattern = /^[0-9a-f]{32}$/u;
const CONTENTION_CODES: ReadonlySet<string> = new Set([
  'EEXIST',
  'EPERM',
  'EACCES',
  'EBUSY',
  'ENOTEMPTY',
]);
const HELD_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const ACQUIRE_ATTEMPTS = 5;
const RELEASE_ATTEMPTS = 5;

function pauseMs(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

type OwnerRead = Owner | 'missing' | 'held' | 'unreadable';

const isOwner = (owner: OwnerRead): owner is Owner => typeof owner !== 'string';

function readOwner(lock: string): OwnerRead {
  let text: string;
  try {
    text = readFileSync(join(lock, 'owner.json'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return 'missing';
    if (typeof code === 'string' && HELD_CODES.has(code)) return 'held';
    return 'unreadable';
  }
  try {
    const owner: unknown = JSON.parse(text);
    if (
      typeof owner === 'object' &&
      owner !== null &&
      Number.isSafeInteger((owner as Owner).pid) &&
      (owner as Owner).pid > 0 &&
      typeof (owner as Owner).startedAt === 'string' &&
      Number.isFinite(Date.parse((owner as Owner).startedAt)) &&
      typeof (owner as Owner).token === 'string' &&
      tokenPattern.test((owner as Owner).token)
    )
      return owner as Owner;
  } catch {
    // An unreadable owner is never taken for stale.
  }
  return 'unreadable';
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function releaseOwned(folder: string, lock: string, token: string): void {
  const releasing = join(folder, `.collector-release-${token}`);
  // Move the lock folder off the live path with owner.json intact so a contender never sees an
  // empty collector.lock and Windows cannot strand one while another process reads owner.json.
  for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt++) {
    const owner = readOwner(lock);
    if (owner === 'held') {
      pauseMs(2 << attempt);
      continue;
    }
    if (!isOwner(owner) || owner.token !== token) return;
    try {
      renameSync(lock, releasing);
      try {
        rmSync(releasing, { recursive: true, force: true });
      } catch {
        // The live lock path is already free; cleanup of the private temp folder is best-effort.
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return;
      if (typeof code !== 'string' || !HELD_CODES.has(code)) return;
      pauseMs(2 << attempt);
    }
  }
}

export interface LockOptions {
  /**
   * The folder a stale lock is moved to. The caller creates and checks it like every other
   * namespace folder, so a retired lock never leaves the namespace.
   */
  readonly retired: string;
  readonly now?: Date;
  readonly staleAfterMs?: number;
}

/** Takes the lock below `folder` without waiting; a live owner makes the result `busy`. */
export function acquireLock(
  folder: string,
  { retired, now = new Date(), staleAfterMs = 10 * 60 * 1000 }: LockOptions,
): LockOutcome {
  const lock = join(folder, 'collector.lock');
  const token = randomBytes(16).toString('hex');
  const staging = join(folder, `.collector-${token}`);
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(
    join(staging, 'owner.json'),
    `${JSON.stringify({ pid: process.pid, startedAt: now.toISOString(), token })}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  let recovered: Lease['recovered'] = null;
  let acquired = false;
  try {
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS && !acquired; attempt++) {
      try {
        renameSync(staging, lock);
        acquired = true;
      } catch (error) {
        if (!lstatSync(lock, { throwIfNoEntry: false })) {
          if (attempt + 1 < ACQUIRE_ATTEMPTS) continue;
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (typeof code === 'string' && CONTENTION_CODES.has(code)) return { status: 'busy' };
          throw error;
        }
        const owner = readOwner(lock);
        if (!isOwner(owner)) {
          if (
            (owner === 'missing' || owner === 'held') &&
            !lstatSync(lock, { throwIfNoEntry: false })
          ) {
            if (attempt + 1 < ACQUIRE_ATTEMPTS) continue;
            return { status: 'busy' };
          }
          if (owner === 'held' && attempt + 1 < ACQUIRE_ATTEMPTS) {
            pauseMs(2);
            continue;
          }
          return { status: 'unreadable' };
        }
        const age = now.getTime() - Date.parse(owner.startedAt);
        if (alive(owner.pid) && age <= staleAfterMs) return { status: 'busy' };
        try {
          renameSync(lock, join(retired, owner.token));
        } catch {
          return { status: 'busy' };
        }
        recovered = { pid: owner.pid, startedAt: owner.startedAt };
      }
    }
  } finally {
    if (!acquired) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of our private staging directory.
      }
    }
  }
  if (!acquired) return { status: 'busy' };
  let released = false;
  return {
    status: 'acquired',
    lease: {
      recovered,
      guard() {
        const current = readOwner(lock);
        if (released || !isOwner(current) || current.token !== token) throw new LockLost();
      },
      release() {
        if (released) return;
        released = true;
        releaseOwned(folder, lock, token);
      },
    },
  };
}
