// The folder where the gate checks out the merge it judges, and a delivery the merge it rechecks.
// A command that is ended from outside (an agent's time limit, a closed terminal) cannot remove
// its checkout, and nothing else did: each one stayed, a whole copy of the project. So the next
// command removes what is certainly Temrax's own and certainly dead, before it makes its own
// checkout. The current repository can then forget its missing temporary worktrees.
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { identityProbe } from '@temrax/supervisor/host';

/** A checkout's name exactly as it is made: its kind and the six characters of `mkdtemp`. */
const CHECKOUT = /^(?:merge|recheck)-[A-Za-z0-9]{6}$/u;
/** Git's pointer in a worktree. It is the proof that a folder is a checkout, so it goes last. */
const POINTER = '.git';
/** The note of the process that made a checkout, beside it: its number and birth time. */
const MAKER = '.maker';
/** A checkout without a note that says more counts as dead at this age: no gate runs that long. */
export const DEAD_AFTER_MS = 24 * 60 * 60 * 1000;

/** Who asks whether a process lives; `null` where the host cannot say. */
export type Makers = Pick<ReturnType<typeof identityProbe>, 'current' | 'state'> | null;

/** The probe of this host, or `null` when it cannot be asked: age alone decides then. */
export function makers(): Makers {
  try {
    return identityProbe();
  } catch {
    return null;
  }
}

/**
 * Makes the folder of a new checkout in `parent` and notes this process as its maker, after
 * removing the checkouts there whose command is gone.
 */
export function newCheckout(parent: string, kind: 'merge' | 'recheck'): string {
  const probe = makers();
  removeDeadCheckouts(parent, probe);
  const folder = mkdtempSync(join(parent, kind + '-'));
  noteMaker(folder, probe);
  return folder;
}

/** Notes this process as the maker of `folder`. A note that cannot be written is no note. */
export function noteMaker(folder: string, probe: Makers): void {
  try {
    if (probe !== null)
      writeFileSync(folder + MAKER, JSON.stringify(probe.current()), { flag: 'wx' });
  } catch {
    // Without a note the age decides.
  }
}

/** Takes the note of a checkout away with it. */
export function forgetMaker(folder: string): void {
  rmSync(folder + MAKER, { force: true });
}

// Whether the maker of a checkout is proven ended, proven living, or says nothing.
function makerOf(folder: string, probe: Makers): 'ended' | 'living' | 'unknown' {
  if (probe === null) return 'unknown';
  try {
    if (!lstatSync(folder + MAKER).isFile()) return 'unknown';
    const note: unknown = JSON.parse(readFileSync(folder + MAKER, 'utf8'));
    if (typeof note !== 'object' || note === null) return 'unknown';
    // Exactly the two fields the writer writes; a record with anything more is another form.
    if (Object.keys(note).length !== 2) return 'unknown';
    const { pid, created } = note as { pid?: unknown; created?: unknown };
    if (!Number.isSafeInteger(pid) || typeof created !== 'string') return 'unknown';
    const state = probe.state({ pid: pid as number, created });
    return state === 'ended' || state === 'living' ? state : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Git may still be making a locked worktree. Keep its folder as well as its registration. */
function isUnlockedCheckout(folder: string): boolean {
  try {
    const pointer = join(folder, POINTER);
    if (!lstatSync(pointer).isFile()) return false;
    const named = /^gitdir: (.+?)\r?\n?$/u.exec(readFileSync(pointer, 'utf8'));
    if (!named) return false;
    // Never query a share through a pointer. For these checkouts the maker and age decide.
    if (/^[\\/]{2}/u.test(named[1]!)) return true;
    const lock = resolve(folder, named[1]!, 'locked');
    return lstatSync(lock, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/**
 * Removes the checkouts in `parent` whose gate is gone: an entry of exactly a checkout's name
 * whose maker is proven ended, or, where no note proves anything, one that is older than a day.
 * One whose maker lives stays at any age. A link is removed as a link. A folder that is no
 * checkout of Git stays, and so does whatever cannot be removed; nothing is said about either.
 */
export function removeDeadCheckouts(parent: string, probe: Makers, now: number = Date.now()): void {
  let names: readonly string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!CHECKOUT.test(name)) continue;
    const folder = join(parent, name);
    try {
      const entry = lstatSync(folder);
      const maker = makerOf(folder, probe);
      if (maker === 'living') continue;
      if (maker === 'unknown' && now - entry.mtimeMs <= DEAD_AFTER_MS) continue;
      if (entry.isSymbolicLink()) {
        // A link to a folder is a file to some systems and a folder to others.
        try {
          unlinkSync(folder);
        } catch {
          rmdirSync(folder);
        }
      } else if (entry.isDirectory() && isUnlockedCheckout(folder)) {
        // A program that still stands inside can hold a part or the folder itself back. The pointer
        // stays until everything else is gone, and is restored if removing the folder fails so what
        // is left is still known as a checkout the next time.
        const pointer = join(folder, POINTER);
        const pointerText = readFileSync(pointer, 'utf8');
        try {
          for (const inside of readdirSync(folder))
            if (inside !== POINTER) rmSync(join(folder, inside), { recursive: true, force: true });
          unlinkSync(pointer);
          rmdirSync(folder);
        } catch {
          try {
            if (
              lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() &&
              lstatSync(pointer, { throwIfNoEntry: false }) === undefined
            )
              writeFileSync(pointer, pointerText, { flag: 'wx' });
          } catch {
            // Folder may already be gone or inaccessible.
          }
          // Partial removal renews the folder's mtime; restore the original timestamps so a
          // checkout without a maker note is finished on the next call rather than waiting a day.
          try {
            utimesSync(folder, entry.atime, entry.mtime);
          } catch {
            // Folder may already be gone or inaccessible.
          }
          continue;
        }
      } else continue;
      forgetMaker(folder);
    } catch {
      // It stays for a later gate.
    }
  }
}
