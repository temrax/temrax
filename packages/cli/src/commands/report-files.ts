// Finds report files on disk by their patterns. Only real folders are entered: a symbolic link or
// a junction is neither followed, deleted nor read, so nothing outside the starting folder is ever
// touched. No pattern reaches into `.git` or `node_modules`. A name matches only as the folder lists
// it, so another case or a short Windows name does not lead there either.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const AGAIN_MS = 250;
const skipped = new Set(['.git', 'node_modules']);

const kindOf = (path: string): 'file' | 'folder' | null => {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  return stats?.isFile() ? 'file' : stats?.isDirectory() ? 'folder' : null;
};

export interface FoundFiles {
  /** The files that match, relative to the folder and with `/`, sorted. */
  readonly files: readonly string[];
  /** What is there but cannot be looked at. A report may lie in it, so it is never empty. */
  readonly unreadable: readonly string[];
}

type List = (folder: string) => readonly string[];

/** One search. What is gone by the time it is looked at holds nothing. */
function findFiles(folder: string, pattern: string, list: List): FoundFiles {
  // `{module}` is any folder, the starting folder included.
  const segments = pattern.replace(/^\{module\}\//u, '**/').split('/');
  const found = new Set<string>();
  const seen = new Set<string>();
  const unreadable = new Set<string>();
  /** What `read` answers for `path`, or `null` when that is gone or cannot be read. */
  const look = <T>(path: string, read: (file: string) => T): T | null => {
    const file = join(folder, path);
    try {
      return read(file);
    } catch {
      try {
        if (!lstatSync(file, { throwIfNoEntry: false })) return null;
      } catch {
        // It is there, or nobody can tell.
      }
      unreadable.add(path === '' ? '.' : path);
      return null;
    }
  };
  const enter = (path: string, at: number): void => {
    const key = `${at}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    const segment = segments[at]!;
    const last = at === segments.length - 1;
    const anyFolder = segment === '**';
    const parts = segment.split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&'));
    const expression = new RegExp(`^${parts.join('.*')}$`, 'su');
    if (anyFolder) enter(path, at + 1);
    for (const name of look(path, list) ?? []) {
      if (skipped.has(name.toLowerCase()) || !(anyFolder || expression.test(name))) continue;
      const next = path === '' ? name : `${path}/${name}`;
      const kind = look(next, kindOf);
      if (kind === 'folder' && (anyFolder || !last)) enter(next, anyFolder ? at : at + 1);
      if (kind === 'file' && last && !anyFolder) found.add(next);
    }
  };
  if (look('', kindOf) === 'folder') enter('', 0);
  return { files: [...found].sort(), unreadable: [...unreadable].sort() };
}

/**
 * The files below `folder` that match `pattern`. It looks a second time when something cannot be
 * read: Windows also refuses a folder that another process is deleting at this moment, such as the
 * temporary folder of a build daemon.
 */
export async function searchFiles(
  folder: string,
  pattern: string,
  list: List = (path) => readdirSync(path),
): Promise<FoundFiles> {
  const first = findFiles(folder, pattern, list);
  if (first.unreadable.length === 0) return first;
  await setTimeout(AGAIN_MS);
  return findFiles(folder, pattern, list);
}

const folded = (path: string) => path.normalize('NFC').toLowerCase();

/**
 * The paths among `found` that Git tracks. Names that differ only in case or Unicode form are the
 * same file on some systems, so they count as tracked everywhere.
 */
export function trackedAmong(found: readonly string[], tracked: readonly string[]): string[] {
  if (found.length === 0) return [];
  const known = new Set(tracked.map(folded));
  return found.filter((path) => known.has(folded(path)));
}
