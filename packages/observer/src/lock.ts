// The collector is the journal's named owner (record 0008 decision 2). Ownership is a lock folder
// published complete by one rename, with a token of its own. A lock whose owner process is gone,
// or that is older than the stale limit, is retired by renaming it to a tombstone named by its
// token: a contender that read an older generation can never move a newer lock onto that name.
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
const HANDOFF_ATTEMPTS = 10;
const HANDOFF_DEAD_GRACE_MS = 5_000;
const HANDOFF_TOMBSTONE_AGE_MS = 60_000;
const HANDOFF_NAME = '.collector-handoff';
const HANDOFF_DEAD_PREFIX = '.collector-handoff-dead-';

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

function cleanupOldHandoffTombstones(folder: string): void {
  try {
    const nowMs = Date.now();
    for (const name of readdirSync(folder)) {
      if (!name.startsWith(HANDOFF_DEAD_PREFIX)) continue;
      const path = join(folder, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && nowMs - stat.mtimeMs > HANDOFF_TOMBSTONE_AGE_MS)
        rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of expired handoff tombstones.
  }
}

function releaseFolder(
  folder: string,
  livePath: string,
  releasePrefix: string,
  token: string,
): void {
  const releasing = join(folder, `${releasePrefix}${token}`);
  // Move the lock folder off the live path with owner.json intact so a contender never sees an
  // empty lock folder and Windows cannot strand one while another process reads owner.json.
  for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt++) {
    const owner = readOwner(livePath);
    if (owner === 'held') {
      pauseMs(2 << attempt);
      continue;
    }
    if (!isOwner(owner) || owner.token !== token) return;
    try {
      renameSync(livePath, releasing);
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

/**
 * Serializes mutations of `collector.lock` (acquire, retire, release) so a releasing owner or a
 * contender retiring an expired lock can never rename or delete a freshly acquired successor lock.
 * A living process's handoff guard is never retired; only a dead process's guard past the grace
 * period is moved to a token-named tombstone.
 */
function withHandoff<T>(folder: string, mode: 'acquire' | 'release', work: () => T): T | 'busy' {
  const handoff = join(folder, HANDOFF_NAME);
  const token = randomBytes(16).toString('hex');
  const staging = join(folder, `.collector-handoff-${token}`);
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(
    join(staging, 'owner.json'),
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token })}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  const maxAttempts = mode === 'release' ? HANDOFF_ATTEMPTS : ACQUIRE_ATTEMPTS;
  let acquired = false;
  try {
    for (let attempt = 0; attempt < maxAttempts && !acquired; attempt++) {
      try {
        renameSync(staging, handoff);
        acquired = true;
      } catch (error) {
        if (!lstatSync(handoff, { throwIfNoEntry: false })) {
          if (attempt + 1 < maxAttempts) continue;
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (typeof code === 'string' && CONTENTION_CODES.has(code)) return 'busy';
          throw error;
        }
        const owner = readOwner(handoff);
        if (!isOwner(owner)) {
          if (owner === 'unreadable') return 'busy';
          if (attempt + 1 < maxAttempts) {
            if (lstatSync(handoff, { throwIfNoEntry: false })) pauseMs(2);
            continue;
          }
          return 'busy';
        }
        // Same-process synchronous re-entry cannot wait for itself on the same thread.
        if (owner.pid === process.pid) return 'busy';
        const realAge = Date.now() - Date.parse(owner.startedAt);
        if (!alive(owner.pid) && realAge > HANDOFF_DEAD_GRACE_MS) {
          try {
            renameSync(handoff, join(folder, `${HANDOFF_DEAD_PREFIX}${owner.token}`));
          } catch {
            if (attempt + 1 < maxAttempts) {
              pauseMs(2);
              continue;
            }
            return 'busy';
          }
          cleanupOldHandoffTombstones(folder);
          continue;
        }
        if (attempt + 1 < maxAttempts) {
          pauseMs(2 << Math.min(attempt, 5));
          continue;
        }
        return 'busy';
      }
    }
  } finally {
    if (!acquired) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of our private handoff staging directory.
      }
    }
  }
  if (!acquired) return 'busy';
  try {
    return work();
  } finally {
    releaseFolder(folder, handoff, '.collector-handoff-release-', token);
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
  const outcome = withHandoff(folder, 'acquire', (): LockOutcome => {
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
          } catch (error) {
            if (!(error instanceof Error && 'code' in error)) throw error;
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
          try {
            withHandoff(folder, 'release', () => {
              releaseFolder(folder, lock, '.collector-release-', token);
            });
          } catch {
            // Best-effort release when the stream folder was already removed.
          }
        },
      },
    };
  });
  return outcome === 'busy' ? { status: 'busy' } : outcome;
}
