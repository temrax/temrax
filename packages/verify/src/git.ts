// Git is the authority for commits, trees, refs and objects. Verification runs an allow-listed set
// of plumbing subcommands with an argument vector built here, from a Git executable named by its
// full path, without user or system configuration, hooks, a file-system monitor, replace objects,
// lazy fetch or any transport, and with literal pathspecs. The repository's own configuration is
// read before anything else and must hold only keys that start no program and move no path.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { VerifyRefusal } from './refusal.ts';

/** A repository and the Git executable (a full path, never searched for) that reads it. */
export interface GitRepository {
  readonly repository: string;
  readonly git: string;
}

const subcommands: ReadonlySet<string> = new Set([
  'config',
  'rev-parse',
  'cat-file',
  'ls-tree',
  'read-tree',
  'update-index',
  'diff-files',
  'diff-index',
  'ls-files',
  'merge-base',
  'diff-tree',
  'check-ref-format',
  'symbolic-ref',
  'for-each-ref',
  'hash-object',
  'mktree',
  'commit-tree',
  'update-ref',
]);
// A hooks folder that never exists: `update-ref` never starts the repository's own hooks.
const noHooks = '/dev/null/temrax-no-hooks';
// A fixed, visibly invented identity: an approval commit names no person.
const identity = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};

function environment(): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    ...identity,
  };
}

export interface GitAnswer {
  readonly code: number;
  readonly stdout: Buffer;
}

/**
 * Runs one allowed subcommand; a nonzero exit is returned, a failure to run throws. `index` names
 * a temporary index file of this module in place of the repository's index.
 */
export function runGit(
  target: GitRepository,
  args: readonly string[],
  input?: Uint8Array,
  index?: string,
): Promise<GitAnswer> {
  if (!isAbsolute(target.git) || !isAbsolute(target.repository))
    return Promise.reject(new VerifyRefusal('unresolvable_source'));
  if (!subcommands.has(args[0] ?? ''))
    return Promise.reject(new TypeError('Git subcommand not allowed'));
  return new Promise((resolve, reject) => {
    const child = execFile(
      target.git,
      [
        '-c',
        'protocol.allow=never',
        '-c',
        `core.hooksPath=${noHooks}`,
        '-c',
        'core.fsmonitor=false',
        ...args,
      ],
      {
        cwd: target.repository,
        env: index === undefined ? environment() : { ...environment(), GIT_INDEX_FILE: index },
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(new VerifyRefusal('git_failed'));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(new VerifyRefusal('git_failed'));
    });
    child.stdin?.end(input ?? new Uint8Array());
  });
}

/** The answer of a subcommand that must succeed. */
export async function gitText(
  target: GitRepository,
  args: readonly string[],
  input?: Uint8Array,
  index?: string,
) {
  const answer = await runGit(target, args, input, index);
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  return decodeText(answer.stdout);
}

// A byte-order mark is kept, never dropped: bytes and text must stay the same record.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function decodeText(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new VerifyRefusal('git_failed');
  }
}

export const objectIdPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** The commit a revision names, or `null` when it names none. */
export async function resolveCommit(
  target: GitRepository,
  revision: string,
): Promise<string | null> {
  const answer = await runGit(target, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    revision + '^{commit}',
  ]);
  if (answer.code !== 0) return null;
  const commit = decodeText(answer.stdout).trim();
  if (!objectIdPattern.test(commit)) throw new VerifyRefusal('git_failed');
  return commit;
}

export async function treeOf(target: GitRepository, commit: string): Promise<string> {
  const tree = (
    await gitText(target, ['rev-parse', '--verify', '--end-of-options', commit + '^{tree}'])
  ).trim();
  if (!objectIdPattern.test(tree)) throw new VerifyRefusal('git_failed');
  return tree;
}

/** Whether `older` is an ancestor of (or equal to) `newer`. */
export async function isAncestor(target: GitRepository, older: string, newer: string) {
  const answer = await runGit(target, ['merge-base', '--is-ancestor', older, newer]);
  if (answer.code === 0) return true;
  if (answer.code === 1) return false;
  throw new VerifyRefusal('git_failed');
}

/**
 * Whether the repository's index holds no staged change against the commit's tree, every file of
 * that tree is in the working tree with the same content and mode, and no other file is there that
 * the ignore rules do not ignore. For the working tree the repository's own index is never trusted
 * (its assume-unchanged and skip-worktree bits, its stat data): a fresh temporary index is read from
 * the commit's tree, so Git compares every file by content.
 */
export async function isWorkingTreeClean(target: GitRepository, commit: string) {
  // A staged change is a change too; this compares index entries with the tree only.
  const staged = await runGit(target, ['diff-index', '--cached', '--quiet', commit]);
  if (staged.code === 1) return false;
  if (staged.code !== 0) throw new VerifyRefusal('git_failed');
  const folder = await mkdtemp(join(tmpdir(), 'temrax-verify-index-'));
  try {
    const index = join(folder, 'index');
    await gitText(target, ['read-tree', commit], undefined, index);
    // Exit 1 only says that some entry needs an update; `diff-files` then names it as changed.
    const refreshed = await runGit(target, ['update-index', '-q', '--refresh'], undefined, index);
    if (refreshed.code !== 0 && refreshed.code !== 1) throw new VerifyRefusal('git_failed');
    const differs = await runGit(target, ['diff-files', '--quiet'], undefined, index);
    if (differs.code === 1) return false;
    if (differs.code !== 0) throw new VerifyRefusal('git_failed');
    const others = await gitText(
      target,
      ['ls-files', '--others', '--exclude-standard', '-z'],
      undefined,
      index,
    );
    return others.length === 0;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Whether the commit's tree holds a gitlink (a submodule) anywhere. */
export async function hasGitlink(target: GitRepository, commit: string): Promise<boolean> {
  const listing = await gitText(target, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  return listing.split('\0').some((entry) => entry.startsWith('160000 '));
}

// Keys of the repository's own configuration that start no program and move no path; everything
// else (filters, diff and merge drivers, includes, `core.worktree`, attribute and exclude files,
// signing, editors, pagers, credential helpers, submodule commands, ...) refuses.
const inertKeys: ReadonlySet<string> = new Set([
  'core.repositoryformatversion',
  'core.bare',
  'core.filemode',
  'core.logallrefupdates',
  'core.ignorecase',
  'core.symlinks',
  'core.longpaths',
  'core.precomposeunicode',
  'core.autocrlf',
  'core.eol',
  'core.safecrlf',
  'core.checkstat',
  'core.trustctime',
  'core.untrackedcache',
  'core.fscache',
  'core.preloadindex',
  'core.protectntfs',
  'core.protecthfs',
  'core.quotepath',
  // Both are overridden on every call.
  'core.hookspath',
  'core.fsmonitor',
]);
const inertSections: ReadonlySet<string> = new Set([
  'branch',
  'remote',
  'user',
  'extensions',
  'init',
  'gc',
  'temrax',
]);

/**
 * The keys of the repository's own configuration (local and worktree scope, includes not followed)
 * outside the inert list, sorted; an include counts as such a key.
 */
export async function untrustedConfigurationKeys(target: GitRepository): Promise<string[]> {
  const listing = await gitText(target, [
    'config',
    '--list',
    '-z',
    '--show-scope',
    '--no-includes',
  ]);
  const tokens = listing.split('\0');
  const keys = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const scope = tokens[index]!;
    const key = tokens[index + 1]!.split('\n')[0]!;
    // Command scope holds this module's own `-c` settings.
    if (scope === 'command') continue;
    const section = key.split('.')[0]!.toLowerCase();
    if (!inertKeys.has(key.toLowerCase()) && !inertSections.has(section)) keys.add(key);
  }
  return [...keys].sort();
}

/** The paths that differ between two commits, a rename as both of its paths, sorted. */
export async function changedPaths(target: GitRepository, from: string, to: string) {
  const listing = await gitText(target, [
    'diff-tree',
    '-r',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--name-only',
    from,
    to,
  ]);
  return listing
    .split('\0')
    .filter((path) => path.length > 0)
    .sort();
}

/** The blob of a regular file at a commit, or `null` when the path names none. */
export async function fileBlob(
  target: GitRepository,
  commit: string,
  path: string,
): Promise<string | null> {
  const listing = await gitText(target, ['ls-tree', '-z', '--full-tree', commit, '--', path]);
  const entries = listing.split('\0').filter((entry) => entry.length > 0);
  if (entries.length !== 1) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.*)$/su.exec(entries[0]!);
  if (!match || match[2] !== path) return null;
  // `ls-tree` names the type the mode implies; a forged tree can point a file entry at a tag.
  return (await objectTypes(target, [match[1]!])).get(match[1]!) === 'blob' ? match[1]! : null;
}

/** The real type of each object (never peeled), or `missing`. */
export async function objectTypes(
  target: GitRepository,
  objects: readonly string[],
): Promise<Map<string, string>> {
  const types = new Map<string, string>();
  if (objects.length === 0) return types;
  const listing = await gitText(
    target,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    Buffer.from(objects.join('\n') + '\n', 'utf8'),
  );
  for (const line of listing.split('\n').filter((text) => text.length > 0)) {
    const [object, type] = line.split(' ');
    if (object !== undefined && type !== undefined) types.set(object, type);
  }
  return types;
}

/** The bytes of an object that is a blob itself; anything else (a tag, a tree) refuses. */
export async function blobBytes(target: GitRepository, blob: string): Promise<Buffer> {
  if ((await objectTypes(target, [blob])).get(blob) !== 'blob')
    throw new VerifyRefusal('git_failed');
  const answer = await runGit(target, ['cat-file', 'blob', blob]);
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  return answer.stdout;
}

/** Whether a line (counted from 1) of a versioned regular text file at a commit exists and is not blank. */
export async function hasLine(
  target: GitRepository,
  commit: string,
  path: string,
  line: number,
): Promise<boolean> {
  const blob = await fileBlob(target, commit, path);
  if (blob === null) return false;
  const bytes = await blobBytes(target, blob);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    // A file that is not UTF-8 text has no line to name.
    return false;
  }
  const found = text.split('\n')[line - 1];
  return found !== undefined && found.trim().length > 0;
}
