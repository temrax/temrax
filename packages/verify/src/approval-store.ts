// Plan approvals as Git objects under `git.approvalRef` (REQ-VERIFY-006, record 0008 decision 4).
// The ref names a commit whose tree holds one blob per stored record, each entry named by the
// SHA-256 of its canonical bytes. A new approval adds its records in a new commit on top of the
// previous tip and moves the ref with a compare-and-set on the old value; every approval stays
// reachable from the ref, so garbage collection never discards one.
import type {
  BasePlan,
  ContractHead,
  PlanApproval,
  PlanScaffold,
  VerifyRecordKind,
  VerifyRecords,
} from '@temrax/schema/verify';
import {
  canonicalJson,
  canonicalText,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
  sha256,
} from './canonical.ts';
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

export interface ApprovalStore extends GitRepository {
  /** The approval ref from the evidence settings, `git.approvalRef`. */
  readonly ref: string;
}
/** An approval and every record it names by digest. */
export interface ApprovalRecords {
  readonly contract: ContractHead;
  readonly basePlan: BasePlan;
  readonly scaffold: PlanScaffold;
  readonly approval: PlanApproval;
}

const digestName = /^[0-9a-f]{64}$/u;
const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/u;
const casAttempts = 8;

async function checkRef(store: ApprovalStore): Promise<void> {
  const answer = await runGit(store, ['check-ref-format', store.ref]);
  if (answer.code !== 0 || !store.ref.startsWith('refs/'))
    throw new VerifyRefusal('approval_store_broken');
}

/** The commit the ref names, `null` before the first approval; anything else is broken. */
async function readTip(store: ApprovalStore): Promise<string | null> {
  // A symbolic ref, even one whose target is missing (which `for-each-ref` skips), is broken.
  const symbolic = await runGit(store, ['symbolic-ref', '--quiet', store.ref]);
  if (symbolic.code !== 1) throw new VerifyRefusal('approval_store_broken');
  const listing = await gitText(store, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    store.ref,
  ]);
  for (const line of listing.split('\n')) {
    const [name, object, type, target] = line.split('\0');
    if (name !== store.ref) continue;
    if (target) throw new VerifyRefusal('approval_store_broken');
    if (type !== 'commit' || !objectIdPattern.test(object ?? ''))
      throw new VerifyRefusal('approval_store_broken');
    return object!;
  }
  return null;
}

/** The entries of the tip's tree by digest; any other entry form means the store is broken. */
async function readEntries(store: ApprovalStore, tip: string): Promise<Map<string, string>> {
  const listing = await gitText(store, ['ls-tree', '-z', '--full-tree', tip]);
  const entries = new Map<string, string>();
  for (const entry of listing.split('\0').filter((text) => text.length > 0)) {
    const match = entryForm.exec(entry);
    // A raw tree can name one entry twice; only the last would remain in the map.
    if (!match || entries.has(match[2]!)) throw new VerifyRefusal('approval_store_broken');
    entries.set(match[2]!, match[1]!);
  }
  // The mode says blob; the object itself must be one (a forged tree can name a tag).
  const types = await objectTypes(store, [...new Set(entries.values())]);
  for (const object of entries.values())
    if (types.get(object) !== 'blob') throw new VerifyRefusal('approval_store_broken');
  return entries;
}

async function zeroId(store: ApprovalStore): Promise<string> {
  const format = (await gitText(store, ['rev-parse', '--show-object-format'])).trim();
  if (format === 'sha1') return '0'.repeat(40);
  if (format === 'sha256') return '0'.repeat(64);
  throw new VerifyRefusal('git_failed');
}

async function writeBlob(store: ApprovalStore, text: string): Promise<string> {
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

/**
 * Stores an approval with the records it names and returns the approval's digest. The records must
 * belong together: the scaffold named by the approval, the base plan and contract head named by its
 * binding. Storing the same approval again changes nothing.
 */
export async function storeApproval(store: ApprovalStore, records: ApprovalRecords) {
  const { contract, basePlan, scaffold, approval } = records;
  if (
    approval.scaffold !== recordDigest(scaffold) ||
    approval.binding.basePlan !== recordDigest(basePlan) ||
    approval.binding.contract !== recordDigest(contract) ||
    canonicalJson(scaffold.binding) !== canonicalJson(approval.binding)
  )
    throw new VerifyRefusal('invalid_plan');
  await checkRef(store);
  // Nothing is stored that the record reader would refuse (claim 8 at the writing side).
  const texts = [
    checkedRecord(contract, 'contract-head'),
    checkedRecord(basePlan, 'base-plan'),
    checkedRecord(scaffold, 'plan-scaffold'),
    checkedRecord(approval, 'plan-approval'),
  ].map((record) => canonicalText(record));
  const blobs = new Map<string, string>();
  for (const text of texts) blobs.set(sha256(text), await writeBlob(store, text));
  for (let attempt = 0; attempt < casAttempts; attempt += 1) {
    const tip = await readTip(store);
    const entries = tip === null ? new Map<string, string>() : await readEntries(store, tip);
    if ([...blobs].every(([digest, blob]) => entries.get(digest) === blob))
      return recordDigest(approval);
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
      await gitText(store, [
        'commit-tree',
        '--no-gpg-sign',
        tree,
        ...parents,
        '-m',
        'temrax plan approval',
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
    if (moved.code === 0) return recordDigest(approval);
    // Another writer moved the ref first: read its tip again and add to it.
    if ((await readTip(store)) === tip) throw new VerifyRefusal('git_failed');
  }
  throw new VerifyRefusal('store_conflict');
}

/**
 * Reads a stored record by its digest; `null` when the store holds none. A blob whose bytes do not
 * hash to its name, or that is not the canonical text of a record of the kind, refuses.
 */
export async function readStoredRecord<K extends VerifyRecordKind>(
  store: ApprovalStore,
  digest: string,
  kind: K,
): Promise<VerifyRecords[K] | null> {
  if (!digestName.test(digest)) return null;
  await checkRef(store);
  const tip = await readTip(store);
  if (tip === null) return null;
  const blob = (await readEntries(store, tip)).get(digest);
  if (blob === undefined) return null;
  const bytes = await blobBytes(store, blob);
  if (sha256(bytes) !== digest) throw new VerifyRefusal('forged_record');
  // A blob under its own digest that is not the canonical text of a record of the kind was not
  // written by this store.
  try {
    return readCanonicalRecord(decodeText(bytes), kind);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new VerifyRefusal('forged_record');
    throw error;
  }
}

/** The approval a digest names, or `null` when the store holds none. */
export function readApproval(store: ApprovalStore, digest: string): Promise<PlanApproval | null> {
  return readStoredRecord(store, digest, 'plan-approval');
}
