// Read-only questions to Git, the authority on what was merged, which branch a worktree had
// checked out and what a commit's tree holds. Every command line is built here from an allow-list
// of read-only forms; nothing writes a ref, an object, the index or a working tree, and nothing
// talks to a remote.
import { isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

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
  'checked-out',
  'common-folder',
  'branches-holding',
  'branch-graph',
  'commit-authors',
  'changes-between',
  'merged-file',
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

async function run(...call: Parameters<typeof runBytes>): Promise<string> {
  return (await runBytes(...call)).toString('utf8');
}

function runBytes(
  folder: string,
  form: string,
  args: readonly string[],
  timeout = 0,
  git = 'git',
  input?: string,
) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      git,
      [
        // Neither a watcher of files nor the program that checks signatures starts here.
        ...['protocol.allow=never', 'core.fsmonitor=false', 'log.showSignature=false'].flatMap(
          (setting) => ['-c', setting],
        ),
        ...args,
      ],
      {
        cwd: folder,
        env: environment(),
        windowsHide: true,
        encoding: 'buffer',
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

/** `owner/name` when the project's only origin is on GitHub. Nothing else of the address is kept. */
export async function githubOrigin(repository: string, git = 'git'): Promise<string | null> {
  const args = ['config', '--null', '--get-all', 'remote.origin.url'];
  const answer = await run(repository, 'origin', args, SETTINGS_MS, git).catch(() => '');
  const [address, ...others] = answer.split('\0');
  const path = address && others.join('') === '' ? githubPath(address) : null;
  const name =
    path && /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/u.exec(path)?.[1];
  return name && !/\/\.{1,2}$/u.test(name) ? name : null;
}

/** The Git folder that all worktrees of the project share. */
export async function commonGitFolder(repository: string, git = 'git'): Promise<string> {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  return (await run(repository, 'common-folder', args, SETTINGS_MS, git)).replace(/\r?\n$/u, '');
}

/** The commit a checkout stands on. The caller names Git, so no file of the checkout is run. */
export async function checkedOutCommit(
  checkout: string,
  git: string,
  timeout: number,
): Promise<string | null> {
  checked(isAbsolute(git));
  const args = ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'];
  const head = await run(checkout, 'checked-out', args, timeout, git).catch(() => '');
  return fullId.test(head.trim()) ? head.trim() : null;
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

export interface BranchTip {
  readonly commit: string;
  /** The number of the pull request whose head was fetched as `refs/pull/<n>/head`. */
  readonly pullRequest: number | null;
}

/** A longer list of branches is cut, the newest first. */
export const HOLDING_BRANCHES = 1000;

/** The branches and fetched pull request heads whose history holds one of the commits, newest first. */
export async function branchesHolding(
  repository: string,
  commits: readonly string[],
): Promise<readonly BranchTip[]> {
  checked(commits.every((commit) => fullId.test(commit)));
  const tips: BranchTip[] = [];
  // Parts keep the command line below the system's limit.
  for (let start = 0; start < commits.length; start += 400) {
    const held = commits.slice(start, start + 400).map((commit) => `--contains=${commit}`);
    const listing = await run(repository, 'branches-holding', [
      ...['for-each-ref', ...held, '--sort=-committerdate', `--count=${HOLDING_BRANCHES}`],
      ...['--format=%(objectname)%00%(refname)', 'refs/heads', 'refs/remotes', 'refs/pull'],
    ]);
    for (const line of listing.split('\n')) {
      const [commit, ref] = line.split('\0');
      if (commit === undefined || ref === undefined || !fullId.test(commit)) continue;
      const number = /^refs\/pull\/([1-9][0-9]{0,8})\/head$/u.exec(ref)?.[1];
      tips.push({ commit, pullRequest: number === undefined ? null : Number(number) });
    }
  }
  return tips;
}

/** How many commits off the main line one collection looks at, the newest first. */
export const GRAPH_COMMITS = 5000;

/** The commits that the tips hold and the main line does not: id, parents, committer time, tree and author. */
export function branchGraph(repository: string, tips: readonly string[], main: string) {
  checked(tips.length > 0 && tips.every((tip) => fullId.test(tip)) && refName.test(main));
  const args = ['log', '--stdin', '--date-order', `--max-count=${GRAPH_COMMITS}`];
  const input = [...tips, `^${main}`, ''].join('\n');
  const format = ['--no-show-signature', '--format=%H%x00%P%x00%cI%x00%T%x00%ae'];
  return run(repository, 'branch-graph', [...args, ...format], 0, 'git', input);
}

/** The addresses that a commit names, in small letters: its author, then its lines for co-authors. */
export async function commitAuthors(
  repository: string,
  commits: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  checked(commits.every((commit) => fullId.test(commit)));
  if (commits.length === 0) return new Map();
  const others = '%(trailers:key=Co-authored-by,valueonly,separator=%x00)';
  const args = ['log', '--stdin', '--no-walk=unsorted', '--no-show-signature'];
  const input = `${commits.join('\n')}\n`;
  const format = `--format=%x01%H%x00%ae%x00${others}`;
  const answer = await run(repository, 'commit-authors', [...args, format], 0, 'git', input);
  return new Map(
    answer.split('\x01').flatMap((entry) => {
      const [commit, author, ...lines] = entry.trimEnd().split('\0');
      if (commit === undefined || author === undefined || !fullId.test(commit)) return [];
      const named = lines.flatMap((line) => /<([^<>]+)>\s*$/u.exec(line)?.[1] ?? []);
      return [[commit, [author, ...named].map((address) => address.toLowerCase())] as const];
    }),
  );
}

/** One changed file: its modes and its content before and after, as Git names them. */
export interface FileChange {
  readonly path: string;
  /** Both modes, `100644 100644`. */
  readonly modes: string;
  readonly from: string;
  readonly to: string;
}

/** What changed from the second commit of each pair to its first, for all pairs in one call. */
export async function changesBetween(
  repository: string,
  pairs: readonly (readonly [commit: string, base: string])[],
): Promise<readonly (readonly FileChange[])[]> {
  checked(pairs.flat().every((id) => fullId.test(id)));
  if (pairs.length === 0) return [];
  // A commit followed by another one is compared with that one instead of its parent.
  const input = pairs.map((pair) => `${pair.join(' ')}\n`).join('');
  // A project can hide changes of a submodule from every other question.
  const args = [
    'diff-tree',
    '--stdin',
    '--always',
    '-r',
    '--raw',
    '-z',
    '--ignore-submodules=none',
  ];
  const rest = ['--no-abbrev', '--no-ext-diff', '--no-textconv'];
  const answer = await runBytes(repository, 'changes-between', [...args, ...rest], 0, 'git', input);
  // A path is only compared, so its bytes stay apart also where they are no text.
  const parts = answer.toString('latin1').split('\0');
  const all: FileChange[][] = [];
  for (let at = 0; at < parts.length - 1; at += 1) {
    const entry = /^:([0-7]{6} [0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z][0-9]*$/u.exec(parts[at]!);
    if (entry) {
      at += 1;
      all.at(-1)?.push({ path: parts[at]!, modes: entry[1]!, from: entry[2]!, to: entry[3]! });
    } else if (parts[at] === pairs[all.length]?.[0]) all.push([]);
    else throw new GitReadFailure('changes-between', null);
  }
  if (all.length !== pairs.length) throw new GitReadFailure('changes-between', null);
  return all;
}

/** What Git answers for a file whose two changes do not go together. */
export const CONFLICT = 'conflict';

/**
 * The name of the content that Git makes of one file changed on both sides, or `CONFLICT`. `null`: no
 * answer, for a content that is not here or an older Git. Git prints the content and keeps nothing.
 */
export async function mergedFile(
  repository: string,
  { ours, base, theirs }: { readonly ours: string; readonly base: string; readonly theirs: string },
): Promise<string | null> {
  checked([ours, base, theirs].every((id) => fullId.test(id)));
  const args = ['merge-file', '-p', '--quiet', '--object-id', ours, base, theirs];
  try {
    const content = await runBytes(repository, 'merged-file', args, 10_000);
    const hash = createHash(ours.length === 40 ? 'sha1' : 'sha256');
    return hash.update(`blob ${content.byteLength}\0`).update(content).digest('hex');
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    // Git counts the conflicts, up to 127. Above that it could not even read the three contents.
    return error.exitCode !== null && error.exitCode < 128 ? CONFLICT : null;
  }
}
