// The merge commit a platform pull request is judged at: the merge of its head onto the tip of the
// target, computed in the local records repository and never pushed. The same base and head always
// give the same commit: the message, the identity and the dates are fixed. Git runs from a full
// path, without user or system configuration, hooks, a file-system monitor, replace objects, grafts, a
// commit-graph file, signing, lazy fetch or any transport. The merge reads no attributes outside
// the two commits and fixed merge settings: a repository with local attributes or its own merge
// drivers is refused, so its merge results depend on base and head alone.
import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once, whileChanging, type AnswerKind } from '@temrax/core';

/** A local Git repository (a worktree or a Git directory) and the Git executable that reads it. */
export interface LocalRepository {
  readonly repository: string;
  readonly git: string;
}

/** The merge tree of base and head, or the conflict that leaves none. */
export type MergeTree = { readonly tree: string } | { readonly conflict: true };

/** The merge commit and its tree, or the conflict that leaves none. */
export type MergeCommit =
  { readonly commit: string; readonly tree: string } | { readonly conflict: true };

/** Git could not answer: it did not run, or it failed in another way than a conflict. */
export class LocalGitFailure extends Error {
  override readonly name = 'LocalGitFailure';
}

const objectId = /^[0-9a-f]{40}$/u;
// A hooks folder that can never exist: its parent is this module's own file.
const noHooks = join(fileURLToPath(import.meta.url), 'no-hooks');
// An attributes file that can never exist, for the same reason.
const noAttributes = join(fileURLToPath(import.meta.url), 'no-attributes');
// And a graft file: `info/grafts` of the repository gives no commit other parents.
const noGrafts = join(fileURLToPath(import.meta.url), 'no-grafts');
// The merge settings every merge uses, whatever the repository's configuration says.
const mergeSettings = [
  'merge.renormalize=false',
  'merge.renames=true',
  'merge.directoryRenames=conflict',
  'merge.renameLimit=7000',
  'diff.renames=true',
  'core.ignoreCase=false',
  `core.attributesFile=${noAttributes}`,
];

// A fixed, visibly invented identity and a fixed date: the merge commit names no person and no time.
const identity = {
  GIT_AUTHOR_NAME: 'Temrax gate',
  GIT_AUTHOR_EMAIL: 'gate@temrax.invalid',
  GIT_AUTHOR_DATE: '946684800 +0000',
  GIT_COMMITTER_NAME: 'Temrax gate',
  GIT_COMMITTER_EMAIL: 'gate@temrax.invalid',
  GIT_COMMITTER_DATE: '946684800 +0000',
};

function environment(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGrafts,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ATTR_NOSYSTEM: '1',
    LC_ALL: 'C',
    ...identity,
  };
}

interface GitAnswer {
  readonly code: number;
  readonly stdout: string;
}

function runGit(
  local: LocalRepository,
  args: readonly string[],
  input = '',
  env: NodeJS.ProcessEnv = environment(),
  extraSettings: readonly string[] = [],
): Promise<GitAnswer> {
  if (!isAbsolute(local.git) || !isAbsolute(local.repository))
    return Promise.reject(new LocalGitFailure('Git and the repository need full paths'));
  return new Promise((resolve, reject) => {
    const child = execFile(
      local.git,
      [
        '-c',
        'protocol.allow=never',
        '-c',
        `core.hooksPath=${noHooks}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.commitGraph=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'i18n.commitEncoding=UTF-8',
        ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
        ...mergeSettings.flatMap((setting) => ['-c', setting]),
        ...extraSettings,
        '-C',
        local.repository,
        ...args,
      ],
      { env, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(new LocalGitFailure('Git could not run'));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // Git ended before it read its input, which macOS also calls ENOTCONN. Its exit code decides.
      if (error.code !== 'EPIPE' && error.code !== 'ENOTCONN')
        reject(new LocalGitFailure('Git could not run'));
    });
    child.stdin?.end(input);
  });
}

/** Adds, writes or removes a checkout, which moves refs and settings of the repository. */
function changeCheckouts(
  local: LocalRepository,
  args: readonly string[],
  extraSettings: readonly string[] = [],
): Promise<GitAnswer> {
  return whileChanging(() => runGit(local, args, '', environment(), extraSettings));
}

/** Asks Git once in a command. */
function askOnce(
  kind: AnswerKind,
  local: LocalRepository,
  args: readonly string[],
  input = '',
  isFound = (answer: GitAnswer) => answer.code === 0,
): Promise<GitAnswer> {
  const key = ['vcs-github git', local.git, local.repository, environment(), args, input];
  return once(kind, key, () => runGit(local, args, input), isFound);
}

function requireIds(...ids: readonly string[]): void {
  if (!ids.every((id) => typeof id === 'string' && objectId.test(id)))
    throw new LocalGitFailure('a merge needs full commit IDs');
}

/** Both objects must be commits of the repository: `merge-tree` ends a missing one with exit 1 too. */
async function requireCommits(local: LocalRepository, ...ids: readonly string[]): Promise<void> {
  requireIds(...ids);
  const expected = ids.map((id) => `${id} commit\n`).join('');
  const answer = await askOnce(
    'lasting',
    local,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    ids.map((id) => `${id}\n`).join(''),
    ({ code, stdout }) => code === 0 && stdout === expected,
  );
  if (answer.code !== 0 || answer.stdout !== expected)
    throw new LocalGitFailure('base and head must be commits of the repository');
}

/**
 * The repository must hold nothing that changes a merge beyond the two commits: no attributes of
 * its own (`info/attributes` with a rule) and no merge driver of its own (`merge.<name>.*`).
 */
async function requirePlainMerge(local: LocalRepository): Promise<void> {
  // Every setting of the repository's own configuration, without those of this command line.
  const listed = await askOnce('live', local, ['config', '--list', '--show-scope', '--name-only']);
  if (listed.code !== 0) throw new LocalGitFailure('Git could not list the configuration');
  const own = listed.stdout
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('command\t'));
  if (own.some((line) => /\tmerge\./u.test(line)))
    throw new LocalGitFailure('the repository has merge settings of its own');
  const where = await askOnce('live', local, ['rev-parse', '--git-path', 'info/attributes']);
  if (where.code !== 0) throw new LocalGitFailure('Git could not name the attributes file');
  let size = 0;
  try {
    size = readFileSync(resolve(local.repository, where.stdout.trim())).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new LocalGitFailure('the attributes file cannot be read');
  }
  // Any content counts: what Git reads as a rule is not decided here.
  if (size > 0) throw new LocalGitFailure('the repository has attributes of its own');
}

/**
 * The merge tree of `base` and `head` (`git merge-tree --write-tree`). Exit 1 with a tree first is
 * a conflict; anything else that is not exit 0 with a tree fails.
 */
export async function mergeTree(
  local: LocalRepository,
  base: string,
  head: string,
  onConflict?: (files: readonly string[]) => void,
): Promise<MergeTree> {
  await requireCommits(local, base, head);
  await requirePlainMerge(local);
  const answer = await runGit(local, [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    '--name-only',
    '--end-of-options',
    base,
    head,
  ]);
  const tree = answer.stdout.split('\n')[0] ?? '';
  if ((answer.code !== 0 && answer.code !== 1) || !objectId.test(tree))
    throw new LocalGitFailure('Git could not merge base and head');
  // Git already lists the conflicting paths after the tree, quoting unusual names.
  if (answer.code === 1) onConflict?.(answer.stdout.split('\n').slice(1).filter(Boolean));
  return answer.code === 1 ? { conflict: true } : { tree };
}

/** GitHub can retain a PR's opening base after the branch has moved. Only a real
 * commit on the history of the checked tip can explain that difference. */
export async function earlierBase(local: LocalRepository, recorded: string, tip: string) {
  try {
    await requireCommits(local, recorded, tip);
    return (await runGit(local, ['merge-base', '--is-ancestor', recorded, tip])).code === 0;
  } catch (error) {
    if (error instanceof LocalGitFailure) return false;
    throw error;
  }
}

/** Never move main backwards. A diverged pair needs a separate server commit proof. */
export async function checkAdvance(
  local: LocalRepository,
  base: string,
  head: string,
  tree: string,
): Promise<'non_fast_forward' | 'tree_mismatch' | 'merge' | 'head'> {
  await requireCommits(local, base, head);
  const ancestor = await runGit(local, ['merge-base', '--is-ancestor', base, head]);
  if (base === head) return 'non_fast_forward';
  if (ancestor.code === 1) {
    const behind = await runGit(local, ['merge-base', '--is-ancestor', head, base]);
    if (behind.code === 0) return 'non_fast_forward';
    if (behind.code !== 1) throw new LocalGitFailure('Git could not compare the commits');
    const merged = await mergeTree(local, base, head);
    return 'tree' in merged && merged.tree === tree ? 'merge' : 'non_fast_forward';
  }
  const tip = await runGit(local, ['rev-parse', '--verify', head + '^{tree}']);
  if (ancestor.code !== 0 || tip.code !== 0)
    throw new LocalGitFailure('Git could not check the head');
  return tip.stdout.trim() === tree ? 'head' : 'tree_mismatch';
}

/** What a landing of `head` would add to `base`: the number of commits, and whether one is a merge. */
export async function commitShape(
  local: LocalRepository,
  base: string,
  head: string,
): Promise<{ readonly commits: number; readonly hasMerge: boolean }> {
  await requireCommits(local, base, head);
  const count = async (...only: readonly string[]) => {
    const { code, stdout } = await runGit(local, [
      'rev-list',
      '--count',
      ...only,
      head,
      `^${base}`,
    ]);
    if (code !== 0 || !/^\d{1,15}\s*$/u.test(stdout))
      throw new LocalGitFailure('Git could not count the commits');
    return Number(stdout);
  };
  return { commits: await count(), hasMerge: (await count('--min-parents=2')) > 0 };
}

/**
 * The effective `core.symlinks` of a checkout from host + repository configuration, as verification
 * reads it there. The user's configuration can hold for one folder and not for another (`includeIf`),
 * so the checkout itself is asked and not the repository it belongs to.
 */
async function symlinkSetting(local: LocalRepository): Promise<readonly string[]> {
  const env = environment();
  for (const key of ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
    if (process.env[key] === undefined) delete env[key];
    else env[key] = process.env[key];
  }
  const answer = await runGit(local, ['config', '--type=bool', '--get', 'core.symlinks'], '', env);
  // As confirmation reads it: 1 is a setting that nobody made, 128 one that is no boolean.
  if (answer.code === 1 || answer.code === 128) return [];
  if (answer.code !== 0) throw new LocalGitFailure('Git could not read core.symlinks');
  const value = answer.stdout.trim();
  return value === 'true' || value === 'false' ? ['-c', `core.symlinks=${value}`] : [];
}

/** Only forget missing temporary checkouts here, never a user's disconnected worktree. */
export async function recoverCheckouts(local: LocalRepository, parent: string): Promise<void> {
  const root = resolve(parent, '..', '..');
  if (basename(root) !== 'state' || basename(dirname(root)) !== '.temrax') return;
  const gate = parent === join(root, 'gate', 'checkouts');
  if (!gate && parent !== join(root, 'verify', 'confirm')) return;
  try {
    const list = await runGit(local, ['worktree', 'list', '--porcelain', '-z']);
    if (list.code !== 0 || !list.stdout.endsWith('\0\0')) return;
    for (const record of list.stdout.split('\0\0')) {
      const [line, ...fields] = record.split('\0');
      if (!line?.startsWith('worktree ') || !fields.includes('detached')) continue;
      if (fields.some((field) => field === 'locked' || field.startsWith('locked '))) continue;
      const folder = line.slice('worktree '.length);
      const name = basename(folder);
      if (!/^(?:merge|recheck)-[A-Za-z0-9]{6}$/u.test(name)) continue;
      if (!gate && !name.startsWith('merge-')) continue;
      if (folder !== join(parent, name).split(sep).join('/')) {
        // Git may resolve a linked home, or spell a Windows path differently.
        if (!isAbsolute(folder)) continue;
        try {
          if (realpathSync.native(dirname(folder)) !== realpathSync.native(parent)) continue;
        } catch {
          continue;
        }
      }
      if (lstatSync(folder, { throwIfNoEntry: false })) continue;
      // A lock taken since the listing still wins with a single --force.
      await changeCheckouts(local, ['worktree', 'remove', '--force', folder]);
    }
  } catch {
    // Leave uncertain entries for a later run.
  }
}

/**
 * Adds a detached worktree of the repository at `commit` in `folder` (absent or empty), with no
 * hook run: the checkout a recheck of the merge commit reads.
 */
export async function addCheckout(
  local: LocalRepository,
  commit: string,
  folder: string,
): Promise<void> {
  await requireCommits(local, commit);
  if (!isAbsolute(folder)) throw new LocalGitFailure('the checkout needs a full path');
  await recoverCheckouts(local, dirname(folder));
  const args = ['worktree', 'add', '--detach', '--no-checkout', '--quiet', folder, commit];
  if ((await changeCheckouts(local, args)).code !== 0)
    throw new LocalGitFailure('Git could not add the checkout');
  const checkout = { ...local, repository: folder };
  const written = await symlinkSetting(checkout)
    .then((links) =>
      changeCheckouts(checkout, ['reset', '--hard', '--no-recurse-submodules', '--quiet'], links),
    )
    .catch(() => null);
  if (written?.code === 0) return;
  await removeCheckout(local, folder);
  throw new LocalGitFailure('Git could not write the checkout');
}

/** Remove this checkout. A filesystem error removing its folder must still stop delivery. */
export async function removeCheckout(local: LocalRepository, folder: string): Promise<void> {
  try {
    if ((await changeCheckouts(local, ['worktree', 'remove', '--force', folder])).code === 0)
      return;
  } catch {
    // Still try to remove the temporary folder.
  }
  rmSync(folder, { recursive: true, force: true });
  try {
    // Other worktrees can be on disconnected drives. Only forget this one.
    await changeCheckouts(local, ['worktree', 'remove', '--force', '--force', folder]);
  } catch {
    // Git can clear a leftover registration later.
  }
}

/**
 * The merge commit of `head` onto `base`, with both as parents, written to the repository's
 * objects and never to a ref. A conflict writes no commit.
 */
export async function mergeCommit(
  local: LocalRepository,
  base: string,
  head: string,
  onConflict?: (files: readonly string[]) => void,
): Promise<MergeCommit> {
  const merged = await mergeTree(local, base, head, onConflict);
  if ('conflict' in merged) return merged;
  const answer = await runGit(
    local,
    ['commit-tree', '--no-gpg-sign', '-p', base, '-p', head, merged.tree],
    `Merge commit judged by the gate\n\nbase ${base}\nhead ${head}\n`,
  );
  const commit = answer.stdout.trim();
  if (answer.code !== 0 || !objectId.test(commit))
    throw new LocalGitFailure('Git could not write the merge commit');
  return { commit, tree: merged.tree };
}
