// Read-only questions to Git, the authority on what was merged, which branch a worktree had
// checked out and what a commit's tree holds. Every command line is built here from an allow-list
// of read-only forms; nothing writes a ref, an object of the repository, the index or a working tree,
// and nothing talks to a remote.
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { observerProgram } from './git-program.ts';

export class GitReadFailure extends Error {
  readonly code = 'git_read_failed';
  readonly form: string;
  /** Git's exit code, or `null` when Git did not exit by itself (not found, killed). */
  readonly exitCode: number | null;
  /** `true` when Git was killed because the caller's time limit expired. */
  readonly timedOut: boolean;

  constructor(form: string, exitCode: number | null, timedOut = false) {
    super(`git_read_failed: ${form}`);
    this.name = 'GitReadFailure';
    this.form = form;
    this.exitCode = exitCode;
    this.timedOut = timedOut;
  }
}

/** The read-only forms, by name; each builds its own argv from checked parts. */
export const gitReadForms: ReadonlySet<string> = new Set([
  'branch-tips',
  'first-parent-log',
  'main-log',
  'off-main-graph',
  'range-graph',
  'process-history',
  'reflog',
  'refs-containing',
  'is-ancestor',
  'commits-off-main',
  'worktrees',
  'tree-files',
  'record-store',
  'record-blob',
  'record-blobs',
  'record-additions',
  'known-commits',
  'origin-default',
  'commit-times',
  'changed-files',
  'merged-trees',
  'pull-heads',
  'blobs-at',
  'origin',
  'checked-out',
  'common-folder',
  'page-main',
  'result-names',
]);

export const fullId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
export const refName = /^refs\/(?:heads|remotes\/[A-Za-z0-9._-]+)\/[A-Za-z0-9._/-]{1,255}$/u;
// The local record stores of governance (`refs/temrax/decisions` and its siblings).
const storeRef = /^refs\/temrax\/[a-z]+(?:-[a-z]+)*$/u;

// A graft file that can never exist: `info/grafts` of the repository gives no commit other parents.
const noGrafts = join(import.meta.filename, 'no-grafts');

function environment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGrafts,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

function isGitPath(git: string): boolean {
  return (
    !git.includes('\0') &&
    isAbsolute(git) &&
    (process.platform !== 'win32' || parse(git).root.length > 1)
  );
}

/** The one place that starts Git here. No program of the project itself is ever taken for it. */
function runBuffer(
  folder: string,
  form: string,
  args: readonly string[],
  timeout = 0,
  git?: string,
  input?: string,
  places: Readonly<Record<string, string>> = {},
) {
  if (git !== undefined) checked(isGitPath(git));
  return new Promise<Buffer>((resolve, reject) => {
    const program = git ?? observerProgram(folder, 'git');
    if (!program) throw new GitReadFailure(form, null);
    const child = childProcess.execFile(
      program,
      [
        // No project hooks, file watcher or signature helper during a read.
        ...[
          'protocol.allow=never',
          `core.hooksPath=${join(import.meta.filename, 'hooks')}`,
          'core.fsmonitor=false',
          'log.showSignature=false',
        ].flatMap((setting) => ['-c', setting]),
        ...args,
      ],
      {
        cwd: folder,
        env: { ...environment(), ...places },
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 256 * 1024 * 1024,
        timeout,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else
          reject(
            new GitReadFailure(
              form,
              typeof error.code === 'number' ? error.code : null,
              Boolean(
                error.killed && timeout > 0 && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              ),
            ),
          );
      },
    );
    if (input === undefined) return;
    // A Git that ends early closes its input. Its exit code says what happened.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

const run = (...call: Parameters<typeof runBuffer>) =>
  runBuffer(...call).then((answer) => answer.toString('utf8'));

function checked(condition: boolean): void {
  if (!condition) throw new TypeError('Git read argument not allowed');
}

const GITHUB = 'github.com';
/** A read of the project's own settings is quick, and a paid job never waits long for it. */
const SETTINGS_MS = 10_000;

/**
 * The path of an address whose host is exactly GitHub. The parser decides what the host is, and an
 * address that it reads as another text than the one written (a backslash, a tab, a `..` or an
 * encoded part) is none: Git could reach another host with it.
 */
function githubPath(address: string): string | null {
  const short = /^git@github\.com:([^/].*)$/iu.exec(address);
  if (short) return short[1]!;
  if (!URL.canParse(address)) return null;
  const { protocol, host, username, password, pathname } = new URL(address);
  const git = protocol === 'ssh:' && username === 'git' && password === '';
  if (host.toLowerCase() !== GITHUB || !(protocol === 'https:' || git)) return null;
  if (!address.endsWith(pathname)) return null;
  const authority = address.slice(protocol.length + 2, -pathname.length).split('@');
  return authority.length < 3 && authority.at(-1)?.toLowerCase() === GITHUB
    ? pathname.slice(1)
    : null;
}

/** The address of the project's only origin. It can hold a password, so no caller hands it on. */
async function onlyOrigin(repository: string, git?: string): Promise<string | null> {
  const args = ['config', '--null', '--get-all', 'remote.origin.url'];
  const answer = await run(repository, 'origin', args, SETTINGS_MS, git).catch(() => '');
  const [address, ...others] = answer.split('\0');
  return address && others.join('') === '' ? address : null;
}

/** A display name and a comparison key, without the login or any transport options. */
export interface HostedProject {
  readonly host: string;
  readonly port: string | null;
  readonly path: string;
}

/** Git's scp notation and network URLs. Do not turn local paths into project names. */
export function hostedProject(address: string): HostedProject | null {
  if (!address || address.startsWith('-') || /[\x00-\x1f\x7f\s\\]/u.test(address)) return null;
  const scp = /^(?:[^@/:\s]+@)?([\w.-]+|\[[\da-f:]+\]):(?!\/\/)(.+)$/iu.exec(address);
  const url =
    /^(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?([\w.-]+|\[[\da-f:]+\])(?::(\d{1,5}))?\/(.+)$/iu.exec(
      address,
    );
  if (!url && (!scp || isAbsolute(address) || /^[a-z]:/iu.test(address))) return null;
  const host = (url?.[1] ?? scp![1]!).toLowerCase();
  if (
    !host ||
    host.startsWith('-') ||
    (!url && !host.startsWith('[') && !/^[a-z0-9][a-z0-9._-]{0,251}[a-z0-9]$/iu.test(host))
  )
    return null;
  const port = url?.[2] ?? null;
  const rawPath = url ? url[3]! : scp![2]!.startsWith('/') ? scp![2]!.slice(1) : scp![2]!;
  if (rawPath.startsWith('/') || rawPath.includes('//')) return null;
  const path = rawPath.replace(/\/$/u, '').replace(/\.git$/u, '');
  if (
    !path ||
    path
      .split('/')
      .some(
        (part) =>
          !/^[\p{L}\p{N}_.~-]+$/u.test(part) ||
          part === '.' ||
          part === '..' ||
          part.startsWith('-'),
      )
  )
    return null;
  return { host, port, path };
}

function githubNameOf(address: string | null): string | null {
  const path = address === null ? null : githubPath(address);
  const name =
    path && /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/u.exec(path)?.[1];
  return name && !/\/\.{1,2}$/u.test(name) ? name : null;
}

function hostedOriginOf(address: string | null): HostedProject | null {
  const project = address && hostedProject(address);
  return project && (project.host !== GITHUB || project.port !== null) ? project : null;
}

/** Hosted non-GitHub project including optional port and case-sensitive nested path. */
export async function hostedOrigin(
  repository: string,
  git?: string,
): Promise<HostedProject | null> {
  return hostedOriginOf(await onlyOrigin(repository, git));
}

/** Reads `remote.origin.url` once to classify either a GitHub name or another hosted project. */
export async function originProject(
  repository: string,
  git?: string,
): Promise<{ readonly github: string | null; readonly hosted: HostedProject | null }> {
  const address = await onlyOrigin(repository, git);
  const github = githubNameOf(address);
  return { github, hosted: github === null ? hostedOriginOf(address) : null };
}

const HOST = /^(?=.{4,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u;
// A name from the SSH settings can have a dot too, such as `github.com-work` for a second account.
const ALIAS = /^github\.(?:com.*|[^.]+)$|\.(?!xn--)[a-z0-9-]*[0-9-][a-z0-9-]*$/u;

/**
 * The server of the project's only origin and the path there, when it is another one than GitHub's.
 * `null` for everything else, such as a folder, a short name from the SSH settings or no origin.
 */
export async function otherOrigin(
  repository: string,
  git?: string,
): Promise<{ readonly host: string; readonly path: string } | null> {
  const address = await onlyOrigin(repository, git);
  if (address === null) return null;
  const short = /^(?:[^@:/\s]+@)?([^@:/\s]+):(?!\/\/)(.+)$/u.exec(address);
  const url = !short && URL.canParse(address) ? new URL(address) : null;
  const named = short
    ? { host: short[1]!, path: short[2]! }
    : url && ['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)
      ? { host: url.hostname, path: url.pathname }
      : null;
  const host = named?.host.toLowerCase() ?? '';
  if (!HOST.test(host) || host === GITHUB || host.endsWith(`.${GITHUB}`)) return null;
  if ((short || url?.protocol === 'ssh:') && ALIAS.test(host)) return null;
  return { host, path: named!.path.replace(/^\//u, '').replace(/(?:\.git)?\/?$/u, '') };
}

/** `owner/name` when the project's only origin is on GitHub. Nothing else of the address is kept. */
export async function githubOrigin(repository: string, git?: string): Promise<string | null> {
  return githubNameOf(await onlyOrigin(repository, git));
}

/** The Git folder that all worktrees of the project share. */
export async function commonGitFolder(repository: string, git?: string): Promise<string> {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  return (await run(repository, 'common-folder', args, SETTINGS_MS, git)).replace(/\r?\n$/u, '');
}

/** A live session watches shared refs and this checkout's own HEAD. Only the files
 * backend can establish a journal position from loose and packed refs. */
export async function liveGitFolders(repository: string, git?: string) {
  const args = [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
    '--git-dir',
    '--show-ref-format',
  ];
  const answer = await run(repository, 'common-folder', args, SETTINGS_MS, git);
  const [common, local, format, extra] = answer.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (!common || !local || !isAbsolute(common) || !isAbsolute(local) || extra !== undefined)
    throw new GitReadFailure('common-folder', null);
  // Git versions predating reftable echo an unrecognised rev-parse option.
  const files = format === 'files' || format === '--show-ref-format';
  return { common: resolve(common), local: resolve(local), files };
}

/** The page's Git availability check can also rule out a plan, but only for this exact tip. */
export async function mainWithoutPlan(
  repository: string,
  git: string,
  main: string,
): Promise<string | undefined> {
  checked(refName.test(main));
  const args = ['rev-parse', '--revs-only', main, `${main}:docs/plan/`];
  const answer = (await run(repository, 'page-main', args, SETTINGS_MS, git)).trim();
  // With a plan Git also prints its tree. A missing ref gives no answer.
  return fullId.test(answer) ? answer : undefined;
}

/** The commit a checkout stands on. The caller names Git, so no file of the checkout is run. */
export async function checkedOutCommit(
  checkout: string,
  git: string,
  timeout = SETTINGS_MS,
): Promise<string | null> {
  checked(isGitPath(git));
  const args = ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'];
  const head = await run(checkout, 'checked-out', args, timeout, git).catch(() => '');
  return fullId.test(head.trim()) ? head.trim() : null;
}

/** The common Git folder and checked-out commit in one Git call, or `null` when HEAD is unborn. */
export async function checkedOutPlace(
  checkout: string,
  git: string,
  timeout = SETTINGS_MS,
): Promise<{ readonly commonDir: string; readonly head: string } | null> {
  checked(isGitPath(git));
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir', 'HEAD^{commit}'];
  const answer = await run(checkout, 'checked-out', args, timeout, git).catch(() => '');
  const lines = answer.replace(/\r?\n$/u, '').split(/\r?\n/u);
  const [commonDir, head] = lines;
  if (lines.length !== 2 || !commonDir || !isAbsolute(commonDir) || !head || !fullId.test(head))
    return null;
  return { commonDir, head };
}

const COMMIT_LINE = ['--no-show-signature', '--format=%H%x00%T%x00%cI%x00%s%x00%P'];

/**
 * The commits of a line, oldest first: id, tree, committer time, subject, parents. The line is the main
 * line, or the one from `since` to a commit.
 */
export function firstParentLog(repository: string, line: string, since?: string): Promise<string> {
  checked(since === undefined ? refName.test(line) : fullId.test(line) && fullId.test(since));
  return run(repository, 'first-parent-log', [
    ...['log', '--first-parent', '--reverse', ...COMMIT_LINE, line],
    ...(since === undefined ? [] : ['--not', since]),
    '--',
  ]);
}

/** Every commit that the main line holds, in the same form. */
export function mainLog(repository: string, main: string): Promise<string> {
  checked(refName.test(main) || fullId.test(main));
  return run(repository, 'main-log', ['log', ...COMMIT_LINE, main, '--']);
}

/** The names of the results that commits of the main line name, from its newest such commits. */
export async function resultNamesOnMain(repository: string, main: string): Promise<Set<string>> {
  checked(refName.test(main));
  const messages = await run(
    repository,
    'result-names',
    [
      ...['log', '--max-count=200', '--format=%B', '--basic-regexp', '--regexp-ignore-case'],
      ...['--grep=^[-* ]*criterion [a-z]', main, '--'],
    ],
    SETTINGS_MS,
  );
  // A line that asks for a result has its expected value behind `=>`; `Criterion none:` has none.
  const line = /^\s*(?:[-*]\s+)?Criterion ([a-z][a-z0-9_-]{0,63})(?: in [^:\n]+)?:.* => /gmu;
  return new Set(Array.from(messages.matchAll(line), (found) => found[1]!));
}

const LAST_SECOND = 253_402_300_799;
/**
 * A commit's time in UTC from the seconds that Git gives. Its text form holds the offset as somebody
 * wrote it, and an offset such as +051800 makes that no time at all. Without a usable number the
 * commit counts as the oldest there is.
 */
export function commitTime(seconds: string | undefined): string {
  const unix = /^[0-9]{1,12}$/u.test(seconds ?? '') ? Number(seconds) : 0;
  return new Date((unix > LAST_SECOND ? 0 : unix) * 1000).toISOString();
}

export interface CommitNode {
  readonly commit: string;
  readonly tree: string;
  readonly committedAt: string;
  readonly parents: readonly string[];
}

/**
 * Every commit reachable from `tips` and not from `main`, with its tree, committer time and
 * parents, in one `--stdin` read. A known tip absent from the returned map is an ancestor of
 * `main`.
 */
export async function offMainGraph(
  repository: string,
  tips: readonly string[],
  main: string,
): Promise<ReadonlyMap<string, CommitNode>> {
  checked(tips.every((tip) => fullId.test(tip)) && (refName.test(main) || fullId.test(main)));
  const nodes = new Map<string, CommitNode>();
  if (tips.length === 0) return nodes;
  const out = await run(
    repository,
    'off-main-graph',
    ['rev-list', '--parents', '--format=%H%x00%T%x00%ct%x00%P', '--stdin', '--'],
    0,
    undefined,
    `${tips.join('\n')}\n^${main}\n`,
  );
  for (const line of out.split('\n')) {
    if (!line.includes('\0')) continue;
    const [commit, tree, seconds, parentsText] = line.split('\0');
    if (!commit || !tree || !fullId.test(commit) || !fullId.test(tree)) continue;
    if (nodes.has(commit)) continue;
    const parents = (parentsText ?? '').split(' ').filter((parent) => fullId.test(parent));
    nodes.set(commit, { commit, tree, committedAt: commitTime(seconds), parents });
  }
  return nodes;
}

/**
 * Parent lists for commits reachable from `tip` and not from `exclude`, in one `--stdin` call.
 * Used for in-memory ancestry checks over a merge window or main line without spawning
 * `git merge-base` per commit. Every commit stands before its parents, whatever their clocks say.
 */
export async function rangeGraph(
  repository: string,
  tip: string,
  exclude: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  checked((fullId.test(tip) || refName.test(tip)) && exclude.every((id) => fullId.test(id)));
  const input = `${tip}\n${exclude.map((id) => `^${id}\n`).join('')}`;
  const out = await run(
    repository,
    'range-graph',
    ['rev-list', '--topo-order', '--parents', '--stdin', '--'],
    0,
    undefined,
    input,
  );
  const graph = new Map<string, readonly string[]>();
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [commit, ...parents] = line.split(' ');
    if (commit && fullId.test(commit))
      graph.set(
        commit,
        parents.filter((p) => fullId.test(p)),
      );
  }
  return graph;
}

/**
 * Lazy once-per-call reader of the complete main-line ancestor graph via `rangeGraph`. Returns
 * `null` when Git cannot read `main` so callers can fall back cleanly.
 */
export function mainGraphReader(repository: string, main: string) {
  let loaded = false;
  let graph: ReadonlyMap<string, readonly string[]> | null = null;
  return async () => {
    if (!loaded) {
      loaded = true;
      graph = await rangeGraph(repository, main, []).catch((error: unknown) => {
        if (error instanceof GitReadFailure) return null;
        throw error;
      });
    }
    return graph;
  };
}

/** Whether `ancestor` is reachable from `descendant` by following parent edges in `graph`. */
export function isDescendantInGraph(
  graph: ReadonlyMap<string, readonly string[]>,
  ancestor: string,
  descendant: string,
): boolean {
  if (ancestor === descendant) return true;
  if (!graph.has(descendant)) return false;
  const seen = new Set<string>([descendant]);
  const stack: string[] = [descendant];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const parents = graph.get(current);
    if (!parents) continue;
    for (const parent of parents) {
      if (parent === ancestor) return true;
      if (!seen.has(parent)) {
        seen.add(parent);
        if (graph.has(parent)) stack.push(parent);
      }
    }
  }
  return false;
}

/**
 * Counts lines by the commits alone. With an index Git takes an unchanged file of the working tree for
 * its blob, line endings of Windows included. The empty tree as the source of attributes (Git 2.41 and
 * newer) keeps a later `.gitattributes` from changing what counts.
 */
const commitsAlone = (commit: string) => ({
  GIT_INDEX_FILE: join(import.meta.dirname, 'no-index'),
  GIT_ATTR_SOURCE:
    commit.length === 64
      ? '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
      : '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
});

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
    undefined,
    undefined,
    commitsAlone(tip),
  );
}

/** Pairwise changes along an explicit landed line: each pair diffs `base` to `commit`. */
export function processPairs(
  repository: string,
  pairs: readonly { readonly base: string; readonly commit: string }[],
  timeout: number,
): Promise<string> {
  checked(pairs.every(({ base, commit }) => fullId.test(base) && fullId.test(commit)));
  if (pairs.length === 0) return Promise.resolve('');
  const input = pairs.map(({ base, commit }) => `${commit} ${base}\n`).join('');
  return run(
    repository,
    'process-history',
    [
      'diff-tree',
      '--stdin',
      '--always',
      '--no-show-signature',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--no-abbrev',
      '--no-color',
      '-r',
      '--raw',
      '--numstat',
      '-z',
      '--format=@%H',
    ],
    timeout,
    undefined,
    input,
    commitsAlone(pairs[0]!.commit),
  );
}

/**
 * The reflog of a worktree's `HEAD`, newest first: selector with Unix time, subject, and the commit
 * and tree `HEAD` moved to.
 */
export function reflog(worktree: string, timeout?: number, git?: string): Promise<string> {
  const format = '--format=%gd%x00%gs%x00%H%x00%T';
  const args = ['log', '--walk-reflogs', '--date=unix', format, 'HEAD', '--'];
  return run(worktree, 'reflog', args, timeout, git);
}

/** What a branch holds and held on this computer, by its own reflog. */
export interface BranchHistory {
  /** The commits `base` does not hold, amended and rebased ones included. */
  readonly commits: ReadonlySet<string>;
  /** Every commit the branch stood on, the one it began at included. */
  readonly tips: ReadonlySet<string>;
  /** When the reflog begins, in seconds since the epoch; `null` without one. */
  readonly since: number | null;
  /** `false` when the reflog was too long or could not be read, so that commits may be missing. */
  readonly isWhole: boolean;
}

// More entries than a branch of one change has, and few enough for one command line on Windows.
const BRANCH_ENTRIES = 400;

/** What Git did not answer. The caller says so, and does not go on as if nothing were there. */
const unread = (error: unknown): null => {
  if (error instanceof GitReadFailure) return null;
  throw error;
};

export async function branchHistory(
  repository: string,
  { branch, head, base }: { branch: string; head: string; base: string },
  git: string,
): Promise<BranchHistory> {
  checked(/^[^\s~^:?*[\\]+$/u.test(branch) && fullId.test(head) && fullId.test(base));
  const args = ['log', '--walk-reflogs', `--max-count=${BRANCH_ENTRIES + 1}`, '--date=unix'];
  // A branch without a reflog answers with nothing and is no failure.
  const log = await run(
    repository,
    'reflog',
    [...args, '--format=%H %gd', `refs/heads/${branch}`, '--'],
    0,
    git,
  ).catch(unread);
  const found = (log ?? '').split('\n').flatMap((line) => {
    const [, tip, at] = /^([0-9a-f]+) .*@\{([0-9]+)\}$/u.exec(line) ?? [];
    return tip === undefined ? [] : [{ tip, at: Number(at) }];
  });
  const entries = found.slice(0, BRANCH_ENTRIES);
  const tips = new Set([head, ...entries.map(({ tip }) => tip)]);
  const list = ['rev-list', '--ignore-missing', '--stdin', '--'];
  // Without the answer only the head is known to belong to the change.
  const commits = await run(
    repository,
    'commits-off-main',
    list,
    0,
    git,
    `${[...tips].join('\n')}\n^${base}\n`,
  ).catch(unread);
  return {
    commits: new Set((commits ?? head).split('\n').filter(Boolean)),
    tips,
    since: entries.at(-1)?.at ?? null,
    isWhole: log !== null && commits !== null && found.length === entries.length,
  };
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

/** Unique tip object ids of all local and remote-tracking branches, in one call. */
export async function branchTips(repository: string): Promise<readonly string[]> {
  const out = await run(repository, 'branch-tips', [
    'for-each-ref',
    '--format=%(objectname)',
    'refs/heads',
    'refs/remotes',
  ]);
  const tips = new Set<string>();
  for (const line of out.split('\n')) if (fullId.test(line)) tips.add(line);
  return [...tips];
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

/** Those of the commits that the repository holds, plus any commits whose presence could not be confirmed. */
export async function checkKnownCommits(
  repository: string,
  commits: readonly string[],
): Promise<{ readonly known: ReadonlySet<string>; readonly unchecked: ReadonlySet<string> }> {
  const unique = [...new Set(commits)];
  checked(unique.every((commit) => fullId.test(commit)));
  const known = new Set<string>();
  const unchecked = new Set<string>();
  if (unique.length === 0) return { known, unchecked };
  const args = ['rev-list', '--no-walk', '--ignore-missing', '--stdin', '--'];
  try {
    const out = await run(
      repository,
      'known-commits',
      args,
      0,
      undefined,
      `${unique.join('\n')}\n`,
    );
    for (const commit of out.split('\n')) if (fullId.test(commit)) known.add(commit);
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    for (const id of unique) {
      try {
        const out = await run(repository, 'known-commits', args, 0, undefined, `${id}\n`);
        for (const commit of out.split('\n')) if (fullId.test(commit)) known.add(commit);
      } catch (singleError) {
        if (!(singleError instanceof GitReadFailure)) throw singleError;
        unchecked.add(id);
      }
    }
  }
  return { known, unchecked };
}

/** Those of the commits that the repository holds. */
export async function knownCommits(
  repository: string,
  commits: readonly string[],
): Promise<ReadonlySet<string>> {
  return (await checkKnownCommits(repository, commits)).known;
}

/** The heads of pull requests that somebody fetched from GitHub, by their number. */
export async function pullHeads(repository: string): Promise<ReadonlyMap<number, string>> {
  const format = '--format=%(objecttype) %(objectname) %(refname)';
  const out = await run(repository, 'pull-heads', ['for-each-ref', format, 'refs/pull/']);
  return new Map(
    [
      ...out.matchAll(
        /^commit ([0-9a-f]{40}|[0-9a-f]{64}) refs\/pull\/([1-9][0-9]{0,8})\/head$/gmu,
      ),
    ].map(([, head, number]) => [Number.parseInt(number!, 10), head!]),
  );
}

export interface CommitTimes {
  /** By its author's clock. A rebase and a change of the commit keep it. */
  readonly written: string;
  /** When it was put where it stands. */
  readonly placed: string;
  /** Who wrote it when: the same for all forms that one commit had. */
  readonly form: string;
  /** The address of whoever put it there: for a button of GitHub not the person who pressed it. */
  readonly by: string;
}

/** When each commit was written, and when it was put where it stands. A rebase keeps the first one. */
export async function commitTimes(
  repository: string,
  commits: readonly string[],
): Promise<ReadonlyMap<string, CommitTimes>> {
  checked(commits.every((commit) => fullId.test(commit)));
  const times = new Map<string, CommitTimes>();
  if (commits.length === 0) return times;
  const args = [
    'rev-list',
    '--no-walk',
    '--format=%H%x00%at%x00%ct%x00%ae%x00%ce',
    '--stdin',
    '--',
  ];
  const out = await run(repository, 'commit-times', args, 0, undefined, `${commits.join('\n')}\n`);
  for (const line of out.split('\n')) {
    const [commit, written, placed, author, by] = line.split('\0');
    if (commit && placed !== undefined)
      times.set(commit, {
        ...{ written: commitTime(written), placed: commitTime(placed) },
        form: `${written} ${author}`,
        by: by ?? '',
      });
  }
  return times;
}

/**
 * The files that each commit changed, by the names Git writes. A merge commit has none of its own.
 * A commit with an entry in `since` is compared with that one instead of its parents.
 */
export async function changedFiles(
  repository: string,
  commits: readonly string[],
  since: ReadonlyMap<string, string> = new Map(),
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  checked([...commits, ...since.values()].every((commit) => fullId.test(commit)));
  const files = new Map(commits.map((commit) => [commit, new Set<string>()]));
  if (commits.length === 0) return files;
  // A renamed file counts with both names.
  const args = [
    'diff-tree',
    '--stdin',
    '--root',
    '-r',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
  ];
  const input = commits
    .map((commit) => `${commit} ${since.get(commit) ?? ''}`.trim() + '\n')
    .join('');
  const out = await run(repository, 'changed-files', args, 0, undefined, input);
  let own: Set<string> | undefined;
  for (const line of out.split('\n')) {
    // A commit's own line comes before its files. A file of such a name would only add doubt.
    if (files.has(line)) own = files.get(line);
    else if (line) own?.add(line);
  }
  return files;
}

/** Whether a part of the history was cut off. Then Git can find another merge base than in a whole clone. */
export async function isShallow(repository: string): Promise<boolean> {
  return existsSync(join(await commonGitFolder(repository), 'shallow'));
}

/**
 * The files that main would hold after a squash of each head onto a commit, as a tree id. `null`: the two
 * do not fit together. Git writes what it merges, so it gets a folder of its own for that. The repository
 * gets nothing. Git can set the time of an object file there to now when a merge gives the same object.
 */
export async function mergedTrees(
  repository: string,
  pairs: readonly { readonly onto: string; readonly head: string }[],
): Promise<readonly (string | null)[]> {
  checked(pairs.every(({ onto, head }) => fullId.test(onto) && fullId.test(head)));
  if (pairs.length === 0) return [];
  const objects = join(await commonGitFolder(repository), 'objects');
  const folder = mkdtempSync(join(tmpdir(), 'temrax-merged-'));
  try {
    const args = ['merge-tree', '--write-tree', '--no-messages', '--stdin'];
    const input = pairs.map(({ onto, head }) => `${onto} ${head}\n`).join('');
    const places = {
      GIT_OBJECT_DIRECTORY: folder,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    };
    const out = await run(repository, 'merged-trees', args, 0, undefined, input, places);
    // Each answer is a state, a tree and the files in conflict, and ends with an empty field.
    const answers = out.split('\0\0').slice(0, -1);
    if (answers.length !== pairs.length) throw new GitReadFailure('merged-trees', null);
    return answers.map((answer) => {
      const [clean, tree] = answer.split('\0');
      return clean === '1' && tree !== undefined && fullId.test(tree) ? tree : null;
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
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
  const answers = (await run(repository, 'blobs-at', args, 0, undefined, input)).split('\n');
  return commits.map((_, index) => /^blob ([0-9a-f]+)$/u.exec(answers[index] ?? '')?.[1] ?? null);
}

/**
 * Every commit reachable from the tips and not from the main line (or from one of its commits),
 * with its tree, its committer time and when its author wrote it.
 */
export function commitsOffMain(repository: string, tips: readonly string[], main: string) {
  checked(
    tips.length > 0 &&
      tips.every((tip) => fullId.test(tip)) &&
      (refName.test(main) || fullId.test(main)),
  );
  return run(
    repository,
    'commits-off-main',
    ['log', '--format=%H%x00%T%x00%ct%x00%at', '--stdin', '--'],
    0,
    undefined,
    `${tips.join('\n')}\n^${main}\n`,
  );
}

/**
 * Every worktree of the repository in Git's porcelain form with NUL-terminated fields (`-z`), so a
 * folder name is never quoted or split, whatever characters it holds.
 */
export function worktrees(repository: string): Promise<string> {
  return run(repository, 'worktrees', ['worktree', 'list', '--porcelain', '-z']);
}

/**
 * The remote-tracking ref of the default branch of `origin`, as a clone or `git remote set-head`
 * recorded it (`refs/remotes/origin/HEAD`), or `null` without such a record.
 */
export async function originDefault(repository: string): Promise<string | null> {
  try {
    const args = ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'];
    const ref = (await run(repository, 'origin-default', args)).trimEnd();
    return refName.test(ref) && ref.startsWith('refs/remotes/origin/') ? ref : null;
  } catch (error) {
    if (error instanceof GitReadFailure) return null;
    throw error;
  }
}

/** Every file of a commit's tree: mode, type, object id and path, NUL-separated. */
export function treeFiles(repository: string, commit: string, timeout?: number): Promise<string> {
  checked(fullId.test(commit));
  return run(repository, 'tree-files', ['ls-tree', '-r', '-z', '--full-tree', commit], timeout);
}

const BLOB_BATCH = 500;
const PLAN_FILE_BYTES = 1024 * 1024;
const PLAN_BYTES = 16 * 1024 * 1024;

/** A partial plan could make an ambiguous heading look unique. Check sizes before reading blobs. */
export async function readPlan(repository: string, commit: string): Promise<string[]> {
  checked(fullId.test(commit));
  const args = ['ls-tree', '-l', '-z', '--full-tree', commit, '--', 'docs/plan/'];
  const tree = await run(repository, 'tree-files', args, SETTINGS_MS);
  const blobs: string[] = [];
  let total = 0;
  for (const entry of tree.split('\0')) {
    const file = /^100(?:644|755) blob (\S+) +(\S+)\tdocs\/plan\/(?:PLAN|M[^/]*)\.md$/u.exec(entry);
    if (!file) continue;
    const size = Number(file[2]);
    total += size;
    if (!fullId.test(file[1]!) || !Number.isSafeInteger(size) || size < 0) return [];
    if (blobs.length >= BLOB_BATCH || size > PLAN_FILE_BYTES || total > PLAN_BYTES) return [];
    blobs.push(file[1]!);
  }
  const files = await recordBlobs(repository, blobs);
  return files.every((file) => file !== null) ? [...files] : [];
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

/**
 * The bytes of many blobs of a record store as UTF-8 text, in the order asked, using one batched
 * `git cat-file --batch` call. Missing or non-blob entries answer `null`.
 */
export async function recordBlobs(
  repository: string,
  blobs: readonly string[],
): Promise<readonly (string | null)[]> {
  checked(blobs.every((blob) => fullId.test(blob)));
  if (blobs.length === 0) return [];
  const results: (string | null)[] = [];
  for (let start = 0; start < blobs.length; start += BLOB_BATCH) {
    const part = blobs.slice(start, start + BLOB_BATCH);
    const input = part.map((blob) => `${blob}\n`).join('');
    const raw = await runBuffer(
      repository,
      'record-blobs',
      ['cat-file', '--batch'],
      0,
      undefined,
      input,
    );
    let offset = 0;
    for (const expected of part) {
      const nl = raw.indexOf(10, offset);
      if (nl === -1) throw new GitReadFailure('record-blobs', null);
      const header = raw.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      if (header === `${expected} missing` || header.endsWith(' missing')) {
        results.push(null);
        continue;
      }
      const parts = header.split(' ');
      const size = Number(parts[2]);
      if (
        parts.length !== 3 ||
        parts[0] !== expected ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        offset + size + 1 > raw.length
      )
        throw new GitReadFailure('record-blobs', null);
      const body = raw.subarray(offset, offset + size);
      offset += size + 1;
      results.push(parts[1] === 'blob' ? body.toString('utf8') : null);
    }
  }
  return results;
}

// Only called with a tip validated by the store reader. Walk that immutable snapshot,
// even when the ref has moved since.
export function recordAdditions(repository: string, git: string, tip: string) {
  checked(isGitPath(git) && fullId.test(tip));
  return additions(repository, tip, git);
}

/** Whether a local record store ref exists in `repository`. */
export async function storeRefExists(repository: string, ref: string): Promise<boolean> {
  checked(storeRef.test(ref));
  const out = await run(repository, 'branch-tips', ['for-each-ref', '--format=%(refname)', ref]);
  return out.split('\n').some((line) => line === ref);
}

/** When each record of a local store was added, by its digest. */
export function recordTimes(repository: string, ref: string, timeoutMs = 10000) {
  checked(storeRef.test(ref));
  return additions(repository, ref, undefined, timeoutMs);
}

// Digest names cannot contain a line break.
async function additions(repository: string, tip: string, git?: string, timeoutMs = 10000) {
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
    timeoutMs,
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
