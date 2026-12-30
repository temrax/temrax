// Shared locked compare-and-replace for `temrax.config.json` across `set`, `apply`, `review`,
// and live UI save actions. The lock lives strictly under `~/.temrax/state`
// (never inside the user's checkout) and is held only for the final compare and atomic rename.
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, LockLost } from '@temrax/observer';
import type { Host } from '../host.ts';
import { observationFolderName } from '../observe-root.ts';
import { CliRefusal } from '../outcome.ts';
import { createOwnFolder, placesOf, realHome } from '../places.ts';
import { OWN_FILE } from './template.ts';

const MAX_BYTES = 1024 * 1024;
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;
const LOCK_STALE_MS = 30_000;
const WINDOWS_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

type LockHost = Pick<Host, 'home' | 'platform' | 'environment'>;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';

export const configChangedRefusal = () =>
  new CliRefusal(
    'config_changed',
    `${OWN_FILE} is not the file this command was made for. Nothing was written. Run temrax agents and choose again.`,
  );

export const configHeldRefusal = () =>
  new CliRefusal(
    'config_unwritable',
    `${OWN_FILE} is held by another program. Close it and try again. Nothing was written.`,
  );

function isHeldError(error: unknown): boolean {
  return (
    WINDOWS_BUSY.has(codeOf(error)) ||
    (error instanceof CliRefusal && error.code === 'config_unwritable')
  );
}

function canonicalCheckout(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return resolve(root);
  }
}

/** Reads `temrax.config.json` directly without following symlinks or hard links and validates UTF-8. */
export function readOwnConfigFile(file: string): string {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats)
    throw new CliRefusal('config_refused', `There is no ${OWN_FILE}. Run temrax init first.`);
  if (!stats.isFile() || stats.nlink !== 1)
    throw new CliRefusal(
      'config_refused',
      `${OWN_FILE} is a link or no file. Replace it with a regular file and try again.`,
    );
  if (stats.size > MAX_BYTES)
    throw new CliRefusal(
      'config_refused',
      `${OWN_FILE} is larger than 1 MiB. Nothing was written.`,
    );
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  } catch (error) {
    if (error instanceof TypeError) {
      throw new CliRefusal(
        'config_refused',
        `${OWN_FILE} is not in UTF-8. Save the file as UTF-8 and try again. Nothing was written.`,
      );
    }
    if (WINDOWS_BUSY.has(codeOf(error))) throw configHeldRefusal();
    throw error;
  }
}

/**
 * Reads `temrax.config.json` with the same short Windows busy retry as `replaceOwnConfig`, turning
 * a persistent `EBUSY` / `EPERM` / `EACCES` hold into a `config_unwritable` refusal instead of an
 * unhandled failure.
 */
export async function readOwnConfigWithRetry(
  file: string,
  platform: NodeJS.Platform,
): Promise<string> {
  for (let left = platform === 'win32' ? 10 : 0; ; left -= 1) {
    try {
      return readOwnConfigFile(file);
    } catch (error) {
      if (left === 0 || !isHeldError(error)) throw error;
      await sleep(50);
    }
  }
}

function lockFolderFor(host: LockHost, root: string): string {
  const { root: temraxRoot, state } = placesOf(realHome(host.home));
  const folder = join(
    state,
    'config-locks',
    observationFolderName(host.platform, canonicalCheckout(root)),
  );
  createOwnFolder(temraxRoot, folder, host.platform, host.environment);
  return folder;
}

async function renameWithWindowsRetry(
  temporary: string,
  file: string,
  platform: NodeJS.Platform,
  verifyBeforeRename: () => void,
): Promise<void> {
  for (let left = platform === 'win32' ? 10 : 0; ; left -= 1) {
    try {
      verifyBeforeRename();
      renameSync(temporary, file);
      return;
    } catch (error) {
      if (left === 0 || !isHeldError(error)) throw error;
      await sleep(50);
    }
  }
}

/**
 * Compares `temrax.config.json` on disk against `previous` and atomically replaces it with `text`,
 * coordinating concurrent writers via a per-checkout lock in `~/.temrax/state/config-locks`
 * (never in the checkout). Retires dead holder locks immediately, waits at most 2 seconds for
 * another live writer, and then refuses with `busy` without writing. When `~/.temrax/state`
 * cannot be created or protected, terminal commands (`requireLock !== true`) fall back silently
 * to unlocked compare-and-replace, while live page saves (`requireLock: true`) refuse with
 * `config_unwritable` without writing.
 */
export async function replaceOwnConfig(
  host: LockHost,
  root: string,
  previous: string,
  text: string,
  options: {
    readonly waitMs?: number;
    readonly requireLock?: boolean;
    readonly beforeRename?: () => Promise<void>;
  } = {},
): Promise<void> {
  const file = join(root, OWN_FILE);
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const requireLock = options.requireLock === true;
  const lockUnavailable = () =>
    new CliRefusal(
      'config_unwritable',
      `${OWN_FILE} could not be locked in ~/.temrax/state. It is unchanged.`,
    );

  let folder: string | null = null;
  try {
    folder = lockFolderFor(host, root);
  } catch {
    if (requireLock) throw lockUnavailable();
  }

  let lease: { guard(): void; release(): void } | null = null;
  if (folder !== null) {
    const deadline = performance.now() + waitMs;
    for (;;) {
      let acquired: ReturnType<typeof acquireLock>;
      try {
        acquired = acquireLock(folder, { retired: folder, staleAfterMs: LOCK_STALE_MS });
      } catch {
        if (requireLock) throw lockUnavailable();
        break;
      }
      if (acquired.status === 'acquired') {
        lease = acquired.lease;
        break;
      }
      if (acquired.status === 'unreadable' || performance.now() >= deadline) {
        throw new CliRefusal(
          'busy',
          `${OWN_FILE} is being changed by another command right now. Try again. Nothing was written.`,
        );
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  const temporary = join(root, `.${OWN_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  const verifyBeforeRename = () => {
    if (lease !== null) {
      try {
        lease.guard();
      } catch (error) {
        if (error instanceof LockLost) throw configChangedRefusal();
        throw error;
      }
    }
    if (readOwnConfigFile(file) !== previous) throw configChangedRefusal();
  };
  try {
    if ((await readOwnConfigWithRetry(file, host.platform)) !== previous)
      throw configChangedRefusal();
    const { mode } = lstatSync(file);
    writeFileSync(temporary, text, { flag: 'wx', mode, flush: true });
    if (options.beforeRename) await options.beforeRename();
    await renameWithWindowsRetry(temporary, file, host.platform, verifyBeforeRename);
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    if (WINDOWS_BUSY.has(codeOf(error))) throw configHeldRefusal();
    throw new CliRefusal(
      'config_unwritable',
      `${OWN_FILE} could not be written. It is unchanged. Check file permissions or close programs locking it, then try again.`,
    );
  } finally {
    rmSync(temporary, { force: true });
    lease?.release();
  }
}
