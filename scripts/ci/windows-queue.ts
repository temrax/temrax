import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type RepositoryTree, windowsReaders } from './select.ts';
import { PACKAGE_TEST } from './test-parts.ts';
import { WINDOWS_REGRESSIONS } from './windows-regressions.ts';

export function requiredWindows(
  changes: readonly string[],
  tree: RepositoryTree,
): string[] | undefined {
  const suite = new Set(tree.files.filter((file) => PACKAGE_TEST.test(file)));
  if (WINDOWS_REGRESSIONS.some((file) => !suite.has(file))) return undefined;
  const mapped = windowsReaders(changes, tree);
  if (!mapped) return undefined;
  return [...new Set([...WINDOWS_REGRESSIONS, ...mapped])].sort();
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Never narrow on a new path, deletion, type change or rename. Read the two exact
// commits again on each Windows worker, without a token or a list from the plan.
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
    '--name-status',
    '-z',
    base,
    head,
    '--',
  ).split('\0');
  if (entries.pop() !== '' || !entries.length || entries.length % 2 !== 0) return undefined;
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    if (entries[i] !== 'M' || !entries[i + 1]) return undefined;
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
  return requiredWindows(changes, { files, read: (file) => readFileSync(file, 'utf8') });
}
