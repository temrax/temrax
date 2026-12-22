// Finds report files on disk by their patterns. Only real folders are entered: a symbolic link or
// a junction is neither followed, deleted nor read, so nothing outside the starting folder is ever
// touched. `.git` and `node_modules` are not searched.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const skipped = new Set(['.git', 'node_modules']);

const kindOf = (path: string): 'file' | 'folder' | null => {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  return stats?.isFile() ? 'file' : stats?.isDirectory() ? 'folder' : null;
};

/** The files below `folder` that match `pattern`, relative to it and with `/`, sorted. */
export function findFiles(folder: string, pattern: string): string[] {
  // `{module}` is any folder, the starting folder included.
  const segments = pattern.replace(/^\{module\}\//u, '**/').split('/');
  const found = new Set<string>();
  const seen = new Set<string>();
  const enter = (path: string, at: number): void => {
    const key = `${at}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    const segment = segments[at]!;
    const here = join(folder, path);
    const step = (name: string) => {
      const next = path === '' ? name : `${path}/${name}`;
      const kind = kindOf(join(here, name));
      if (kind === 'folder' && at < segments.length - 1) enter(next, at + 1);
      if (kind === 'file' && at === segments.length - 1) found.add(next);
    };
    if (segment === '**') {
      enter(path, at + 1);
      for (const name of readdirSync(here)) {
        const next = path === '' ? name : `${path}/${name}`;
        if (!skipped.has(name) && kindOf(join(here, name)) === 'folder') enter(next, at);
      }
    } else if (segment.includes('*')) {
      const parts = segment.split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&'));
      const expression = new RegExp(`^${parts.join('.*')}$`, 'su');
      for (const name of readdirSync(here)) if (expression.test(name)) step(name);
    } else step(segment);
  };
  if (kindOf(folder) === 'folder') enter('', 0);
  return [...found].sort();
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
