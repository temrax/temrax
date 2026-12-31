// Exact post-merge commands offered after a confirmed `temrax deliver`: update the main checkout
// and remove the linked worktree. Temrax never runs either itself.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import { printedPath } from './printed-path.ts';
import { shellWord } from './shell-word.ts';

export interface WorktreeEntry {
  readonly path: string;
  readonly bare: boolean;
  readonly branch: string | null;
}

export interface PostMergeNext {
  readonly updateMain: string | null;
  readonly removeWorktree: string | null;
  readonly note: string;
}

/** The folder's identity on its file system, or `null` where it has none that can be read. */
function identityOf(target: string): string | null {
  try {
    const { dev, ino } = statSync(target, { bigint: true });
    return ino === 0n ? null : `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/**
 * Whether two paths name one folder. The file system answers, since case tells two folders apart on some
 * volumes and not on others, Windows ones included. Without an answer only the same spelling counts.
 */
function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const [a, b] = [identityOf(left), identityOf(right)];
  if (a !== null && b !== null) return a === b;
  // Both paths are absolute already. Resolving them here would read them by this computer's rules.
  const spelled = (path: string) =>
    (platform === 'win32' ? path.replaceAll('\\', '/') : path).replace(/\/+$/u, '');
  return spelled(left) === spelled(right);
}

/** Parses `git worktree list --porcelain -z` output into worktree entries. */
export function parseWorktreeList(output: string): readonly WorktreeEntry[] {
  if (!output.startsWith('worktree ')) return [];
  const entries: WorktreeEntry[] = [];
  let path: string | null = null;
  let bare = false;
  let branch: string | null = null;
  for (const field of output.split('\0')) {
    if (field === '') {
      if (path !== null) {
        entries.push({ path, bare, branch });
        path = null;
        bare = false;
        branch = null;
      }
      continue;
    }
    if (field.startsWith('worktree ')) path = field.slice('worktree '.length);
    else if (field === 'bare') bare = true;
    else if (field.startsWith('branch ')) branch = field.slice('branch '.length);
  }
  if (path !== null) entries.push({ path, bare, branch });
  return entries;
}

/** Derives exact post-merge update/cleanup commands and a single-line note for this repository. */
export function buildPostMergeNext(
  entries: readonly WorktreeEntry[],
  currentPath: string,
  target: string,
  platform: NodeJS.Platform,
): PostMergeNext | null {
  const mainEntry = entries[0];
  if (mainEntry === undefined) return null;
  const currentEntry = entries.find((entry) => samePath(entry.path, currentPath, platform));
  // Git lists every linked worktree by its folder. A checkout it does not list is the main one, whose Git
  // directory lies elsewhere, as in a submodule: it is never offered for removal.
  const worktreePath =
    currentEntry === undefined || samePath(mainEntry.path, currentPath, platform)
      ? null
      : currentEntry.path;
  const targetRef = `refs/heads/${target}`;
  const targetHolder = entries.find(
    (entry) =>
      !entry.bare &&
      entry.branch === targetRef &&
      (worktreePath === null || !samePath(entry.path, worktreePath, platform)),
  );
  // Where no worktree holds the branch, the fetch updates it from the main checkout or the bare repository.
  const unlisted = currentEntry === undefined ? currentPath : mainEntry.path;
  const updateTargetPath = targetHolder?.path ?? unlisted;
  const isBranchOnly = mainEntry.bare && targetHolder === undefined;

  // In full: a branch may itself be named like a ref, and a short name would then mean another one.
  const refWord = shellWord(targetRef);
  const printedUpdate = printedPath(updateTargetPath, platform);
  const updateMain =
    printedUpdate === null || refWord === null
      ? null
      : targetHolder !== undefined
        ? `git -C ${printedUpdate} pull --ff-only origin ${refWord}`
        : `git -C ${printedUpdate} fetch origin ${refWord}:${refWord}`;

  const printedHost = printedPath(mainEntry.path, platform);
  const printedWorktree = worktreePath === null ? null : printedPath(worktreePath, platform);
  const removeWorktree =
    worktreePath === null || printedHost === null || printedWorktree === null
      ? null
      : `git -C ${printedHost} worktree remove ${printedWorktree}`;

  const safeTarget = target.replaceAll(/\p{Cc}/gu, '?');
  if (worktreePath !== null) {
    const subject = isBranchOnly ? 'the branch' : 'the main checkout';
    const how =
      updateMain !== null && removeWorktree !== null
        ? `run \`${updateMain}\` to update ${subject}, and \`${removeWorktree}\` to remove the worktree.`
        : updateMain !== null
          ? `run \`${updateMain}\` to update ${subject}, and remove this worktree manually.`
          : removeWorktree !== null
            ? `update ${subject} manually, and run \`${removeWorktree}\` to remove the worktree.`
            : `update ${subject} and remove this worktree manually.`;
    const behind = isBranchOnly ? `local ${safeTarget} branch` : 'main checkout';
    return {
      updateMain,
      removeWorktree,
      note: `Your ${behind} still sits behind origin/${safeTarget} and this worktree stays on disk (Temrax changed neither): ${how}`,
    };
  }
  const how = updateMain !== null ? `run \`${updateMain}\` to update it.` : 'update it manually.';
  return {
    updateMain,
    removeWorktree: null,
    note: `Your local ${safeTarget} branch still sits behind origin/${safeTarget} (Temrax left it unchanged): ${how}`,
  };
}

/** Reads this repository's worktrees and returns `{ next }` for a confirmed merge, or `{}`. */
export function postMergeNext(
  repo: GitRepository,
  target: string,
  platform: NodeJS.Platform,
): { readonly next: PostMergeNext } | Record<string, never> {
  try {
    const result = spawnSync(repo.git, [...gitSettings, 'worktree', 'list', '--porcelain', '-z'], {
      cwd: repo.repository,
      env: gitEnvironment(),
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return {};
    const next = buildPostMergeNext(
      parseWorktreeList(result.stdout),
      repo.repository,
      target,
      platform,
    );
    return next === null ? {} : { next };
  } catch {
    return {};
  }
}
