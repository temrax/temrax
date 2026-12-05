// The marker store as a Git ref (REQ-VCS-007, record 0008 decision 3). `git.markerRef` names a
// chain of commits; each commit's tree holds exactly the entry `marker`, a blob with the canonical
// text of a marker record. A write adds a commit on the tip and moves the ref with a compare-and-set
// on the old value, so of two writers that read the same marker exactly one writes.
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MarkerStore } from '@temrax/core/evidence';
import { readCanonicalRecord } from './canonical.ts';
import {
  blobBytes,
  decodeText,
  gitText,
  objectIdPattern,
  objectTypes,
  runGit,
  type GitRepository,
} from './git.ts';
import { VerifyRefusal } from './refusal.ts';

export interface GitMarkerStoreInput extends GitRepository {
  /** The marker ref from the evidence settings, `git.markerRef`. */
  readonly ref: string;
  /**
   * Test seam: awaited after each listing that names no ref and before the ref's path is checked,
   * where another writer's `update-ref` may move a new ref into place. Absent in use.
   */
  readonly afterListing?: () => Promise<void>;
}

const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\tmarker$/u;
const broken = () => new VerifyRefusal('marker_store_broken');

/** Reads a marker record's text exactly; anything else is `invalid_marker`. */
function checkedMarker(text: string): string {
  try {
    readCanonicalRecord(text, 'marker');
  } catch {
    throw new VerifyRefusal('invalid_marker');
  }
  return text;
}

async function checkRef(store: GitMarkerStoreInput): Promise<void> {
  const answer = await runGit(store, ['check-ref-format', store.ref]);
  if (answer.code !== 0 || !store.ref.startsWith('refs/')) throw broken();
}

/** How often the listing and the ref's path may disagree before the store counts as broken. */
const readAttempts = 3;

/** The ref's listing: its commit, `null` when Git lists no ref of that name; anything else is broken. */
async function listTip(store: GitMarkerStoreInput): Promise<string | null> {
  // A symbolic ref, even one whose target is missing, is broken.
  const symbolic = await runGit(store, ['symbolic-ref', '--quiet', store.ref]);
  if (symbolic.code !== 1) throw broken();
  const listing = await gitText(store, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    store.ref,
  ]);
  for (const line of listing.split('\n')) {
    const [name, object, type, target] = line.split('\0');
    if (name !== store.ref) continue;
    if (target || type !== 'commit' || !objectIdPattern.test(object ?? '')) throw broken();
    return object!;
  }
  return null;
}

/** Whether anything is at the ref's loose path, read without following a link. */
async function pathTaken(store: GitMarkerStoreInput): Promise<boolean> {
  const file = (await gitText(store, ['rev-parse', '--git-path', store.ref])).trim();
  if (file.length === 0) throw broken();
  try {
    lstatSync(resolve(store.repository, file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw broken();
  }
}

/**
 * The commit the ref names, `null` before the first write; anything else is broken. Git skips a
 * loose ref it cannot read (a file of another content, a link) as if it were absent, so a ref the
 * listing does not name is absent only when nothing is at its path. Another writer's `update-ref` can
 * move a new ref into place between the listing and the path check: then the two disagree once and a
 * new listing names the ref. The read decides only on a consistent answer — a listed ref, or no ref
 * with nothing at its path — and a disagreement that persists over `readAttempts` readings is a
 * broken store, never an absent marker.
 */
async function readTip(store: GitMarkerStoreInput): Promise<string | null> {
  for (let attempt = 0; attempt < readAttempts; attempt += 1) {
    const listed = await listTip(store);
    if (listed !== null) return listed;
    await store.afterListing?.();
    if (!(await pathTaken(store))) return null;
  }
  throw broken();
}

/** The marker text at `tip`: exactly one entry `marker`, a real blob, a canonical marker record. */
async function readAt(store: GitMarkerStoreInput, tip: string): Promise<string> {
  const listing = await gitText(store, ['ls-tree', '-z', '--full-tree', tip]);
  const entries = listing.split('\0').filter((text) => text.length > 0);
  const match = entries.length === 1 ? entryForm.exec(entries[0]!) : null;
  if (match === null) throw broken();
  const blob = match[1]!;
  // The mode says blob; the object itself must be one (a forged tree can name a tag).
  if ((await objectTypes(store, [blob])).get(blob) !== 'blob') throw broken();
  const text = decodeText(await blobBytes(store, blob));
  try {
    readCanonicalRecord(text, 'marker');
  } catch {
    throw broken();
  }
  return text;
}

async function zeroId(store: GitMarkerStoreInput): Promise<string> {
  const format = (await gitText(store, ['rev-parse', '--show-object-format'])).trim();
  if (format === 'sha1') return '0'.repeat(40);
  if (format === 'sha256') return '0'.repeat(64);
  throw new VerifyRefusal('git_failed');
}

/** The marker store of the repository at `ref`. */
export function gitMarkerStore(store: GitMarkerStoreInput): MarkerStore {
  async function read(): Promise<string | null> {
    await checkRef(store);
    const tip = await readTip(store);
    return tip === null ? null : readAt(store, tip);
  }
  async function compareAndSet(expected: string | null, next: string): Promise<boolean> {
    checkedMarker(next);
    if (expected !== null) checkedMarker(expected);
    await checkRef(store);
    const tip = await readTip(store);
    const current = tip === null ? null : await readAt(store, tip);
    if (current !== expected) return false;
    const blob = (
      await gitText(
        store,
        ['hash-object', '-w', '--no-filters', '--stdin'],
        Buffer.from(next, 'utf8'),
      )
    ).trim();
    if (!objectIdPattern.test(blob)) throw new VerifyRefusal('git_failed');
    const tree = (
      await gitText(store, ['mktree', '-z'], Buffer.from(`100644 blob ${blob}\tmarker\0`, 'utf8'))
    ).trim();
    const parents = tip === null ? [] : ['-p', tip];
    const commit = (
      await gitText(store, [
        'commit-tree',
        '--no-gpg-sign',
        tree,
        ...parents,
        '-m',
        'temrax marker',
      ])
    ).trim();
    if (!objectIdPattern.test(tree) || !objectIdPattern.test(commit))
      throw new VerifyRefusal('git_failed');
    const moved = await runGit(store, [
      'update-ref',
      '--no-deref',
      store.ref,
      commit,
      tip ?? (await zeroId(store)),
    ]);
    if (moved.code === 0) return true;
    // Another writer moved the ref first: a lost race, never a write over it.
    if ((await readTip(store)) !== tip) return false;
    throw new VerifyRefusal('git_failed');
  }
  return Object.freeze<MarkerStore>({ kind: 'git-ref', read, compareAndSet });
}
