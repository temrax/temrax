// The durable memory of one target: append-only JSON lines, each written and synced to the disk
// before anybody is told about it. On this computer one process writes at a time, held by a lock.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  ControllerRefusal,
  targetKey,
  type ControllerEvent,
  type OwnBody,
  type Target,
} from './model.ts';
import { reduce, type State } from './state.ts';

/** Where the lines are kept. What `read` or `append` has returned from survives a power failure. */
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
  /** Every whole line; what was torn off is not part of it, a missing last newline is. */
  readonly whole: string;
  /** The checksum of the last line. */
  readonly checksum: string;
}

/** The end of a whole line. An append that was torn before it was never acknowledged. */
const LINE_END = /,"checksum":"([0-9a-f]{64})"\}/u;

/** Over the content of a line and the checksum before it, so that every line vouches for all. */
function checksumOf(content: string, before: string): string {
  return createHash('sha256').update(before).update(content).digest('hex');
}

export function readLines(text: string): ReadLines {
  const torn = text.slice(text.lastIndexOf('\n') + 1);
  // Only the newline may be lost there, so such a line is verified like any other.
  const whole = LINE_END.test(torn) ? `${text}\n` : text.slice(0, text.length - torn.length);
  let checksum = '';
  const events = whole
    .split('\n')
    .slice(0, -1)
    .map((line, index) => {
      const [content, stated, rest] = line.split(LINE_END);
      checksum = checksumOf(`${content}}`, checksum);
      // A line that changed, is missing, comes twice or is none at all breaks the chain here.
      if (stated !== checksum || rest !== '')
        throw new ControllerRefusal('journal_damaged', `line ${index + 1} is not what was stored`);
      return eventIn(line);
    });
  return { events, whole, checksum };
}

function eventIn(line: string): ControllerEvent {
  return (JSON.parse(line) as { readonly event: ControllerEvent }).event;
}

export function openJournal(storage: Storage): Journal {
  const text = storage.read();
  const { events, whole, checksum: last } = readLines(text);
  let checksum = last;
  let state = reduce(events);
  let length = events.length;
  const cutOff = Math.max(0, Buffer.byteLength(text) - Buffer.byteLength(whole));
  if (cutOff) storage.cutTo(whole);
  else if (whole !== text) storage.append('\n');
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
      const line = JSON.stringify({ sequence: length + 1, event });
      // Applied is what is written, so nobody can change it later and a replay gives the same.
      const next = reduce([eventIn(line)], state);
      if (countedIn(next) === countedIn(state)) return null;
      checksum = checksumOf(line, checksum);
      broken = true;
      storage.append(`${line.slice(0, -1)},"checksum":"${checksum}"}\n`);
      broken = false;
      state = next;
      length += 1;
      return length;
    },
  };
}

/** Records something that was said to the controller or done by it, under the next free ID. */
export function recordNext(journal: Journal, target: Target, body: OwnBody): number | null {
  return journal.record({ ...body, id: `event-${journal.length + 1}`, target });
}

function countedIn({ targets }: State): number {
  return targets.reduce((sum, { seen }) => sum + seen.length, 0);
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
    read() {
      if (!existsSync(file)) return '';
      // A crash may have left a whole line that was written and never synced.
      synced('r+', () => undefined);
      syncFolders(folder);
      return readFileSync(file, 'utf8');
    },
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

/**
 * Runs the action as the only writer of this target on this computer. It makes the folder of the
 * target, never the state folder around it: nobody would sync the name of that one.
 */
export function withWriterLock<T>(folder: string, action: () => T): T {
  if (!existsSync(folder)) {
    mkdirSync(folder, { mode: 0o700 });
    syncFolders(folder);
  }
  const file = join(folder, LOCK_FILE);
  const token = randomUUID();
  // The lock appears with its content in one step, so nobody ever meets one that is half written.
  const own = join(folder, `writer.${token}`);
  writeFileSync(own, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
  try {
    linkSync(own, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw mayBeHeld(file)
      ? new ControllerRefusal('second_writer', `another process holds ${file}`)
      : new ControllerRefusal(
          'lock_left_behind',
          `a process ended without releasing this target; look at it, then delete ${file}`,
        );
  } finally {
    unlinkSync(own);
  }
  try {
    return action();
  } finally {
    if (lockHolder(file)?.token === token) unlinkSync(file);
  }
}

function lockHolder(file: string): { readonly pid?: unknown; readonly token?: unknown } | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; token?: unknown } | null;
  } catch {
    return null;
  }
}

/** Only a lock that names a process which is gone is known to be left behind. */
function mayBeHeld(file: string): boolean {
  const pid = lockHolder(file)?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process of another account cannot be signalled, but it runs.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
