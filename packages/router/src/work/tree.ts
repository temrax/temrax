import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { RouterRefusal } from '../refusal.ts';
import { withoutCurrentDirectoryExecutables } from './environment.ts';

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const HOOKS = ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push'];
export const PROJECT_FILES = [
  '.codex',
  '.agents',
  'AGENTS.md',
  'AGENTS.override.md',
  'GEMINI.md',
  '.gemini',
  '.agent',
  '_agents',
  '_agent',
] as const;
const PROJECT_PATHS = PROJECT_FILES.map((name) => ':(icase,literal)' + name);

export interface WorkTree {
  readonly repository: string;
  readonly common: string;
  readonly worktree: string;
  readonly base: string;
  readonly git: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly deadline: number;
  readonly signal?: AbortSignal;
}

// Resolve this before even the base configuration read. A link from the tree
// to a trusted executable must not be looked up again after the worker runs.
export function workGitExecutable(tree: string, executable: string): string {
  try {
    const path = realpathSync.native(executable);
    const part = relative(realpathSync.native(tree), path);
    if (
      isAbsolute(executable) &&
      (isAbsolute(part) || part === '..' || part.startsWith('..' + sep))
    )
      return path;
  } catch {
    // A missing executable cannot establish a trusted path either.
  }
  throw new RouterRefusal('invalid_request', 'the Git executable must be outside the worker tree');
}

function sameFolder(left: string, right: string): boolean {
  const a = statSync(left, { bigint: true, throwIfNoEntry: false });
  const b = statSync(right, { bigint: true, throwIfNoEntry: false });
  return !!a?.isDirectory() && !!b?.isDirectory() && a.dev === b.dev && a.ino === b.ino;
}

function checkHooks(expected: string, paths: readonly string[]): void {
  try {
    if (
      !lstatSync(expected).isDirectory() ||
      paths.length < 2 ||
      !paths.every((path) => isAbsolute(path) && sameFolder(expected, path))
    )
      throw new Error();
    for (const name of HOOKS) {
      const entry = join(expected, name);
      if (!lstatSync(entry).isFile()) throw new Error();
      accessSync(entry, constants.X_OK);
    }
  } catch {
    throw new RouterRefusal('hooks_invalid', 'the main checkout hooks are required');
  }
}

interface Checkpoint {
  readonly common: string;
  readonly head: string;
  readonly branch: string;
  readonly hooks: string;
}

export interface TreeResult {
  readonly head: string;
  readonly clean: boolean;
  readonly cause: 'commit_refused' | 'worktree_changed' | 'worktree_dirty' | null;
  readonly findings: readonly string[];
}

// A graft file that can never exist: `info/grafts` of the repository gives no commit other parents.
const noGrafts = join(import.meta.filename, 'no-grafts');

export function workGitEnvironment(environment: Readonly<Record<string, string>>) {
  return withoutCurrentDirectoryExecutables({
    ...Object.fromEntries(Object.entries(environment).filter(([key]) => !/^GIT_/iu.test(key))),
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGrafts,
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
  });
}

export function workGit(
  input: WorkTree,
  directory: string,
  client: 'codex' | 'antigravity' = 'codex',
) {
  const execute = nativeExecution(join(directory, 'git'));
  const tree = input.worktree;
  // The same reduced environment for admission and commit. No inherited Git override
  // may redirect the index, replace the history or select a different hook.
  const env = workGitEnvironment(input.environment);
  async function git(cwd: string, ...args: string[]) {
    return run(input, cwd, args);
  }

  async function run(controls: Pick<WorkTree, 'deadline' | 'signal'>, cwd: string, args: string[]) {
    const result = await execute({
      executable: input.git,
      cwd,
      env,
      args: ['-c', 'core.fsmonitor=false', ...args],
      input: '',
      deadline: controls.deadline,
      signal: controls.signal,
    });
    if (!result.confirmedEnd) throw new UnconfirmedEnd();
    if (result.aborted || result.expired)
      throw new RouterRefusal(result.aborted ? 'aborted' : 'deadline', 'Git inspection stopped');
    if (!result.started || result.code === null)
      throw new RouterRefusal('worktree_invalid', 'Git inspection stopped');
    return result;
  }

  async function required(cwd: string, ...args: string[]): Promise<string> {
    const result = await git(cwd, ...args);
    if (result.code !== 0) throw new RouterRefusal('worktree_invalid', 'Git inspection failed');
    return result.stdout.replace(/\r?\n$/u, '');
  }

  async function checkProjectDiff(...revisions: string[]) {
    const result = await git(
      tree,
      'diff',
      '--quiet',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      ...revisions,
      input.base,
      '--',
      ...PROJECT_PATHS,
    );
    if (result.code !== 0)
      throw new RouterRefusal(
        'project_files_changed',
        'the worker project files must match the base',
      );
  }

  // Look for ignored files too. A literal profile entry cannot cover every spelling
  // or prevent creation of an absent instruction file.
  async function checkProjectFiles() {
    const entries = await required(
      tree,
      '-c',
      'core.ignoreCase=false',
      'ls-files',
      '-v',
      '--stage',
      '--cached',
      '--others',
      '-z',
      '--',
      ...PROJECT_PATHS,
    );
    const regular = entries
      .split('\0')
      .every((line) => !line || /^H 100(?:644|755) [0-9a-f]+ 0\t/u.test(line));
    if (!regular)
      throw new RouterRefusal('project_files_changed', 'unexpected worker project files');
    // A restored working copy can hide a different index or branch.
    await checkProjectDiff('HEAD');
    await checkProjectDiff('--cached');
    await checkProjectDiff();
  }

  async function inspect(): Promise<Checkpoint> {
    const list = await required(input.repository, 'worktree', 'list', '--porcelain', '-z');
    const records = list
      .split('\0\0')
      .filter(Boolean)
      .map((record) => record.split('\0'));
    const main = records[0]?.[0]?.slice('worktree '.length);
    const invalid = () =>
      new RouterRefusal('worktree_invalid', 'a registered linked worktree is required');
    if (!main || records[0]?.includes('bare') || sameFolder(main, tree)) throw invalid();
    const record = records
      .slice(1)
      .find(
        ([line]) =>
          line?.startsWith('worktree ') && sameFolder(line.slice('worktree '.length), tree),
      );
    if (!record || record.some((line) => line.startsWith('prunable'))) throw invalid();
    const common = await required(
      input.repository,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    );
    const facts = await required(
      tree,
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--show-toplevel',
      '--git-dir',
      '--git-path',
      'hooks',
      'HEAD',
    );
    const [shared, root, admin, effective, head, ...extra] = facts.split(/\r?\n/u);
    if (
      !shared ||
      !root ||
      !admin ||
      !effective ||
      !head ||
      extra.length ||
      !sameFolder(shared, common) ||
      !sameFolder(common, input.common) ||
      !sameFolder(tree, root) ||
      !sameFolder(dirname(admin), join(common, 'worktrees')) ||
      !COMMIT.test(head) ||
      !record.includes('HEAD ' + head)
    )
      throw invalid();
    const branch = await git(tree, 'symbolic-ref', '-q', 'HEAD');
    const ref = branch.stdout.replace(/\r?\n$/u, '');
    if (
      branch.code !== 0 ||
      !ref.startsWith('refs/heads/' + client + '/') ||
      !record.includes('branch ' + ref)
    )
      throw new RouterRefusal('branch_invalid', 'the branch must belong to the writing client');
    if (
      !COMMIT.test(input.base) ||
      input.base.length !== head.length ||
      lstatSync(join(common, 'info', 'grafts'), { throwIfNoEntry: false }) ||
      (await git(tree, 'cat-file', '-t', input.base)).stdout.trim() !== 'commit' ||
      (await git(tree, 'merge-base', '--is-ancestor', input.base, head)).code !== 0
    )
      throw new RouterRefusal(
        'base_unrelated',
        'the base must be an ancestor of the worktree head',
      );
    const hooks = join(main, '.githooks');
    const configured = await git(
      tree,
      'config',
      '--includes',
      '--type=path',
      '-z',
      '--get-all',
      'core.hooksPath',
    );
    const values = configured.code === 0 ? configured.stdout.split('\0').slice(0, -1) : [];
    checkHooks(hooks, [effective, ...values]);
    await checkProjectFiles();
    return { head, branch: ref, hooks, common };
  }

  async function status(): Promise<{ head: string; clean: boolean }> {
    // A stopped worker's signal cannot also cancel the final observation of its
    // partial state. Only this bounded, read-only inspection runs after a stop.
    const result = await run({ deadline: Date.now() + 15_000 }, tree, [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '--branch',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ]);
    const lines = result.stdout.split('\0');
    const head = lines[0]?.match(/^# branch\.oid ([0-9a-f]+)$/u)?.[1];
    if (result.code !== 0 || !head || !COMMIT.test(head) || lines.pop() !== '')
      throw new RouterRefusal('worktree_invalid', 'invalid worktree status');
    return { head, clean: lines.every((line) => line.startsWith('# ')) };
  }

  async function commit(start: Checkpoint, delivery: string): Promise<TreeResult> {
    const now = await inspect();
    if (now.head !== start.head || now.branch !== start.branch || now.hooks !== start.hooks)
      return { ...(await status()), cause: 'worktree_changed', findings: [] };
    const stage = await git(tree, 'add', '--all', '--', '.');
    let failure = stage.code === 0 ? null : stage;
    if (!failure) {
      const diff = await git(tree, 'diff', '--cached', '--quiet', '--no-ext-diff', '--');
      if (diff.code === 1) {
        await checkProjectDiff('--cached');
        const saved = await git(
          tree,
          '-c',
          'core.hooksPath=' + start.hooks,
          'commit',
          '-m',
          delivery + ' Save worker changes',
        );
        if (saved.code !== 0) failure = saved;
      } else if (diff.code !== 0) failure = diff;
    }
    const actual = await status();
    const findings =
      failure?.stderr.split(/\r?\n/u).filter((line) => line.startsWith('temrax-hook:')) ?? [];
    return {
      ...actual,
      findings,
      cause: failure ? 'commit_refused' : actual.clean ? null : 'worktree_dirty',
    };
  }

  return { inspect, status, commit };
}
