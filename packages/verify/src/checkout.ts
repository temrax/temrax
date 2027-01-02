// Compare only files whose bytes differ from the blob. Git, in a private repository,
// applies its check-in rules, including text=auto and binary detection.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disposableFolder } from '@temrax/supervisor/host';
import type { GitRepository, TreeEntry } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

export type TreeDifference = 'dirty_tree' | 'dirty_tree_line_endings' | null;

type Plumbing = (
  repository: GitRepository,
  args: readonly string[],
  input?: Buffer,
) => Promise<string>;

/** Git's own blob digest (SHA-1 for 40-char OIDs, SHA-256 for 64-char OIDs), computed in-process. */
export function gitBlobDigest(bytes: Buffer, length: number): string {
  return blobHash(bytes.length, length).update(bytes).digest('hex');
}

/** The hash of a blob of `size` bytes, before the first of them; `length` is that of its ID. */
function blobHash(size: number, length: number) {
  if (length !== 40 && length !== 64) throw new VerifyRefusal('git_failed');
  return createHash(length === 64 ? 'sha256' : 'sha1').update('blob ' + size + '\0');
}

const READ_BYTES = 64 * 1024;
export const WINDOWS_BUSY_DELAYS_MS = [50, 100, 200, 300] as const;

export type BusyReadKind = 'tree' | 'submodule' | 'unread' | 'report';

export interface BusyReadReport {
  readonly tree?: string;
  readonly submodule?: string;
  readonly unread?: string;
  readonly report?: string;
  readonly nonBusyUnread: boolean;
}

interface BusyReadScope {
  readonly paths: Partial<Record<BusyReadKind, string>>;
  nonBusyUnread: boolean;
  closed: boolean;
}

const busyScopes = new AsyncLocalStorage<BusyReadScope>();

/**
 * Runs one operation with its own Windows busy-read scope, isolated from concurrent calls.
 * Each failure kind is tracked independently so an ignored-input read never contaminates an
 * unrelated missing report or another operation.
 */
export async function withBusyRead<T>(
  work: () => Promise<T>,
): Promise<{ readonly value: T; readonly busy: BusyReadReport }> {
  const scope: BusyReadScope = { paths: {}, nonBusyUnread: false, closed: false };
  try {
    const value = await busyScopes.run(scope, work);
    return { value, busy: { ...scope.paths, nonBusyUnread: scope.nonBusyUnread } };
  } finally {
    scope.closed = true;
  }
}

/**
 * Records a checkout-relative POSIX path when our own read failed for good with `EBUSY` on Windows.
 * Keeps the first path per kind in the active scope, does nothing on macOS/Linux or outside
 * `withBusyRead`, and ignores absolute or escaping paths.
 */
export function noteWindowsBusy(
  relativePath: string,
  error: unknown,
  kind: BusyReadKind = 'tree',
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') return;
  const scope = busyScopes.getStore();
  if (!scope || scope.closed || scope.paths[kind] !== undefined) return;
  if ((error as NodeJS.ErrnoException | null)?.code !== 'EBUSY') return;
  const clean = relativePath.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (
    !clean ||
    clean.startsWith('/') ||
    /^[A-Za-z]:/u.test(clean) ||
    clean.split('/').includes('..')
  )
    return;
  scope.paths[kind] = clean;
}

/** Marks that `scanUntracked` also saw a non-EBUSY unread error in the active scope. */
export function noteNonBusyUnread(platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') return;
  const scope = busyScopes.getStore();
  if (!scope || scope.closed) return;
  scope.nonBusyUnread = true;
}

/**
 * Retries a read or stat on Windows only when another program briefly holds the file (`EBUSY`).
 * Never retries missing files, permission errors, content mismatches, or non-Windows platforms.
 */
export async function retryWindowsBusy<T>(
  action: () => Promise<T>,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly delaysMs?: readonly number[];
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return action();
  const delays = options.delaysMs ?? WINDOWS_BUSY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EBUSY' || attempt >= delays.length)
        throw error;
      await sleep(delays[attempt]!);
    }
  }
}

/**
 * Git's blob digest of the raw bytes of a file, as `git hash-object --no-filters` says it, read through
 * one small buffer however large the file is. `null` for a file that is gone, cannot be read, is no
 * regular file or has another size at its end than at its beginning.
 */
export async function fileBlobDigest(
  path: string,
  length: number,
  relativePath?: string,
): Promise<string | null> {
  try {
    return await retryWindowsBusy(async () => {
      await using file = await open(path, 'r');
      const status = await file.stat();
      if (!status.isFile()) return null;
      const hash = blobHash(status.size, length);
      // One byte more than the file has: a read into no space at all would look like its end.
      const buffer = Buffer.allocUnsafe(Math.min(status.size + 1, READ_BYTES));
      let size = 0;
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length);
        if (bytesRead === 0) break;
        size += bytesRead;
        if (size > status.size) return null;
        hash.update(buffer.subarray(0, bytesRead));
      }
      return size === status.size ? hash.digest('hex') : null;
    });
  } catch (error) {
    if (relativePath !== undefined) noteWindowsBusy(relativePath, error, 'tree');
    return null;
  }
}

// Classify a refusal only after Git has found a different blob.
function sameLines(a: Buffer, b: Buffer) {
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === 13 && a[i + 1] === 10) i++;
    if (b[j] === 13 && b[j + 1] === 10) j++;
    if (a[i++] !== b[j++]) return false;
  }
  return i === a.length && j === b.length;
}

// No init template, user attributes, repository configuration or drivers. Mask
// unrelated transformations even if committed attributes request them.
async function prepare(root: string, objects: string, commit: string) {
  const dir = join(root, '.git');
  await mkdir(join(dir, 'objects', 'info'), { recursive: true });
  await mkdir(join(dir, 'refs'));
  await mkdir(join(dir, 'info'));
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/none\n');
  const longPaths = process.platform === 'win32' ? ' longpaths = true\n' : '';
  await writeFile(
    join(dir, 'config'),
    commit.length === 64
      ? `[core]\n repositoryformatversion = 1\n${longPaths}[extensions]\n objectformat = sha256\n`
      : `[core]\n repositoryformatversion = 0\n${longPaths}`,
  );
  await writeFile(join(dir, 'objects', 'info', 'alternates'), objects + '\n');
  await writeFile(join(dir, 'info', 'attributes'), '* !filter !ident !working-tree-encoding\n');
}

// Read the whole batch from the candidate, but write only in the private repository.
// Unlike hash-object, update-index consults the previous blob for text=auto. Name
// the attribute source explicitly so even ignored .gitattributes files stay out.
async function checkIn(
  scratch: GitRepository,
  workTree: string,
  commit: string,
  files: readonly TreeEntry[],
  git: Plumbing,
) {
  await git(scratch, ['read-tree', commit]);
  await git(
    scratch,
    ['--attr-source=' + commit, '--work-tree=' + workTree, 'update-index', '-z', '--stdin'],
    Buffer.from(files.map((file) => file.path + '\0').join('')),
  );
  const listing = await git(scratch, ['ls-files', '--stage', '-z']);
  const objects = new Map<string, string>();
  for (const row of listing.split('\0')) {
    if (!row) continue;
    const entry = /^\d{6} ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/su.exec(row);
    if (!entry) throw new VerifyRefusal('git_failed');
    objects.set(entry[2]!, entry[1]!);
  }
  return objects;
}

export async function checkoutDifference(
  target: GitRepository,
  commit: string,
  objects: string,
  files: readonly TreeEntry[],
  blobs: ReadonlyMap<string, Buffer>,
  git: Plumbing,
  prefix = '',
): Promise<TreeDifference> {
  const root = disposableFolder('temrax-verify-index');
  try {
    await prepare(root, objects, commit);
    const scratch = { git: target.git, repository: root };
    const checkedIn = await checkIn(scratch, target.repository, commit, files, git);
    let difference: TreeDifference = null;
    for (const file of files) {
      const blob = blobs.get(file.object)!;
      // The object store is not trusted to return bytes matching the requested ID.
      if (gitBlobDigest(blob, file.object.length) !== file.object) return 'dirty_tree';
      const object = checkedIn.get(file.path);
      if (!object) throw new VerifyRefusal('git_failed');
      if (object === file.object) continue;
      let bytes: Buffer;
      try {
        bytes = await retryWindowsBusy(() => readFile(join(target.repository, file.path)));
      } catch (error) {
        if (
          process.platform === 'win32' &&
          (error as NodeJS.ErrnoException | null)?.code === 'EBUSY'
        ) {
          noteWindowsBusy(prefix ? prefix + file.path : file.path, error, 'tree');
          return 'dirty_tree';
        }
        throw error;
      }
      if (!sameLines(blob, bytes)) return 'dirty_tree';
      difference = 'dirty_tree_line_endings';
    }
    return difference;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
