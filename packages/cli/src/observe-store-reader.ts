// Batched reader for published digest stores (`refs/temrax/contracts`, `approvals`, `verdicts`,
// `decisions`). Enforces the exact invariants of `@temrax/verify` (`checkStoreRef`, `readStoreTip`,
// `checkStoreChain`, `checkStoreHistory`, blob-type check, SHA-256 and canonical record checks)
// using one `git cat-file --batch` call each for commits, trees, and blobs instead of spawning
// `git ls-tree` per historical commit and `git cat-file` per record.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  governanceRefs,
  parseGovernanceRecord,
  type GovernanceRecordKind,
  type GovernanceRecords,
} from '@temrax/schema/governance';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type ContractHead,
  type VerifyRecordKind,
  type VerifyRecords,
} from '@temrax/schema/verify';
import {
  approvalStoreKinds,
  approvalStoreMessage,
  canonicalText,
  contractStoreMessage,
  gitEnvironment,
  gitSettings,
  PublishedStoreRefusal,
  sha256,
  storeMessage,
  type ContractRevision,
  type GitRepository,
  type PublishedApprovalRecord,
} from '@temrax/verify';

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const DIGEST_NAME = /^[0-9a-f]{64}$/u;
const STORE_SIGNATURE =
  /^Temrax verify <verify@temrax\.invalid> (?:0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/u;
const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const COMMIT_BATCH_SIZE = 500;
const TREE_BATCH_SIZE = 64;
const BLOB_BATCH_SIZE = 256;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function verifyGitObjectHash(oid: string, type: string, bytes: Buffer): boolean {
  const algorithm = oid.length === 64 ? 'sha256' : 'sha1';
  const actual = createHash(algorithm)
    .update(`${type} ${bytes.length}\0`, 'utf8')
    .update(bytes)
    .digest('hex');
  return actual === oid;
}

interface GitOutput {
  readonly code: number | null;
  readonly stdout: Buffer;
}

function runGit(
  target: GitRepository,
  args: readonly string[],
  input?: Buffer,
): Promise<GitOutput> {
  if (!isAbsolute(target.git)) return Promise.reject(new PublishedStoreRefusal('git_failed'));
  return new Promise<GitOutput>((resolve) => {
    const child = execFile(
      target.git,
      [...gitSettings, ...args],
      {
        cwd: target.repository,
        env: gitEnvironment(),
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: MAX_BATCH_BYTES,
        killSignal: 'SIGKILL',
      },
      (error, stdout) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        if (error === null) resolve({ code: 0, stdout: out });
        else resolve({ code: typeof error.code === 'number' ? error.code : null, stdout: out });
      },
    );
    if (input === undefined) return;
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

function decodeUtf8(bytes: Buffer): string {
  return decoder.decode(bytes);
}

async function readBatchSlice(
  target: GitRepository,
  ids: readonly string[],
): Promise<Map<string, { readonly type: string; readonly bytes: Buffer }>> {
  const answer = await runGit(
    target,
    ['cat-file', '--batch'],
    Buffer.from(`${ids.join('\n')}\n`, 'utf8'),
  );
  if (answer.code !== 0) {
    if (answer.code === null && ids.length > 1) {
      const mid = ids.length >> 1;
      const merged = await readBatchSlice(target, ids.slice(0, mid));
      for (const [oid, obj] of await readBatchSlice(target, ids.slice(mid))) merged.set(oid, obj);
      return merged;
    }
    throw new PublishedStoreRefusal('git_failed');
  }
  const result = new Map<string, { readonly type: string; readonly bytes: Buffer }>();
  const raw = answer.stdout;
  let offset = 0;
  for (const expected of ids) {
    const nl = raw.indexOf(10, offset);
    if (nl === -1) throw new PublishedStoreRefusal('store_broken');
    const header = raw.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header === `${expected} missing` || header.endsWith(' missing'))
      throw new PublishedStoreRefusal('store_broken');
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (
      parts.length !== 3 ||
      parts[0] !== expected ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size + 1 > raw.length ||
      raw[offset + size] !== 10
    )
      throw new PublishedStoreRefusal('store_broken');
    const type = parts[1]!;
    const bytes = raw.subarray(offset, offset + size);
    offset += size + 1;
    if (!verifyGitObjectHash(expected, type, bytes))
      throw new PublishedStoreRefusal('store_broken');
    result.set(expected, { type, bytes });
  }
  if (offset !== raw.length) throw new PublishedStoreRefusal('store_broken');
  return result;
}

async function readBatchObjects(
  target: GitRepository,
  ids: readonly string[],
  chunkSize: number,
): Promise<Map<string, { readonly type: string; readonly bytes: Buffer }>> {
  const result = new Map<string, { readonly type: string; readonly bytes: Buffer }>();
  if (ids.length === 0) return result;
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += chunkSize) {
    const slice = unique.slice(start, start + chunkSize);
    for (const [oid, obj] of await readBatchSlice(target, slice)) result.set(oid, obj);
  }
  return result;
}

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
  if (!named(headers[0], 'tree', OBJECT_ID)) return null;
  const tree = headers[0]!.slice(5);
  if (tree.length !== oidLength) return null;
  const hasParent = named(headers[1], 'parent', OBJECT_ID);
  const parent = hasParent ? headers[1]!.slice(7) : null;
  if (parent !== null && parent.length !== oidLength) return null;
  const people = headers.slice(hasParent ? 2 : 1);
  if (
    people.length !== 2 ||
    !named(people[0], 'author', STORE_SIGNATURE) ||
    !named(people[1], 'committer', STORE_SIGNATURE)
  )
    return null;
  const epochMatch = / (0|[1-9][0-9]{0,15}) [+-][0-9]{4}$/u.exec(people[1]!);
  if (!epochMatch) return null;
  return { tree, parent, epoch: Number(epochMatch[1]) };
}

function parseStoreTree(bytes: Buffer, hashBytes: number): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    if (space === -1) throw new PublishedStoreRefusal('store_broken');
    const mode = bytes.subarray(offset, space).toString('utf8');
    if (mode !== '100644') throw new PublishedStoreRefusal('store_broken');
    const nul = bytes.indexOf(0x00, space + 1);
    if (nul === -1 || nul + 1 + hashBytes > bytes.length)
      throw new PublishedStoreRefusal('store_broken');
    const name = bytes.subarray(space + 1, nul).toString('utf8');
    if (!DIGEST_NAME.test(name) || entries.has(name))
      throw new PublishedStoreRefusal('store_broken');
    const blob = bytes.subarray(nul + 1, nul + 1 + hashBytes).toString('hex');
    entries.set(name, blob);
    offset = nul + 1 + hashBytes;
  }
  return entries;
}

interface StoreSnapshot {
  readonly tip: string | null;
  readonly entries: ReadonlyMap<string, string>;
  readonly blobs: ReadonlyMap<string, Buffer>;
  readonly added: ReadonlyMap<string, string>;
}

async function readStoreSnapshot(
  target: GitRepository,
  ref: string,
  message: string,
): Promise<StoreSnapshot> {
  const checkRef = await runGit(target, ['check-ref-format', ref]);
  if (checkRef.code !== 0 || !ref.startsWith('refs/'))
    throw new PublishedStoreRefusal('store_broken');

  const refuseSymbolic = async () => {
    const symbolic = await runGit(target, ['symbolic-ref', '--quiet', ref]);
    if (symbolic.code !== 1) throw new PublishedStoreRefusal('store_broken');
  };
  const listed = await runGit(target, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    ref,
  ]);
  let refText: string | null = null;
  try {
    if (listed.code === 0) refText = decodeUtf8(listed.stdout);
  } catch {
    // Non-UTF-8 listing handled identically to failed listing.
  }
  if (refText === null) {
    await refuseSymbolic();
    throw new PublishedStoreRefusal('git_failed');
  }
  let tip: string | null = null;
  for (const line of refText.split('\n')) {
    const [name, object, type, symref] = line.split('\0');
    if (name !== ref) continue;
    if (symref || type !== 'commit' || !OBJECT_ID.test(object ?? ''))
      throw new PublishedStoreRefusal('store_broken');
    tip = object!;
    break;
  }
  if (tip === null) {
    await refuseSymbolic();
    return { tip: null, entries: new Map(), blobs: new Map(), added: new Map() };
  }

  const revList = await runGit(target, ['rev-list', '--topo-order', tip]);
  if (revList.code !== 0) throw new PublishedStoreRefusal('git_failed');
  let revText: string;
  try {
    revText = decodeUtf8(revList.stdout);
  } catch {
    throw new PublishedStoreRefusal('store_broken');
  }
  const commits = revText.split('\n').filter((line) => line.length > 0);
  if (
    commits[0] !== tip ||
    !commits.every((commit) => OBJECT_ID.test(commit) && commit.length === tip!.length)
  )
    throw new PublishedStoreRefusal('store_broken');

  const commitObjects = await readBatchObjects(target, commits, COMMIT_BATCH_SIZE);
  const chain: { readonly tree: string; readonly epoch: number }[] = [];
  for (const [index, commit] of commits.entries()) {
    const obj = commitObjects.get(commit);
    if (!obj || obj.type !== 'commit') throw new PublishedStoreRefusal('store_broken');
    let text: string;
    try {
      text = decodeUtf8(obj.bytes);
    } catch {
      throw new PublishedStoreRefusal('store_broken');
    }
    const parsed = parseStoreCommit(text, message, tip.length);
    if (!parsed || parsed.parent !== (commits[index + 1] ?? null))
      throw new PublishedStoreRefusal('store_broken');
    chain.push({ tree: parsed.tree, epoch: parsed.epoch });
  }

  const hashBytes = tip.length / 2;
  const tipTreeOid = chain[0]!.tree;
  const tipTreeObj = (await readBatchObjects(target, [tipTreeOid], 1)).get(tipTreeOid);
  if (!tipTreeObj || tipTreeObj.type !== 'tree') throw new PublishedStoreRefusal('store_broken');
  const tipEntries = parseStoreTree(tipTreeObj.bytes, hashBytes);

  // Process historical trees in bounded chunks from oldest to newest so a long store history never
  // exceeds the Git stdout buffer or holds all historical trees in memory at once.
  const added = new Map<string, string>();
  for (let end = chain.length; end > 0; end -= TREE_BATCH_SIZE) {
    const start = Math.max(0, end - TREE_BATCH_SIZE);
    const chunkTreeIds: string[] = [];
    for (let i = start; i < end; i += 1) {
      const oid = chain[i]!.tree;
      if (oid !== tipTreeOid) chunkTreeIds.push(oid);
    }
    const chunkObjects = await readBatchObjects(target, chunkTreeIds, TREE_BATCH_SIZE);
    const chunkParsed = new Map<string, Map<string, string>>([[tipTreeOid, tipEntries]]);
    for (const [oid, obj] of chunkObjects) {
      if (obj.type !== 'tree') throw new PublishedStoreRefusal('store_broken');
      const older = parseStoreTree(obj.bytes, hashBytes);
      for (const [digest, blob] of older)
        if (tipEntries.get(digest) !== blob) throw new PublishedStoreRefusal('store_broken');
      chunkParsed.set(oid, older);
    }
    for (let i = end - 1; i >= start; i -= 1) {
      const date = new Date(chain[i]!.epoch * 1000);
      const at =
        Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999
          ? date.toISOString()
          : undefined;
      if (!at) continue;
      for (const digest of chunkParsed.get(chain[i]!.tree)!.keys())
        if (!added.has(digest)) added.set(digest, at);
    }
  }

  const blobObjects = await readBatchObjects(target, [...tipEntries.values()], BLOB_BATCH_SIZE);
  const blobs = new Map<string, Buffer>();
  for (const [oid, obj] of blobObjects) {
    if (obj.type !== 'blob') throw new PublishedStoreRefusal('store_broken');
    blobs.set(oid, obj.bytes);
  }
  return { tip, entries: tipEntries, blobs, added };
}

function checkedBlobText(digest: string, bytes: Buffer): string {
  if (sha256(bytes) !== digest) throw new PublishedStoreRefusal('record_unreadable', digest, null);
  try {
    return decodeUtf8(bytes);
  } catch {
    throw new PublishedStoreRefusal('record_unreadable', digest, null);
  }
}

export async function readBatchedContracts(
  target: GitRepository,
  ref: string,
): Promise<{
  readonly tip: string | null;
  readonly revisions: readonly ContractRevision[];
  readonly added: ReadonlyMap<string, string>;
}> {
  const snapshot = await readStoreSnapshot(target, ref, contractStoreMessage);
  const revisions: ContractRevision[] = [];
  for (const [digest, blob] of [...snapshot.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const text = checkedBlobText(digest, snapshot.blobs.get(blob)!);
    let head: ContractHead;
    try {
      head = parseVerifyRecord(text, 'contract-head');
    } catch (error) {
      if (error instanceof VerifyRecordRefusal)
        throw new PublishedStoreRefusal('record_unreadable', digest, error.code);
      throw error;
    }
    if (head.schemaVersion !== 2 || canonicalText(head) !== text)
      throw new PublishedStoreRefusal('record_unreadable', digest, null);
    revisions.push({ head, digest });
  }
  return { tip: snapshot.tip, revisions, added: snapshot.added };
}

export async function readBatchedApprovals(
  target: GitRepository,
  ref: string,
): Promise<{
  readonly tip: string | null;
  readonly records: readonly PublishedApprovalRecord[];
  readonly added: ReadonlyMap<string, string>;
}> {
  const snapshot = await readStoreSnapshot(target, ref, approvalStoreMessage);
  const records: PublishedApprovalRecord[] = [];
  for (const [digest, blob] of [...snapshot.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const text = checkedBlobText(digest, snapshot.blobs.get(blob)!);
    let named: unknown;
    try {
      named = JSON.parse(text);
    } catch {
      throw new PublishedStoreRefusal('record_unreadable', digest, 'invalid_json');
    }
    const kind =
      typeof named === 'object' && named !== null && !Array.isArray(named)
        ? (named as { kind?: unknown }).kind
        : undefined;
    if (typeof kind !== 'string' || !approvalStoreKinds.includes(kind as VerifyRecordKind))
      throw new PublishedStoreRefusal('record_unreadable', digest, 'invalid_document');
    let record: VerifyRecords[VerifyRecordKind];
    try {
      record = parseVerifyRecord(text, kind as VerifyRecordKind);
    } catch (error) {
      if (error instanceof VerifyRecordRefusal)
        throw new PublishedStoreRefusal('record_unreadable', digest, error.code);
      throw error;
    }
    if (canonicalText(record) !== text)
      throw new PublishedStoreRefusal('record_unreadable', digest, null);
    records.push({ digest, kind, record } as PublishedApprovalRecord);
  }
  return { tip: snapshot.tip, records, added: snapshot.added };
}

export async function readBatchedGovernanceStore<K extends GovernanceRecordKind>(
  target: GitRepository,
  kind: K,
): Promise<{
  readonly tip: string | null;
  readonly records: readonly { readonly digest: string; readonly record: GovernanceRecords[K] }[];
  readonly added: ReadonlyMap<string, string>;
}> {
  const snapshot = await readStoreSnapshot(target, governanceRefs[kind], storeMessage(kind));
  const records: { readonly digest: string; readonly record: GovernanceRecords[K] }[] = [];
  for (const [digest, blob] of [...snapshot.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const text = checkedBlobText(digest, snapshot.blobs.get(blob)!);
    let record: GovernanceRecords[K];
    try {
      record = parseGovernanceRecord(text, kind);
    } catch (error) {
      if (error instanceof GovernanceRecordRefusal)
        throw new PublishedStoreRefusal('record_unreadable', digest, error.code);
      throw error;
    }
    if (canonicalGovernanceText(record) !== text)
      throw new PublishedStoreRefusal('record_unreadable', digest, null);
    records.push({ digest, record });
  }
  return { tip: snapshot.tip, records, added: snapshot.added };
}
