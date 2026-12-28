// The durable memory of one target: append-only JSON lines, each written and synced to the disk
// before anybody is told about it. On this computer one process writes at a time, held by a lock.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { ControllerRefusal, targetKey, type ControllerEvent, type Target } from './model.ts';
import { contentOf, reduce, type State } from './state.ts';

/** Where the lines are kept. `append` returns only when the text would survive a power failure. */
export interface Storage {
  read(): string;
  append(text: string): void;
  /** Keeps only this text, which is the beginning of what is stored. */
  cutTo(kept: string): void;
}

export interface Journal {
  readonly state: State;
  readonly length: number;
  /** Bytes of a torn last line that opening cut off; 0 when the journal ended cleanly. */
  readonly cutOff: number;
  /** Stores the event and returns its sequence number; null when it says nothing new. */
  record(event: ControllerEvent): number | null;
}

interface ReadLines {
  readonly events: readonly ControllerEvent[];
  /** The text up to the last newline: everything that was ever acknowledged. */
  readonly whole: string;
}

export function readLines(text: string): ReadLines {
  const whole = text.slice(0, text.lastIndexOf('\n') + 1);
  const events = whole
    .split('\n')
    .slice(0, -1)
    .map((line, index) => {
      const { sequence, event } = parsedLine(line, index + 1);
      if (sequence !== index + 1)
        throw new ControllerRefusal(
          Number(sequence) <= index ? 'journal_duplicate' : 'journal_gap',
          `line ${index + 1} of the journal carries another sequence number`,
        );
      return event;
    });
  return { events, whole };
}

function parsedLine(line: string, number: number): { sequence: unknown; event: ControllerEvent } {
  try {
    const value = JSON.parse(line) as { sequence: unknown; event: ControllerEvent };
    if (Number.isSafeInteger(value.sequence) && typeof value.event.id === 'string') return value;
  } catch {
    // Reported below: a line that is no JSON and one that is no journal line are the same damage.
  }
  throw new ControllerRefusal('journal_unreadable', `line ${number} of the journal is unreadable`);
}

export function openJournal(storage: Storage): Journal {
  const text = storage.read();
  const { events, whole } = readLines(text);
  let state = reduce(events);
  let content = contentOf(state);
  let length = events.length;
  // A torn last line was never acknowledged, so nothing that anybody relies on is lost.
  const cutOff = Buffer.byteLength(text) - Buffer.byteLength(whole);
  if (cutOff) storage.cutTo(whole);
  let broken = false;
  return {
    get state() {
      return state;
    },
    get length() {
      return length;
    },
    cutOff,
    record(event) {
      // After a failed write the end of the file is unknown; only opening it again can tell.
      if (broken) throw new ControllerRefusal('journal_broken', 'an earlier write failed');
      const next = reduce([event], state);
      const nextContent = contentOf(next);
      if (nextContent === content) return null;
      broken = true;
      storage.append(`${JSON.stringify({ sequence: length + 1, event })}\n`);
      broken = false;
      state = next;
      content = nextContent;
      length += 1;
      return length;
    },
  };
}

/** The folder of one target. The key is hashed because a ref may hold characters a path must not. */
export function targetFolder(stateFolder: string, target: Target): string {
  const digest = createHash('sha256').update(targetKey(target)).digest('hex').slice(0, 16);
  return join(stateFolder, `${target.repositoryId}-${digest}`);
}

export const JOURNAL_FILE = 'journal.jsonl';
const LOCK_FILE = 'writer.lock';

export function fileStorage(folder: string): Storage {
  const file = join(folder, JOURNAL_FILE);
  const synced = (flags: string, change: (descriptor: number) => void): void => {
    const descriptor = openSync(file, flags, 0o600);
    try {
      change(descriptor);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  };
  return {
    read: () => (existsSync(file) ? readFileSync(file, 'utf8') : ''),
    append(text) {
      const isNew = !existsSync(file);
      synced('a', (descriptor) => {
        const bytes = Buffer.from(text);
        for (let done = 0; done < bytes.length;) done += writeSync(descriptor, bytes, done);
      });
      if (isNew) syncFolders(folder);
    },
    cutTo: (kept) =>
      synced('r+', (descriptor) => ftruncateSync(descriptor, Buffer.byteLength(kept))),
  };
}

/** Makes the names of a new journal and its folder durable. Windows cannot sync a folder. */
function syncFolders(folder: string): void {
  if (process.platform === 'win32') return;
  for (const name of [folder, dirname(folder)]) {
    const descriptor = openSync(name, 'r');
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}

/** Runs the action as the only writer of this target on this computer. */
export function withWriterLock<T>(folder: string, action: () => T): T {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, LOCK_FILE);
  const token = randomUUID();
  let descriptor: number;
  try {
    descriptor = openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw isHolderAlive(file)
      ? new ControllerRefusal('second_writer', 'another process writes this target')
      : new ControllerRefusal(
          'lock_left_behind',
          'a process ended without releasing this target; look at it, then run `reconcile`',
        );
  }
  try {
    writeSync(descriptor, JSON.stringify({ pid: process.pid, token }));
  } finally {
    closeSync(descriptor);
  }
  try {
    return action();
  } finally {
    if (lockHolder(file)?.token === token) unlinkSync(file);
  }
}

/** Removes the lock of a process that is gone; the lock of a running one stays. */
export function clearLeftLock(folder: string): void {
  const file = join(folder, LOCK_FILE);
  if (!existsSync(file)) return;
  if (isHolderAlive(file))
    throw new ControllerRefusal('second_writer', 'another process writes this target');
  unlinkSync(file);
}

function lockHolder(file: string): { readonly pid?: unknown; readonly token?: unknown } | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; token?: unknown } | null;
  } catch {
    return null;
  }
}

function isHolderAlive(file: string): boolean {
  const pid = lockHolder(file)?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process of another account cannot be signalled, but it runs.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
