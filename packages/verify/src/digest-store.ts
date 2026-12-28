// Records as Git objects under one ref (record 0008 decision 4), shared by the approval store and
// the contract store. The ref names a commit whose tree holds one blob per stored record, each entry
// named by the SHA-256 of its canonical bytes. A write adds its records in a new commit on top of the
// previous tip and moves the ref with a compare-and-set on the old value; every record stays
// reachable from the ref, so garbage collection never discards one.
import { createHash } from 'node:crypto';
import { sha256 } from './canonical.ts';
import {
  blobBytes,
  blobContents,
  commitContents,
  decodeText,
  gitText,
  isAncestor,
  objectHeaders,
  objectIdPattern,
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

/**
 * Byte budget for one `cat-file --batch` read of blobs or commits: stays safely below `git.ts`'s
 * 256 MiB `maxBuffer` limit while packing thousands of ordinary records into one Git call.
 */
export const maxBytesPerRead = 192 * 1024 * 1024;
/** Byte budget for one chunk of historical store trees so peak memory stays bounded. */
export const maxTreeBytesPerRead = 64 * 1024 * 1024;
/** Fallback record count when exact blob sizes are unavailable (`30 * 8 MiB = 240 MiB < 256 MiB`). */
export const recordsPerRead = 30;
/** Upper bound for one `cat-file --batch` header line (`<64-hex> blob <digits>\n`) + trailing `\n`. */
const batchEntryOverhead = 96;
/** Exact blob byte sizes learned during `readStoreEntries` / `readStoreSnapshot` for the same map. */
const entryBlobSizes = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, number>>();

const digestName = /^[0-9a-f]{64}$/u;
const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/u;
const batchHeader = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (0|[1-9][0-9]{0,14})$/u;
const casAttempts = 8;
const commitBatchSize = 500;
const treeBatchSize = 64;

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
  const headers = await objectHeaders(store, [...new Set(entries.values())]);
  const sizes = new Map<string, number>();
  for (const object of entries.values()) {
    const info = headers.get(object);
    if (info?.type !== 'blob') throw new VerifyRefusal(broken);
    sizes.set(object, info.size);
  }
  entryBlobSizes.set(entries, sizes);
  return entries;
}

function verifyGitObjectHash(oid: string, type: 'commit' | 'tree', bytes: Buffer): boolean {
  const algorithm = oid.length === 64 ? 'sha256' : 'sha1';
  const actual = createHash(algorithm)
    .update(`${type} ${bytes.length}\0`, 'utf8')
    .update(bytes)
    .digest('hex');
  return actual === oid;
}

async function readBatchSlice(
  store: DigestStore,
  ids: readonly string[],
  expectedType: 'commit' | 'tree',
  broken: BrokenStore,
): Promise<Map<string, Buffer>> {
  let answer: { readonly code: number; readonly stdout: Buffer };
  try {
    answer = await runGit(
      store,
      ['cat-file', '--batch'],
      Buffer.from(`${ids.join('\n')}\n`, 'utf8'),
    );
  } catch (error) {
    if (error instanceof VerifyRefusal && error.code === 'git_failed' && ids.length > 1) {
      const mid = ids.length >> 1;
      const merged = await readBatchSlice(store, ids.slice(0, mid), expectedType, broken);
      for (const [oid, bytes] of await readBatchSlice(store, ids.slice(mid), expectedType, broken))
        merged.set(oid, bytes);
      return merged;
    }
    throw error;
  }
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const result = new Map<string, Buffer>();
  const raw = answer.stdout;
  let offset = 0;
  for (const expected of ids) {
    const lineEnd = raw.indexOf(0x0a, offset);
    if (lineEnd < 0) throw new VerifyRefusal(broken);
    let header: string;
    try {
      header = decodeText(raw.subarray(offset, lineEnd));
    } catch {
      throw new VerifyRefusal(broken);
    }
    offset = lineEnd + 1;
    if (header === `${expected} missing`) throw new VerifyRefusal('git_failed');
    const match = batchHeader.exec(header);
    if (!match || match[1] !== expected || match[2] !== expectedType)
      throw new VerifyRefusal(broken);
    const size = Number(match[3]);
    if (
      !Number.isSafeInteger(size) ||
      offset + size + 1 > raw.length ||
      raw[offset + size] !== 0x0a
    )
      throw new VerifyRefusal(broken);
    const bytes = raw.subarray(offset, offset + size);
    offset += size + 1;
    if (!verifyGitObjectHash(expected, expectedType, bytes)) throw new VerifyRefusal(broken);
    result.set(expected, bytes);
  }
  if (offset !== raw.length) throw new VerifyRefusal(broken);
  return result;
}

function packByBytes(
  ids: readonly string[],
  sizes: ReadonlyMap<string, number>,
  byteLimit: number,
  unknownCost: number,
): string[][] {
  const batches: string[][] = [];
  let index = 0;
  while (index < ids.length) {
    const part: string[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    while (index < ids.length) {
      const id = ids[index]!;
      const cost = seen.has(id) ? 0 : (sizes.get(id) ?? unknownCost) + batchEntryOverhead;
      if (part.length > 0 && bytes + cost > byteLimit) break;
      part.push(id);
      seen.add(id);
      bytes += cost;
      index += 1;
    }
    batches.push(part);
  }
  return batches;
}

async function readBatchObjects(
  store: DigestStore,
  ids: readonly string[],
  expectedType: 'commit' | 'tree',
  fastCount: number,
  broken: BrokenStore,
  oidLength: number,
  byteLimit: number = maxBytesPerRead,
): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (ids.length === 0) return result;
  const unique = [...new Set(ids)];
  if (!unique.every((oid) => objectIdPattern.test(oid) && oid.length === oidLength))
    throw new VerifyRefusal(broken);
  if (unique.length <= fastCount && byteLimit === maxBytesPerRead) {
    return readBatchSlice(store, unique, expectedType, broken);
  }
  const headers = await objectHeaders(store, unique);
  const sizes = new Map<string, number>();
  for (const [oid, info] of headers) sizes.set(oid, info.size);
  for (const slice of packByBytes(unique, sizes, byteLimit, 8 * 1024 * 1024)) {
    for (const [oid, bytes] of await readBatchSlice(store, slice, expectedType, broken))
      result.set(oid, bytes);
  }
  return result;
}

const MODE_100644 = Buffer.from('100644', 'utf8');

function isLowerHexAscii(bytes: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i]!;
    if (!((byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66))) return false;
  }
  return true;
}

function parseStoreTree(
  bytes: Buffer,
  hashBytes: number,
  broken: BrokenStore,
): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    if (space === -1) throw new VerifyRefusal(broken);
    if (space - offset !== 6 || !bytes.subarray(offset, space).equals(MODE_100644))
      throw new VerifyRefusal(broken);
    const nul = bytes.indexOf(0x00, space + 1);
    if (nul === -1 || nul + 1 + hashBytes > bytes.length) throw new VerifyRefusal(broken);
    if (nul - (space + 1) !== 64 || !isLowerHexAscii(bytes, space + 1, nul))
      throw new VerifyRefusal(broken);
    const name = bytes.subarray(space + 1, nul).toString('utf8');
    if (!digestName.test(name) || entries.has(name)) throw new VerifyRefusal(broken);
    const blob = bytes.subarray(nul + 1, nul + 1 + hashBytes).toString('hex');
    entries.set(name, blob);
    offset = nul + 1 + hashBytes;
  }
  return entries;
}

function parseCommitHeader(
  text: string,
  oidLength: number,
): { readonly tree: string; readonly parents: readonly string[] } | null {
  const end = text.indexOf('\n\n');
  if (end < 0) return null;
  const headers = text.slice(0, end).split('\n');
  const first = headers[0];
  if (first === undefined || !first.startsWith('tree ')) return null;
  const tree = first.slice(5);
  if (!objectIdPattern.test(tree) || tree.length !== oidLength) return null;
  const parents: string[] = [];
  let index = 1;
  while (index < headers.length && headers[index]!.startsWith('parent ')) {
    const parent = headers[index]!.slice(7);
    if (!objectIdPattern.test(parent) || parent.length !== oidLength) return null;
    parents.push(parent);
    index += 1;
  }
  for (; index < headers.length; index += 1) if (headers[index]!.startsWith('parent ')) return null;
  return { tree, parents };
}

async function checkTreesInBatches(
  store: DigestStore,
  tipEntries: ReadonlyMap<string, string>,
  chain: readonly {
    readonly id: string;
    readonly tree: string;
    readonly parents: readonly string[];
    readonly epoch?: number;
  }[],
  skipTreeOid: string | null,
  oidLength: number,
  broken: BrokenStore,
  recordAdded: boolean,
  preloadedTreeSizes?: ReadonlyMap<string, number>,
  confirmedParent?: { readonly id: string; readonly entries: ReadonlyMap<string, string> },
): Promise<Map<string, string>> {
  const hashBytes = oidLength / 2;
  const added = new Map<string, string>();
  const remainingChildren = new Map<string, number>();
  for (const commit of chain)
    for (const parent of commit.parents)
      remainingChildren.set(parent, (remainingChildren.get(parent) ?? 0) + 1);
  // Only trees still needed to verify a descendant commit are retained across chunks (1 for linear history).
  const retainedTrees = new Map<string, ReadonlyMap<string, string>>();
  if (confirmedParent !== undefined) retainedTrees.set(confirmedParent.id, confirmedParent.entries);
  const allTreeIds = [...new Set(chain.map((c) => c.tree).filter((oid) => oid !== skipTreeOid))];
  if (!allTreeIds.every((oid) => objectIdPattern.test(oid) && oid.length === oidLength))
    throw new VerifyRefusal(broken);
  const treeSizes = new Map<string, number>();
  if (preloadedTreeSizes !== undefined) {
    for (const [oid, size] of preloadedTreeSizes) treeSizes.set(oid, size);
  } else if (allTreeIds.length > treeBatchSize) {
    const headers = await objectHeaders(store, allTreeIds);
    for (const [oid, info] of headers) treeSizes.set(oid, info.size);
  }
  // Process historical trees in byte-bounded chunks from oldest to newest (reverse topo order) so
  // every parent is verified before every child without holding all historical trees in memory.
  let end = chain.length;
  while (end > 0) {
    let start = end;
    const chunkTreeIds: string[] = [];
    const seenTrees = new Set<string>();
    let chunkBytes = 0;
    while (start > 0) {
      const oid = chain[start - 1]!.tree;
      const isNew = oid !== skipTreeOid && !seenTrees.has(oid);
      const cost = isNew ? (treeSizes.get(oid) ?? 0) + batchEntryOverhead : 0;
      if (start < end && chunkBytes + cost > maxTreeBytesPerRead) break;
      start -= 1;
      if (isNew) {
        seenTrees.add(oid);
        chunkTreeIds.push(oid);
        chunkBytes += cost;
      }
    }
    const chunkObjects =
      chunkTreeIds.length === 0
        ? new Map<string, Buffer>()
        : await readBatchSlice(store, chunkTreeIds, 'tree', broken);
    const chunkParsed = new Map<string, ReadonlyMap<string, string>>();
    if (skipTreeOid !== null) chunkParsed.set(skipTreeOid, tipEntries);
    for (const [oid, bytes] of chunkObjects) {
      const older = parseStoreTree(bytes, hashBytes, broken);
      for (const [digest, blob] of older)
        if (tipEntries.get(digest) !== blob) throw new VerifyRefusal(broken);
      chunkParsed.set(oid, older);
    }
    for (let i = end - 1; i >= start; i -= 1) {
      const commit = chain[i]!;
      const current = chunkParsed.get(commit.tree)!;
      for (const parent of commit.parents) {
        const parentTree = retainedTrees.get(parent);
        if (parentTree === undefined) throw new VerifyRefusal(broken);
        for (const [digest, blob] of parentTree)
          if (current.get(digest) !== blob) throw new VerifyRefusal(broken);
        const left = remainingChildren.get(parent)! - 1;
        if (left === 0) retainedTrees.delete(parent);
        else remainingChildren.set(parent, left);
      }
      if ((remainingChildren.get(commit.id) ?? 0) > 0) retainedTrees.set(commit.id, current);
      if (!recordAdded) continue;
      const epoch = commit.epoch;
      if (epoch === undefined) continue;
      const date = new Date(epoch * 1000);
      const at =
        Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999
          ? date.toISOString()
          : undefined;
      if (at === undefined) continue;
      for (const digest of current.keys()) if (!added.has(digest)) added.set(digest, at);
    }
    end = start;
  }
  return added;
}

/**
 * Checks that the store only ever grew: every commit the tip reaches holds no entry that any
 * successor or the tip's tree lacks or names with another blob, and no shallow boundary hides an
 * ancestor commit. Commits and trees are read in bounded `cat-file --batch` passes and
 * hash-verified against their IDs.
 */
export async function checkStoreHistory(
  store: DigestStore,
  tip: string,
  entries: ReadonlyMap<string, string>,
  broken: BrokenStore,
): Promise<void> {
  if (!objectIdPattern.test(tip)) throw new VerifyRefusal(broken);
  const listing = await gitText(store, ['rev-list', '--topo-order', tip]);
  const commits = listing.split('\n').filter((line) => line.length > 0);
  if (
    commits.length === 0 ||
    !commits.every((commit) => objectIdPattern.test(commit) && commit.length === tip.length)
  )
    throw new VerifyRefusal(broken);
  const commitSet = new Set(commits);
  const commitObjects = await readBatchObjects(
    store,
    commits,
    'commit',
    commitBatchSize,
    broken,
    tip.length,
  );
  const chain: {
    readonly id: string;
    readonly tree: string;
    readonly parents: readonly string[];
  }[] = [];
  for (const commit of commits) {
    let text: string;
    try {
      text = decodeText(commitObjects.get(commit)!);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const parsed = parseCommitHeader(text, tip.length);
    if (parsed === null || parsed.parents.some((parent) => !commitSet.has(parent)))
      throw new VerifyRefusal(broken);
    chain.push({ id: commit, tree: parsed.tree, parents: parsed.parents });
  }
  await checkTreesInBatches(store, entries, chain, null, tip.length, broken, false);
}

// Author and committer of every store commit: the fixed identity of `git.ts`, at any time and
// time zone Git writes.
const storeSignature =
  /^Temrax verify <verify@temrax\.invalid> (?:0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/u;

/**
 * The tree, parent (`null` for the first commit of a chain) and committer epoch a raw commit in
 * the store form names, or `null` when it is no store commit: `tree`, at most one `parent`,
 * `author` and `committer` with the store's identity, then exactly `message` and its line end. Any
 * other header (a signature, an encoding) or text makes it another commit.
 */
function parseStoreCommit(
  text: string,
  message: string,
  oidLength: number,
): { readonly tree: string; readonly parent: string | null; readonly epoch: number } | null {
  const end = text.indexOf('\n\n');
  if (end < 0 || text.slice(end + 2) !== `${message}\n`) return null;
  const headers = text.slice(0, end).split('\n');
  const named = (line: string | undefined, name: string, form: RegExp) =>
    line !== undefined && line.startsWith(`${name} `) && form.test(line.slice(name.length + 1));
  if (!named(headers[0], 'tree', objectIdPattern)) return null;
  const tree = headers[0]!.slice(5);
  if (tree.length !== oidLength) return null;
  const hasParent = named(headers[1], 'parent', objectIdPattern);
  const parent = hasParent ? headers[1]!.slice(7) : null;
  if (parent !== null && parent.length !== oidLength) return null;
  const people = headers.slice(hasParent ? 2 : 1);
  if (
    people.length !== 2 ||
    !named(people[0], 'author', storeSignature) ||
    !named(people[1], 'committer', storeSignature)
  )
    return null;
  const epochMatch = / (0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/u.exec(people[1]!);
  if (!epochMatch) return null;
  return { tree, parent, epoch: Number(epochMatch[1]) };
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
  if (!objectIdPattern.test(tip)) throw new VerifyRefusal(broken);
  const listing = await gitText(store, ['rev-list', '--topo-order', tip]);
  const commits = listing.split('\n').filter((line) => line.length > 0);
  if (
    commits[0] !== tip ||
    !commits.every((commit) => objectIdPattern.test(commit) && commit.length === tip.length)
  )
    throw new VerifyRefusal(broken);
  const contents = await readBatchObjects(
    store,
    commits,
    'commit',
    commitBatchSize,
    broken,
    tip.length,
  );
  for (const [index, commit] of commits.entries()) {
    let text: string;
    try {
      text = decodeText(contents.get(commit)!);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const parsed = parseStoreCommit(text, message, tip.length);
    if (parsed === null || parsed.parent !== (commits[index + 1] ?? null))
      throw new VerifyRefusal(broken);
  }
}

/** A checked published store: its tip, tip entries (verified blobs) and optional addition instants. */
export interface StoreSnapshot {
  readonly tip: string | null;
  readonly entries: Map<string, string>;
  readonly added: Map<string, string>;
}

/**
 * Reads and verifies a published store in one batched pass: ref form, non-symbolic commit tip,
 * linear store commit chain (catching merges, foreign commits and shallow boundaries), tip tree
 * entries and blob object types, and monotonic historical trees. Nothing is remembered between two
 * calls.
 */
export async function readStoreSnapshot(
  store: DigestStore,
  message: string,
  broken: BrokenStore,
  options: { readonly recordAdded?: boolean; readonly confirmedTip?: string | null } = {},
): Promise<StoreSnapshot> {
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return { tip: null, entries: new Map(), added: new Map() };
  const confirmedTip =
    options.recordAdded === true ||
    options.confirmedTip === undefined ||
    options.confirmedTip === null ||
    !objectIdPattern.test(options.confirmedTip) ||
    options.confirmedTip.length !== tip.length
      ? null
      : options.confirmedTip;
  if (confirmedTip === tip) {
    const tipCommitBytes = (
      await readBatchObjects(store, [tip], 'commit', 1, broken, tip.length)
    ).get(tip)!;
    let tipCommitText: string;
    try {
      tipCommitText = decodeText(tipCommitBytes);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const parsedTip = parseStoreCommit(tipCommitText, message, tip.length);
    if (parsedTip === null) throw new VerifyRefusal(broken);
    const hashBytes = tip.length / 2;
    const tipTreeBytes = (
      await readBatchObjects(store, [parsedTip.tree], 'tree', 1, broken, tip.length)
    ).get(parsedTip.tree)!;
    const entries = parseStoreTree(tipTreeBytes, hashBytes, broken);
    const headers = await objectHeaders(store, [...new Set(entries.values())]);
    const sizes = new Map<string, number>();
    for (const object of entries.values()) {
      const info = headers.get(object);
      if (info?.type !== 'blob') throw new VerifyRefusal(broken);
      sizes.set(object, info.size);
    }
    entryBlobSizes.set(entries, sizes);
    return { tip, entries, added: new Map() };
  }
  let confirmedAncestor = false;
  if (confirmedTip !== null) {
    try {
      confirmedAncestor = await isAncestor(store, confirmedTip, tip);
    } catch {
      confirmedAncestor = false;
    }
  }
  const listing = await gitText(
    store,
    confirmedAncestor
      ? ['rev-list', '--topo-order', `${confirmedTip!}..${tip}`]
      : ['rev-list', '--topo-order', tip],
  );
  const commits = listing.split('\n').filter((line) => line.length > 0);
  if (
    commits[0] !== tip ||
    !commits.every((commit) => objectIdPattern.test(commit) && commit.length === tip.length)
  )
    throw new VerifyRefusal(broken);
  const commitIdsToRead = confirmedAncestor ? [...commits, confirmedTip!] : commits;
  const commitObjects = await readBatchObjects(
    store,
    commitIdsToRead,
    'commit',
    commitBatchSize,
    broken,
    tip.length,
  );
  const chain: {
    readonly id: string;
    readonly tree: string;
    readonly parents: readonly string[];
    readonly epoch: number;
  }[] = [];
  for (const [index, commit] of commits.entries()) {
    let text: string;
    try {
      text = decodeText(commitObjects.get(commit)!);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const parsed = parseStoreCommit(text, message, tip.length);
    const expectedParent = commits[index + 1] ?? (confirmedAncestor ? confirmedTip : null);
    if (parsed === null || parsed.parent !== expectedParent) throw new VerifyRefusal(broken);
    chain.push({
      id: commit,
      tree: parsed.tree,
      parents: parsed.parent === null ? [] : [parsed.parent],
      epoch: parsed.epoch,
    });
  }
  const hashBytes = tip.length / 2;
  const tipTreeOid = chain[0]!.tree;
  const tipTreeBytes = (
    await readBatchObjects(store, [tipTreeOid], 'tree', 1, broken, tip.length)
  ).get(tipTreeOid)!;
  const entries = parseStoreTree(tipTreeBytes, hashBytes, broken);
  // The mode says blob; the object itself must be one (a forged tree can name a tag). Also query
  // historical tree sizes in the same `batch-check` so `checkTreesInBatches` needs no extra call.
  const tipBlobOids = [...new Set(entries.values())];
  const histTreeOids = [...new Set(chain.map((c) => c.tree).filter((oid) => oid !== tipTreeOid))];
  const queryTreeSizes =
    histTreeOids.length > 0 &&
    histTreeOids.every((oid) => objectIdPattern.test(oid) && oid.length === tip.length);
  const headerTargets = queryTreeSizes
    ? [...new Set([...tipBlobOids, ...histTreeOids])]
    : tipBlobOids;
  const headers = await objectHeaders(store, headerTargets);
  const sizes = new Map<string, number>();
  for (const object of entries.values()) {
    const info = headers.get(object);
    if (info?.type !== 'blob') throw new VerifyRefusal(broken);
    sizes.set(object, info.size);
  }
  entryBlobSizes.set(entries, sizes);
  let preloadedTreeSizes: Map<string, number> | undefined;
  if (queryTreeSizes) {
    preloadedTreeSizes = new Map<string, number>();
    for (const oid of histTreeOids) {
      const info = headers.get(oid);
      if (info !== undefined) preloadedTreeSizes.set(oid, info.size);
    }
  }
  let confirmedParent:
    { readonly id: string; readonly entries: ReadonlyMap<string, string> } | undefined;
  if (confirmedAncestor) {
    let confirmedCommitText: string;
    try {
      confirmedCommitText = decodeText(commitObjects.get(confirmedTip!)!);
    } catch {
      throw new VerifyRefusal(broken);
    }
    const confirmedHeader = parseCommitHeader(confirmedCommitText, tip.length);
    if (confirmedHeader === null) throw new VerifyRefusal(broken);
    const confirmedEntries =
      confirmedHeader.tree === tipTreeOid
        ? entries
        : parseStoreTree(
            (
              await readBatchObjects(store, [confirmedHeader.tree], 'tree', 1, broken, tip.length)
            ).get(confirmedHeader.tree)!,
            hashBytes,
            broken,
          );
    confirmedParent = { id: confirmedTip!, entries: confirmedEntries };
  }
  const added = await checkTreesInBatches(
    store,
    entries,
    chain,
    tipTreeOid,
    tip.length,
    broken,
    options.recordAdded === true,
    preloadedTreeSizes,
    confirmedParent,
  );
  return { tip, entries, added };
}

/**
 * Reads the raw bytes of `digests` from `entries` in byte-bounded `cat-file --batch` calls (up to
 * `byteLimit`, default 192 MiB < Git's 256 MiB buffer), invoking `visit` in the caller's exact
 * order. Ordinary stores of 500–5,000 records fit in one call; large stores split cleanly without
 * hitting `maxBuffer`, and a refusal inside `visit` stops at once before reading later batches.
 */
export async function forEachStoreBlob(
  store: DigestStore,
  digests: readonly string[],
  entries: ReadonlyMap<string, string>,
  visit: (digest: string, bytes: Buffer) => void,
  byteLimit: number = maxBytesPerRead,
): Promise<void> {
  if (digests.length === 0) return;
  let sizes = entryBlobSizes.get(entries);
  if (!sizes) {
    const oids = [...new Set(digests.map((digest) => entries.get(digest)!))];
    const headers = await objectHeaders(store, oids);
    const learned = new Map<string, number>();
    for (const [oid, info] of headers) if (info.type === 'blob') learned.set(oid, info.size);
    sizes = learned;
  }
  let index = 0;
  while (index < digests.length) {
    const part: string[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    while (index < digests.length) {
      const digest = digests[index]!;
      const oid = entries.get(digest)!;
      const size = sizes.get(oid);
      const cost = seen.has(oid) ? 0 : (size ?? 8 * 1024 * 1024) + batchEntryOverhead;
      if (part.length > 0 && bytes + cost > byteLimit) break;
      part.push(digest);
      seen.add(oid);
      bytes += cost;
      index += 1;
    }
    const contents = await blobContents(
      store,
      part.map((digest) => entries.get(digest)!),
    );
    for (const digest of part) visit(digest, contents.get(entries.get(digest)!)!);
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
