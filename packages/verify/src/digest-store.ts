// Records as Git objects under one ref (record 0008 decision 4), shared by the approval store and
// the contract store. The ref names a commit whose tree holds one blob per stored record, each entry
// named by the SHA-256 of its canonical bytes. A write adds its records in a new commit on top of the
// previous tip and moves the ref with a compare-and-set on the old value; every record stays
// reachable from the ref, so garbage collection never discards one.
import { sha256 } from './canonical.ts';
import {
  blobBytes,
  blobContents,
  commitContents,
  decodeText,
  gitText,
  objectIdPattern,
  objectTypes,
  runGit,
  type GitRepository,
} from './git.ts';
import { VerifyRefusal, type VerifyRefusalCode } from './refusal.ts';

export interface DigestStore extends GitRepository {
  /** The ref of the store, from the evidence settings. */
  readonly ref: string;
}
/** The refusal a store gives when its ref, tree or entries are not in the store's form. */
export type BrokenStore = Extract<VerifyRefusalCode, `${string}_store_broken`>;

const digestName = /^[0-9a-f]{64}$/u;
const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/u;
const casAttempts = 8;

export function isDigestName(digest: string): boolean {
  return digestName.test(digest);
}

// `check-ref-format` reads nothing but the name: a store's ref, once found well formed, is not
// checked again for the same store with the same repository, Git executable and ref.
const wellFormed = new WeakMap<DigestStore, string>();

export async function checkStoreRef(store: DigestStore, broken: BrokenStore): Promise<void> {
  const checked = [store.repository, store.git, store.ref].join('\0');
  if (wellFormed.get(store) !== checked) {
    const answer = await runGit(store, ['check-ref-format', store.ref]);
    if (answer.code !== 0) throw new VerifyRefusal(broken);
    wellFormed.set(store, checked);
  }
  if (!store.ref.startsWith('refs/')) throw new VerifyRefusal(broken);
}

/** The commit the ref names, `null` before the first write; anything else is broken. */
export async function readStoreTip(
  store: DigestStore,
  broken: BrokenStore,
): Promise<string | null> {
  // A symbolic ref is broken, also one whose target is missing (`for-each-ref` skips it) or names a
  // missing object (the listing fails): Git is asked whenever the listing alone does not decide.
  const refuseSymbolic = async () => {
    const symbolic = await runGit(store, ['symbolic-ref', '--quiet', store.ref]);
    if (symbolic.code !== 1) throw new VerifyRefusal(broken);
  };
  const answer = await runGit(store, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    store.ref,
  ]);
  let listing: string | null = null;
  try {
    if (answer.code === 0) listing = decodeText(answer.stdout);
  } catch {
    // Not UTF-8 text: decided below like a failed listing.
  }
  if (listing === null) {
    await refuseSymbolic();
    throw new VerifyRefusal('git_failed');
  }
  for (const line of listing.split('\n')) {
    const [name, object, type, target] = line.split('\0');
    if (name !== store.ref) continue;
    // A symbolic ref whose target exists is listed with that target.
    if (target) throw new VerifyRefusal(broken);
    if (type !== 'commit' || !objectIdPattern.test(object ?? '')) throw new VerifyRefusal(broken);
    return object!;
  }
  await refuseSymbolic();
  return null;
}

/** The entries of a commit's tree by digest; any other entry form means the store is broken. */
async function listStoreEntries(
  store: DigestStore,
  commit: string,
  broken: BrokenStore,
): Promise<Map<string, string>> {
  const listing = await gitText(store, ['ls-tree', '-z', '--full-tree', commit]);
  const entries = new Map<string, string>();
  for (const entry of listing.split('\0').filter((text) => text.length > 0)) {
    const match = entryForm.exec(entry);
    // A raw tree can name one entry twice; only the last would remain in the map.
    if (!match || entries.has(match[2]!)) throw new VerifyRefusal(broken);
    entries.set(match[2]!, match[1]!);
  }
  return entries;
}

/** The entries of the tip's tree by digest; any other entry form means the store is broken. */
export async function readStoreEntries(
  store: DigestStore,
  tip: string,
  broken: BrokenStore,
): Promise<Map<string, string>> {
  const entries = await listStoreEntries(store, tip, broken);
  // The mode says blob; the object itself must be one (a forged tree can name a tag).
  const types = await objectTypes(store, [...new Set(entries.values())]);
  for (const object of entries.values())
    if (types.get(object) !== 'blob') throw new VerifyRefusal(broken);
  return entries;
}

/**
 * Checks that the store only ever grew: every commit the tip reaches holds no entry that the tip's
 * tree lacks or names with another blob. A later commit that drops or replaces a record breaks the
 * store; only a move of the ref itself to an older commit stays undetected.
 */
export async function checkStoreHistory(
  store: DigestStore,
  tip: string,
  entries: ReadonlyMap<string, string>,
  broken: BrokenStore,
): Promise<void> {
  const listing = await gitText(store, ['rev-list', tip]);
  for (const commit of listing.split('\n').filter((line) => line.length > 0)) {
    if (!objectIdPattern.test(commit)) throw new VerifyRefusal(broken);
    if (commit === tip) continue;
    for (const [digest, blob] of await listStoreEntries(store, commit, broken))
      if (entries.get(digest) !== blob) throw new VerifyRefusal(broken);
  }
}

// Author and committer of every store commit: the fixed identity of `git.ts`, at any time and
// time zone Git writes.
const storeSignature =
  /^Temrax verify <verify@temrax\.invalid> (?:0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/u;

/**
 * The parent a raw commit in the store form names (`null` for the first commit of a chain), or
 * `undefined` when it is no store commit: `tree`, at most one `parent`, `author` and `committer`
 * with the store's identity, then exactly `message` and its line end. Any other header (a
 * signature, an encoding) or text makes it another commit.
 */
function storeCommitParent(text: string, message: string): string | null | undefined {
  const end = text.indexOf('\n\n');
  if (end < 0 || text.slice(end + 2) !== `${message}\n`) return undefined;
  const headers = text.slice(0, end).split('\n');
  const named = (line: string | undefined, name: string, form: RegExp) =>
    line !== undefined && line.startsWith(`${name} `) && form.test(line.slice(name.length + 1));
  const parent = named(headers[1], 'parent', objectIdPattern) ? headers[1]!.slice(7) : null;
  const people = headers.slice(parent === null ? 1 : 2);
  const inForm =
    named(headers[0], 'tree', objectIdPattern) &&
    people.length === 2 &&
    named(people[0], 'author', storeSignature) &&
    named(people[1], 'committer', storeSignature);
  return inForm ? parent : undefined;
}

/**
 * Checks the form of every commit the tip reaches, the form a store is published in: a tree, at
 * most one parent (so the history is one chain), the store's fixed identity as author and
 * committer, and exactly `message`; nothing else. The chain is followed by the parents the raw
 * commits name, so a walk Git cut short (a shallow boundary) breaks the store instead of hiding a
 * commit: each listed commit's parent must be the next one listed, and the last has none.
 * Together with `checkStoreHistory` and the store's reader, a published chain then holds the
 * store's records and nothing else.
 */
export async function checkStoreChain(
  store: DigestStore,
  tip: string,
  message: string,
  broken: BrokenStore,
): Promise<void> {
  const listing = await gitText(store, ['rev-list', '--topo-order', tip]);
  const commits = listing.split('\n').filter((line) => line.length > 0);
  if (commits[0] !== tip || !commits.every((commit) => objectIdPattern.test(commit)))
    throw new VerifyRefusal(broken);
  const contents = await commitContents(store, commits);
  for (const [index, commit] of commits.entries()) {
    let text: string;
    try {
      text = decodeText(contents.get(commit)!);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const parent = storeCommitParent(text, message);
    if (parent === undefined || parent !== (commits[index + 1] ?? null))
      throw new VerifyRefusal(broken);
  }
}

/**
 * The first commit under `tip`, by the parents the raw commits name. The boundary of a shallow clone
 * hides what lies below it from a walk, and it can come and go. A history that is cut short here has
 * no first commit and breaks the store.
 */
export async function readStoreOrigin(
  store: DigestStore,
  tip: string,
  broken: BrokenStore,
): Promise<string> {
  for (let at = tip; ;) {
    const walk = await runGit(store, ['rev-list', '--max-parents=0', at]);
    const [first = '', ...others] =
      walk.code === 0 ? decodeText(walk.stdout).trim().split('\n') : [];
    if (!objectIdPattern.test(first) || others.length > 0) throw new VerifyRefusal(broken);
    const [headers = ''] = decodeText((await commitContents(store, [first])).get(first)!).split(
      '\n\n',
    );
    const parents = [...headers.matchAll(/^parent (.+)$/gmu)].map(([, parent]) => parent!);
    if (parents.length === 0) return first;
    if (parents.length > 1 || !objectIdPattern.test(parents[0]!)) throw new VerifyRefusal(broken);
    at = parents[0]!;
  }
}

/** The bytes of a stored blob, which must hash to the digest it is named by. */
export async function readStoreBlob(
  store: DigestStore,
  digest: string,
  blob: string,
): Promise<Buffer> {
  const bytes = await blobBytes(store, blob);
  if (sha256(bytes) !== digest) throw new VerifyRefusal('forged_record');
  return bytes;
}

/** The bytes of several blobs that `entries` names, by digest, read together as `readStoreBlob` reads one. */
export async function readStoreBlobs(
  store: DigestStore,
  digests: readonly string[],
  entries: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, Buffer>> {
  const contents = await blobContents(
    store,
    digests.map((digest) => entries.get(digest)!),
  );
  return new Map(
    digests.map((digest) => {
      const bytes = contents.get(entries.get(digest)!)!;
      if (sha256(bytes) !== digest) throw new VerifyRefusal('forged_record');
      return [digest, bytes];
    }),
  );
}

async function zeroId(store: DigestStore): Promise<string> {
  const format = (await gitText(store, ['rev-parse', '--show-object-format'])).trim();
  if (format === 'sha1') return '0'.repeat(40);
  if (format === 'sha256') return '0'.repeat(64);
  throw new VerifyRefusal('git_failed');
}

async function writeBlob(store: DigestStore, text: string): Promise<string> {
  const blob = (
    await gitText(
      store,
      ['hash-object', '-w', '--no-filters', '--stdin'],
      Buffer.from(text, 'utf8'),
    )
  ).trim();
  if (!objectIdPattern.test(blob)) throw new VerifyRefusal('git_failed');
  return blob;
}

export interface StoreWrite {
  /** The canonical texts to add. */
  readonly texts: readonly string[];
  /** The commit message of the new tip. */
  readonly message: string;
  readonly broken: BrokenStore;
  /**
   * Checked against the tip and its entries before each attempt, also when every text is stored
   * already, so a write that another writer made invalid in the meantime is refused, never added,
   * and a repeated write is judged like a first one.
   */
  readonly admit?: (tip: string | null, entries: ReadonlyMap<string, string>) => Promise<void>;
}

/**
 * Adds the texts as blobs named by their digests in a new commit on top of the tip and moves the
 * ref by compare-and-set. Texts already stored change nothing.
 */
export async function addToStore(store: DigestStore, write: StoreWrite): Promise<void> {
  await checkStoreRef(store, write.broken);
  const blobs = new Map<string, string>();
  for (const text of write.texts) blobs.set(sha256(text), await writeBlob(store, text));
  for (let attempt = 0; attempt < casAttempts; attempt += 1) {
    const tip = await readStoreTip(store, write.broken);
    const entries =
      tip === null ? new Map<string, string>() : await readStoreEntries(store, tip, write.broken);
    await write.admit?.(tip, entries);
    if ([...blobs].every(([digest, blob]) => entries.get(digest) === blob)) return;
    for (const [digest, blob] of blobs) entries.set(digest, blob);
    const tree = (
      await gitText(
        store,
        ['mktree', '-z'],
        Buffer.from(
          [...entries].map(([digest, blob]) => `100644 blob ${blob}\t${digest}\0`).join(''),
          'utf8',
        ),
      )
    ).trim();
    const parents = tip === null ? [] : ['-p', tip];
    const commit = (
      await gitText(store, ['commit-tree', '--no-gpg-sign', tree, ...parents, '-m', write.message])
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
    if (moved.code === 0) return;
    // Another writer moved the ref first: read its tip again and add to it.
    if ((await readStoreTip(store, write.broken)) === tip) throw new VerifyRefusal('git_failed');
  }
  throw new VerifyRefusal('store_conflict');
}
