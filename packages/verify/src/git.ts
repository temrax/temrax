// Git is the authority for commits, trees, refs and objects. Verification runs an allow-listed set
// of plumbing subcommands with an argument vector built here, from a Git executable named by its
// full path, without user or system configuration, hooks, replace objects, lazy fetch or any
// transport, and with literal pathspecs.
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { VerifyRefusal } from './refusal.ts';

/** A repository and the Git executable (a full path, never searched for) that reads it. */
export interface GitRepository {
  readonly repository: string;
  readonly git: string;
}

const subcommands: ReadonlySet<string> = new Set([
  'rev-parse',
  'cat-file',
  'ls-tree',
  'status',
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

/** Runs one allowed subcommand; a nonzero exit is returned, a failure to run throws. */
export function runGit(
  target: GitRepository,
  args: readonly string[],
  input?: Uint8Array,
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
        env: environment(),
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
export async function gitText(target: GitRepository, args: readonly string[], input?: Uint8Array) {
  const answer = await runGit(target, args, input);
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

/** Whether the working tree and the index equal the head, untracked files included. */
export async function isWorkingTreeClean(target: GitRepository): Promise<boolean> {
  const answer = await gitText(target, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  return answer.length === 0;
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
  return match && match[2] === path ? match[1]! : null;
}

export async function blobBytes(target: GitRepository, blob: string): Promise<Buffer> {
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
