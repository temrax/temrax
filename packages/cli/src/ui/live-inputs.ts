// Only the CLI watches the store. A page request never starts a collection.
import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inboxFilePattern } from '@temrax/observer';
import { mainCheckoutFolder, rootState } from '../observe-root.ts';

export interface LiveCollection {
  warn(text: string): void;
  problem?(message: string): void;
  deferReport?(save: () => Promise<unknown>): void;
  enter(): void;
  working(): void;
  leave(): void;
  watchStream?(folder: string): void;
  beforeRead(repository: string, folder: string, ref: string | null): void;
}

// Stop and lock acquisition must agree even if the worker is busy with synchronous file I/O.
const IDLE = 0;
const WRITING = 1;
const STOPPING = 2;

export function stopRequested(flag: Int32Array): boolean {
  return Atomics.exchange(flag, 0, STOPPING) === WRITING;
}

export function writer(flag: Int32Array, released: () => void) {
  return {
    enter() {
      if (Atomics.compareExchange(flag, 0, IDLE, WRITING) !== IDLE) throw Error('Page closed');
    },
    working() {
      if (Atomics.load(flag, 0) === STOPPING) throw Error('Page closed');
    },
    leave() {
      if (Atomics.compareExchange(flag, 0, WRITING, IDLE) === STOPPING) released();
    },
  };
}

export interface Store {
  readonly folder: string;
  readonly ref: string | null;
  readonly repository: string;
}

export interface ReadPosition extends Store {
  readonly position: string | null;
}

export function coversCurrentInput(read: ReadPosition): boolean {
  return read.position !== null && read.position === positionOf(read);
}

function hasPendingInput(folder: string): boolean {
  try {
    const inbox = join(folder, 'inbox');
    return (
      rootState(process.platform, inbox) !== 'folder' ||
      readdirSync(inbox).some((file) => inboxFilePattern.test(file))
    );
  } catch {
    return true;
  }
}

/** The file journal is a gapless sequence of immutable segments. Git replaces a loose
 * ref atomically. Packing refs has its own unconditional project notification.
 * A pending inbox or an unreadable location is never evidence that we caught up. */
export function positionOf({ repository, folder, ref }: Store): string | null {
  try {
    if (hasPendingInput(folder)) return null;
    if (ref) {
      const path = join(mainCheckoutFolder(repository), '.git', ref);
      if (rootState(process.platform, dirname(path)) !== 'folder') return null;
      const entry = lstatSync(path, { bigint: true });
      return entry.isFile() ? [entry.dev, entry.ino, entry.ctimeNs, entry.mtimeNs].join('/') : null;
    }
    const journal = join(folder, 'journal');
    if (rootState(process.platform, journal) !== 'folder') return null;
    return String(readdirSync(journal).filter((name) => /^\d{16}\.jsonl$/u.test(name)).length);
  } catch {
    return null;
  }
}
