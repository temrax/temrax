// Read-only questions to Git, the authority on what was merged, which branch a worktree had
// checked out and what a commit's tree holds. Every command line is built here from an allow-list
// of read-only forms; nothing writes a ref, an object, the index or a working tree, and nothing
// talks to a remote.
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
  'reflog',
  'branch-refs',
  'refs-containing',
  'on-main-line',
  'trees-off-main',
  'file-at',
  'worktrees',
  'current-branch',
  'tree-files',
]);

export const fullId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
export const refName = /^refs\/(?:heads|remotes)\/[A-Za-z0-9._/-]{1,240}$/u;
export const repositoryPath = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,240}$/u;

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

function run(folder: string, form: string, args: readonly string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd: folder,
        env: environment(),
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else reject(new GitReadFailure(form, typeof error.code === 'number' ? error.code : null));
      },
    );
  });
}

function checked(condition: boolean): void {
  if (!condition) throw new TypeError('Git read argument not allowed');
}

/** Commits of the main line, oldest first: id, tree, committer time, subject. */
export function firstParentLog(repository: string, main: string): Promise<string> {
  checked(refName.test(main));
  return run(repository, 'first-parent-log', [
    'log',
    '--first-parent',
    '--reverse',
    '--no-show-signature',
    '--format=%H%x00%T%x00%cI%x00%s',
    main,
    '--',
  ]);
}

/** The reflog of a worktree's `HEAD`, newest first: selector with Unix time, then the subject. */
export function reflog(worktree: string): Promise<string> {
  return run(worktree, 'reflog', [
    'log',
    '--walk-reflogs',
    '--date=unix',
    '--format=%gd%x00%gs',
    'HEAD',
    '--',
  ]);
}

/** Local and remote-tracking branches with their tip commit. */
export function branchRefs(repository: string): Promise<string> {
  return run(repository, 'branch-refs', [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)',
    'refs/heads',
    'refs/remotes',
  ]);
}

/** Local and remote-tracking branches whose history contains the commit. */
export function refsContaining(repository: string, commit: string): Promise<string> {
  checked(fullId.test(commit));
  return run(repository, 'refs-containing', [
    'for-each-ref',
    `--contains=${commit}`,
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
  ]);
}

/**
 * Whether the main line already contains the commit (Git's `merge-base --is-ancestor`): exit code 0
 * is yes, 1 is no; anything else (an unknown commit) is no answer, `null`.
 */
export async function onMainLine(
  repository: string,
  commit: string,
  main: string,
): Promise<boolean | null> {
  checked(fullId.test(commit) && refName.test(main));
  try {
    await run(repository, 'on-main-line', ['merge-base', '--is-ancestor', commit, main]);
    return true;
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return error.exitCode === 1 ? false : null;
  }
}

/** The trees of every commit reachable from the tips and not from the main line. */
export function treesOffMain(repository: string, tips: readonly string[], main: string) {
  checked(tips.length > 0 && tips.every((tip) => fullId.test(tip)) && refName.test(main));
  return run(repository, 'trees-off-main', ['log', '--format=%T', ...tips, '--not', main, '--']);
}

/** The text of the file at `<commit>:<path>`, or `null` when the commit has no such file. */
export async function fileAt(repository: string, commit: string, path: string) {
  checked(fullId.test(commit) && repositoryPath.test(path));
  try {
    return await run(repository, 'file-at', ['cat-file', 'blob', `${commit}:${path}`]);
  } catch (error) {
    if (error instanceof GitReadFailure) return null;
    throw error;
  }
}

/** Every worktree of the repository in Git's porcelain form. */
export function worktrees(repository: string): Promise<string> {
  return run(repository, 'worktrees', ['worktree', 'list', '--porcelain']);
}

/** The branch a worktree has checked out, or an empty answer when its `HEAD` is detached. */
export async function currentBranch(worktree: string): Promise<string | null> {
  try {
    return (await run(worktree, 'current-branch', ['symbolic-ref', '--quiet', 'HEAD'])).trim();
  } catch (error) {
    if (error instanceof GitReadFailure) return null;
    throw error;
  }
}

/** Every file of a commit's tree: mode, type, object id and path, NUL-separated. */
export function treeFiles(repository: string, commit: string): Promise<string> {
  checked(fullId.test(commit));
  return run(repository, 'tree-files', ['ls-tree', '-r', '-z', '--full-tree', commit]);
}
