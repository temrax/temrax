// Read-only questions to Git, the authority on what was merged, which branch a worktree had
// checked out and what a commit's tree holds. Every command line is built here from an allow-list
// of read-only forms; nothing writes a ref, an object, the index or a working tree, and nothing
// talks to a remote.
import { isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';

export class GitReadFailure extends Error {
  readonly code = 'git_read_failed';
  readonly form: string;
  /** Git's exit code, or `null` when Git did not exit by itself (not found, killed). */
  readonly exitCode: number | null;

  constructor(form: string, exitCode: number | null) {
    super(`git_read_failed: ${form}`);
    this.name = 'GitReadFailure';
    this.form = form;
    this.exitCode = exitCode;
  }
}

/** The read-only forms, by name; each builds its own argv from checked parts. */
export const gitReadForms: ReadonlySet<string> = new Set([
  'first-parent-log',
  'process-history',
  'reflog',
  'refs-containing',
  'is-ancestor',
  'commits-off-main',
  'worktrees',
  'tree-files',
  'record-store',
  'record-blob',
  'record-additions',
  'known-commits',
  'blobs-at',
  'origin',
]);

export const fullId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
export const refName = /^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]{1,240}$/u;
// The local record stores of governance (`refs/temrax/decisions` and its siblings).
const storeRef = /^refs\/temrax\/[a-z]+(?:-[a-z]+)*$/u;

function environment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

function run(
  folder: string,
  form: string,
  args: readonly string[],
  timeout = 0,
  git = 'git',
  input?: string,
) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      git,
      ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd: folder,
        env: environment(),
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        timeout,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else reject(new GitReadFailure(form, typeof error.code === 'number' ? error.code : null));
      },
    );
    if (input === undefined) return;
    // A Git that ends early closes its input. Its exit code says what happened.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

function checked(condition: boolean): void {
  if (!condition) throw new TypeError('Git read argument not allowed');
}

const GITHUB_ORIGIN =
  /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/u;

/** `owner/name` when the project's origin is on GitHub. Nothing else of the address is kept. */
export async function githubOrigin(repository: string): Promise<string | null> {
  const origin = await run(repository, 'origin', ['config', '--get', 'remote.origin.url']).catch(
    () => '',
  );
  return GITHUB_ORIGIN.exec(origin.trim())?.[1] ?? null;
}

/** Commits of the main line, oldest first: id, tree, committer time, subject, parents. */
export function firstParentLog(repository: string, main: string): Promise<string> {
  checked(refName.test(main));
  return run(repository, 'first-parent-log', [
    'log',
    '--first-parent',
    '--reverse',
    '--no-show-signature',
    '--format=%H%x00%T%x00%cI%x00%s%x00%P',
    main,
    '--',
  ]);
}

/** First-parent changes after the baseline through the last reported landing. */
export function processLog(
  repository: string,
  base: string,
  tip: string,
  timeout: number,
): Promise<string> {
  checked(fullId.test(base) && fullId.test(tip));
  return run(
    repository,
    'process-history',
    [
      'log',
      '--first-parent',
      '--reverse',
      '--diff-merges=first-parent',
      '--no-show-signature',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--no-abbrev',
      '--no-color',
      '--raw',
      '--numstat',
      '-z',
      '--format=@%H %P',
      `${base}..${tip}`,
      '--',
    ],
    timeout,
  );
}

/**
 * The reflog of a worktree's `HEAD`, newest first: selector with Unix time, subject, and the commit
 * and tree `HEAD` moved to.
 */
export function reflog(worktree: string): Promise<string> {
  return run(worktree, 'reflog', [
    'log',
    '--walk-reflogs',
    '--date=unix',
    '--format=%gd%x00%gs%x00%H%x00%T',
    'HEAD',
    '--',
  ]);
}

/** Local and remote-tracking branches whose history contains the commit, with their tips. */
export function refsContaining(repository: string, commit: string): Promise<string> {
  checked(fullId.test(commit));
  return run(repository, 'refs-containing', [
    'for-each-ref',
    `--contains=${commit}`,
    '--format=%(refname)%00%(objectname)',
    'refs/heads',
    'refs/remotes',
  ]);
}

/**
 * Whether a commit is an ancestor of (or equal to) another commit or the main line (Git's
 * `merge-base --is-ancestor`): exit code 0 is yes, 1 is no; anything else (an unknown commit) is no
 * answer, `null`.
 */
export async function isAncestor(
  repository: string,
  commit: string,
  of: string,
): Promise<boolean | null> {
  checked(fullId.test(commit) && (fullId.test(of) || refName.test(of)));
  try {
    await run(repository, 'is-ancestor', ['merge-base', '--is-ancestor', commit, of]);
    return true;
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return error.exitCode === 1 ? false : null;
  }
}

/** Those of the commits that the repository holds. */
export async function knownCommits(
  repository: string,
  commits: readonly string[],
): Promise<ReadonlySet<string>> {
  checked(commits.every((commit) => fullId.test(commit)));
  const known = new Set<string>();
  // Parts keep the command line below the system's limit.
  for (let start = 0; start < commits.length; start += 400) {
    const part = commits.slice(start, start + 400);
    const args = ['rev-list', '--no-walk', '--ignore-missing', ...part, '--'];
    for (const commit of (await run(repository, 'known-commits', args)).split('\n'))
      if (fullId.test(commit)) known.add(commit);
  }
  return known;
}

/**
 * The blob of a file at the top of the tree for each commit, in the order of the commits; `null`
 * where Git has no such commit or file. One call answers for all of them.
 */
export async function blobsAt(
  repository: string,
  commits: readonly string[],
  file: string,
): Promise<readonly (string | null)[]> {
  checked(
    commits.every((commit) => fullId.test(commit)) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(file),
  );
  if (commits.length === 0) return [];
  const args = ['cat-file', '--batch-check=%(objecttype) %(objectname)'];
  const input = commits.map((commit) => `${commit}:${file}\n`).join('');
  const answers = (await run(repository, 'blobs-at', args, 0, 'git', input)).split('\n');
  return commits.map((_, index) => /^blob ([0-9a-f]+)$/u.exec(answers[index] ?? '')?.[1] ?? null);
}

/**
 * Every commit reachable from the tips and not from the main line (or from one of its commits),
 * with its tree and committer time.
 */
export function commitsOffMain(repository: string, tips: readonly string[], main: string) {
  checked(
    tips.length > 0 &&
      tips.every((tip) => fullId.test(tip)) &&
      (refName.test(main) || fullId.test(main)),
  );
  return run(repository, 'commits-off-main', [
    'log',
    '--format=%H%x00%T%x00%cI',
    ...tips,
    '--not',
    main,
    '--',
  ]);
}

/**
 * Every worktree of the repository in Git's porcelain form with NUL-terminated fields (`-z`), so a
 * folder name is never quoted or split, whatever characters it holds.
 */
export function worktrees(repository: string): Promise<string> {
  return run(repository, 'worktrees', ['worktree', 'list', '--porcelain', '-z']);
}

/** Every file of a commit's tree: mode, type, object id and path, NUL-separated. */
export function treeFiles(repository: string, commit: string, timeout?: number): Promise<string> {
  checked(fullId.test(commit));
  return run(repository, 'tree-files', ['ls-tree', '-r', '-z', '--full-tree', commit], timeout);
}

/**
 * The entries of a local record store's tip tree (mode, type, object id, name), one per line; an
 * absent store is a read failure the caller treats as no records.
 */
export function recordStore(repository: string, ref: string): Promise<string> {
  checked(storeRef.test(ref));
  return run(repository, 'record-store', ['ls-tree', '--full-tree', ref, '--']);
}

/** The bytes of one blob of a record store, as UTF-8 text. */
export function recordBlob(repository: string, blob: string): Promise<string> {
  checked(fullId.test(blob));
  return run(repository, 'record-blob', ['cat-file', 'blob', blob]);
}

// Only called with a tip validated by the store reader. Walk that immutable snapshot,
// even when the ref has moved since.
export function recordAdditions(repository: string, git: string, tip: string) {
  checked(isAbsolute(git) && fullId.test(tip));
  return additions(repository, tip, git);
}

/** When each record of a local store was added, by its digest. */
export function recordTimes(repository: string, ref: string) {
  checked(storeRef.test(ref));
  return additions(repository, ref);
}

// Digest names cannot contain a line break.
async function additions(repository: string, tip: string, git?: string) {
  const listing = await run(
    repository,
    'record-additions',
    [
      'log',
      '--root',
      '--reverse',
      '--first-parent',
      '--no-renames',
      '--diff-filter=A',
      '--no-color',
      '--no-show-signature',
      '--no-ext-diff',
      '--no-textconv',
      '--no-notes',
      '--format=@%ct',
      '--name-only',
      tip,
      '--',
    ],
    10000,
    git,
  );
  const times = new Map<string, string>();
  let at: string | undefined;
  for (const line of listing.split('\n')) {
    if (!line) continue;
    if (line.startsWith('@')) {
      const date = new Date(Number(line.slice(1)) * 1000);
      at =
        /^@[0-9]+$/u.test(line) && Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999
          ? date.toISOString()
          : undefined;
    } else if (at && /^[a-f0-9]{64}$/u.test(line) && !times.has(line)) times.set(line, at);
  }
  return times;
}
