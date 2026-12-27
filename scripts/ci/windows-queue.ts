import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type RepositoryTree, windowsReaders } from './select.ts';
import { PACKAGE_TEST } from './test-parts.ts';
import { WINDOWS_REGRESSIONS } from './windows-regressions.ts';

export function requiredWindows(
  changes: readonly string[],
  tree: RepositoryTree,
  previous?: () => RepositoryTree,
): string[] | undefined {
  const suite = new Set(tree.files.filter((file) => PACKAGE_TEST.test(file)));
  if (WINDOWS_REGRESSIONS.some((file) => !suite.has(file))) return undefined;
  if (!changes.length) return undefined;
  const tracked = new Set(tree.files);
  const current = changes.filter((file) => tracked.has(file));
  const removed = changes.filter((file) => !tracked.has(file));
  const selected = new Set(WINDOWS_REGRESSIONS);
  if (current.length) {
    const readers = windowsReaders(current, tree);
    if (!readers) return undefined;
    for (const file of readers) selected.add(file);
  }
  if (removed.length) {
    if (!previous) return undefined;
    try {
      const readers = windowsReaders(removed, previous());
      if (!readers) return undefined;
      for (const file of readers) if (suite.has(file)) selected.add(file);
    } catch {
      return undefined;
    }
  }
  return [...selected].sort();
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Reuse unchanged tracked text. The complete two-commit diff includes both sides
// of moves, so no changed or removed file is read from the wrong revision.
export function previousTree(
  base: string,
  changes: readonly string[],
  head: RepositoryTree,
): RepositoryTree {
  const touched = new Set(changes);
  return {
    files: git('ls-tree', '-r', '--name-only', '-z', base).split('\0').filter(Boolean),
    read: (file) => (touched.has(file) ? git('show', base + ':' + file) : head.read(file)),
  };
}

// Read both commits on each worker. Moves are a deletion and an addition.
// Only ordinary files can use the map.
export function modifiedPaths(base: string, head: string): string[] | undefined {
  if (
    !/^[0-9a-f]{40}$/.test(base) ||
    !/^[0-9a-f]{40}$/.test(head) ||
    git('rev-parse', 'HEAD').trim() !== head
  )
    return undefined;
  const entries = git(
    'diff',
    '--no-renames',
    '--no-ext-diff',
    '--raw',
    '-z',
    base,
    head,
    '--',
  ).split('\0');
  if (entries.pop() !== '' || !entries.length || entries.length % 2 !== 0) return undefined;
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    if (
      !/^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(
        entries[i]!,
      ) ||
      !entries[i + 1]
    )
      return undefined;
    paths.push(entries[i + 1]!);
  }
  return paths;
}

export function runnerSelection(suite: readonly string[]): string[] | undefined {
  const head = process.env.GITHUB_SHA;
  if (
    !head ||
    process.env.WINDOWS_GROUP !== head ||
    process.env.GITHUB_EVENT_NAME !== 'merge_group'
  )
    return undefined;
  const { merge_group: group } = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'),
  ) as {
    merge_group: { base_ref: string; base_sha: string; head_sha: string };
  };
  if (group.head_sha !== head || group.base_ref !== 'refs/heads/main') return undefined;
  const changes = modifiedPaths(group.base_sha, head);
  if (!changes) return undefined;
  const files = git('ls-files', '-z').split('\0').filter(Boolean);
  const disk = new Set(suite);
  const tracked = files.filter((file) => PACKAGE_TEST.test(file));
  if (tracked.length !== disk.size || tracked.some((file) => !disk.has(file))) return undefined;
  const tree: RepositoryTree = { files, read: (file) => readFileSync(file, 'utf8') };
  return requiredWindows(changes, tree, () => previousTree(group.base_sha, changes, tree));
}
