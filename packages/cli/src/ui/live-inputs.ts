// Only the CLI watches the store. A page request never starts a collection.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inboxFilePattern } from '@temrax/observer';
import { rootState } from '../observe-root.ts';

const projectRef = /^(?:heads|remotes|temrax\/(?:proofs|approvals|decisions))(?:\/|$)/u;
const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

function packedRefs(git: string) {
  const path = join(git, 'packed-refs');
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return [];
  if (!entry.isFile()) throw new Error('Expected a regular packed-refs file');
  return readFileSync(path, 'utf8').split(/\r?\n/u);
}

/** Loose refs override packed ones. The active journal is compared separately, after collection. */
function projectRefs(git: string) {
  const tips = new Map<string, string>();
  for (const line of packedRefs(git)) {
    const [id, name] = line.split(' refs/');
    if (name && projectRef.test(name)) tips.set(name, id!);
  }
  function visit(name: string) {
    const path = join(git, 'refs', name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry?.isFile()) tips.set(name, readFileSync(path, 'utf8').trim());
    if (!entry?.isDirectory()) return;
    for (const child of readdirSync(path)) {
      if (!child.startsWith('.') && !child.endsWith('.lock')) visit(name + '/' + child);
    }
  }
  if (rootState(process.platform, join(git, 'refs')) === 'folder') {
    visit('heads');
    visit('remotes');
    if (rootState(process.platform, join(git, 'refs', 'temrax')) === 'folder') {
      for (const name of ['proofs', 'approvals', 'decisions']) visit('temrax/' + name);
    }
  }
  return [...tips].sort();
}

export function projectPosition(git: string, files: ReadonlyMap<string, readonly string[]>) {
  try {
    const digest = createHash('sha256');
    for (const [folder, names] of files) {
      const state = rootState(process.platform, folder);
      digest.update(state);
      if (state !== 'folder') continue;
      for (const name of names) {
        const path = join(folder, name);
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry?.isFile())
          digest.update(createHash('sha256').update(readFileSync(path)).digest());
        else digest.update(entry ? 'refused' : 'absent');
      }
    }
    if (rootState(process.platform, git) === 'folder')
      digest.update(JSON.stringify(projectRefs(git)));
    return digest.digest('hex');
  } catch {
    return null;
  }
}

/** Take the baseline before the collector reads. A concurrent append must still be noticed. */
export function sourceChanges(files: () => Iterable<string>) {
  function* metadata(): Generator<[string, string]> {
    try {
      for (const path of files()) {
        try {
          const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (stat?.isFile()) yield [path, `${stat.size}:${stat.mtimeNs}`];
        } catch {
          // A busy file must not hide a change in another session.
        }
      }
    } catch {
      // A folder can disappear during enumeration. Only a known change warrants a read.
    }
  }
  const previous = new Map(metadata());
  return () => {
    for (const [path, stamp] of metadata()) if (previous.get(path) !== stamp) return true;
    return false;
  };
}

export interface LiveCollection {
  warn(text: string): void;
  problem?(message: string): void;
  deferReport?(save: () => Promise<unknown>): void;
  enter(): void;
  working(): void;
  leave(): void;
  watchStream?(folder: string): void;
  watchSources?(files: () => Iterable<string>): void;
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
  readonly git: string | null;
}

export interface ReadPosition extends Store {
  readonly position: string | null;
}

export function coversCurrentInput(read: ReadPosition, position = positionOf(read)): boolean {
  return read.position !== null && read.position === position;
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

function journalRef(git: string, ref: string): string | null {
  if (rootState(process.platform, join(git, 'reftable')) !== 'absent') return null;
  const path = join(git, ref);
  const parent = rootState(process.platform, dirname(path));
  if (parent === 'refused') return null;
  const loose = parent === 'folder' && lstatSync(path, { throwIfNoEntry: false });
  if (loose) {
    if (!loose.isFile()) return null;
    const id = readFileSync(path, 'utf8').trim();
    return objectId.test(id) ? id : null;
  }
  if (rootState(process.platform, git) !== 'folder') return null;
  const line = packedRefs(git).find((line) => line.endsWith(' ' + ref));
  if (!line) return 'empty';
  const id = line.slice(0, -ref.length - 1);
  return objectId.test(id) ? id : null;
}

// A segment can contain a large batch. Its final line (at most 256 KiB plus LF)
// commits to all earlier entries through the journal's hash chain.
function segmentTip(path: string): string | null {
  const entry = lstatSync(path);
  if (!entry.isFile()) return null;
  const tail = Buffer.alloc(Math.min(entry.size, 256 * 1024 + 1));
  const file = openSync(path, 'r');
  try {
    if (readSync(file, tail, 0, tail.length, entry.size - tail.length) !== tail.length) return null;
    return createHash('sha256').update(tail).digest('hex');
  } finally {
    closeSync(file);
  }
}

/** The last segment includes the chain tip. A pending inbox or an unreadable
 * location is never evidence that we caught up. */
export function positionOf({ git, folder, ref }: Store): string | null {
  try {
    if (hasPendingInput(folder)) return null;
    if (ref) return git === null ? null : journalRef(git, ref);
    const journal = join(folder, 'journal');
    if (rootState(process.platform, journal) !== 'folder') return null;
    const count = readdirSync(journal).filter((name) => /^\d{16}\.jsonl$/u.test(name)).length;
    if (!count) return 'empty';
    const tip = join(journal, String(count - 1).padStart(16, '0') + '.jsonl');
    const hash = segmentTip(tip);
    return hash === null ? null : count + ':' + hash;
  } catch {
    return null;
  }
}
