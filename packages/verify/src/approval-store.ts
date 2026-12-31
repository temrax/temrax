// Plan approvals as Git objects under `git.approvalRef` (REQ-VERIFY-006, record 0008 decision 4),
// in the form of `digest-store.ts`: one blob per record, named by the SHA-256 of its canonical bytes,
// added by compare-and-set on the ref; every approval stays reachable from the ref.
import type {
  BasePlan,
  ContractHead,
  PlanApproval,
  PlanScaffold,
  VerifyRecordKind,
  VerifyRecords,
} from '@temrax/schema/verify';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  canonicalJson,
  canonicalText,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
  sha256,
} from './canonical.ts';
import {
  addToStore,
  checkStoreRef,
  forEachStoreBlob,
  isDigestName,
  readStoreEntries,
  readStoreOrigin,
  readStoreSnapshot,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import { decodeText } from './git.ts';
import { PublishedStoreRefusal, VerifyRefusal } from './refusal.ts';

export interface ApprovalStore extends DigestStore {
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

const broken = 'approval_store_broken';

/** The one commit message the approval store writes. */
export const approvalStoreMessage = 'temrax plan approval';

/** The kinds of record an approval store holds: an approval and the records it names. */
export const approvalStoreKinds: readonly VerifyRecordKind[] = Object.freeze([
  'base-plan',
  'contract-head',
  'plan-approval',
  'plan-scaffold',
]);

/**
 * Stores an approval with the records it names and returns the approval's digest. The records must
 * belong together: the scaffold named by the approval, the base plan and contract head named by its
 * binding. Storing the same approval again changes nothing.
 */
export async function storeApproval(store: ApprovalStore, records: ApprovalRecords) {
  const { scaffold, approval } = records;
  if (
    approval.scaffold !== recordDigest(scaffold) ||
    canonicalJson(scaffold.binding) !== canonicalJson(approval.binding)
  )
    throw new VerifyRefusal('invalid_plan');
  await storePlan(store, records, approval);
  return recordDigest(approval);
}

/** The full selection names its counted scaffold instead of a human approval. */
export async function storeFullSelection(
  store: ApprovalStore,
  records: Omit<ApprovalRecords, 'approval'>,
) {
  await storePlan(store, records, null);
  return recordDigest(records.scaffold);
}

async function storePlan(
  store: ApprovalStore,
  { contract, basePlan, scaffold }: Omit<ApprovalRecords, 'approval'>,
  approval: PlanApproval | null,
) {
  if (
    scaffold.binding.basePlan !== recordDigest(basePlan) ||
    scaffold.binding.contract !== recordDigest(contract)
  )
    throw new VerifyRefusal('invalid_plan');
  await checkStoreRef(store, broken);
  // Nothing is stored that the record reader would refuse (claim 8 at the writing side).
  const texts = [
    checkedRecord(contract, 'contract-head'),
    checkedRecord(basePlan, 'base-plan'),
    checkedRecord(scaffold, 'plan-scaffold'),
    ...(approval ? [checkedRecord(approval, 'plan-approval')] : []),
  ].map((record) => canonicalText(record));
  await addToStore(store, { texts, message: approvalStoreMessage, broken });
}

/**
 * The first commit of the store, `null` before the first plan. Every later write stands on it, so it
 * names this store for good: another clone that stored its own first plan has another one.
 */
export async function approvalStoreOrigin(store: ApprovalStore): Promise<string | null> {
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  return tip === null ? null : readStoreOrigin(store, tip, broken);
}

/** Shows the bytes of each of these records that one tip of the store holds, checked against its digest. */
async function visitRecords(
  store: ApprovalStore,
  digests: Iterable<string>,
  visit: (digest: string, bytes: Buffer) => void,
): Promise<void> {
  const named = [...new Set(digests)].filter(isDigestName);
  if (named.length === 0) return;
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return;
  const entries = await readStoreEntries(store, tip, broken);
  const held = named.filter((digest) => entries.has(digest));
  await forEachStoreBlob(store, held, entries, (digest, bytes) => {
    if (sha256(bytes) !== digest) throw new VerifyRefusal('forged_record');
    visit(digest, bytes);
  });
}

/**
 * A blob under its own digest that is not the canonical text of a record of the kind was not written
 * by this store.
 */
function storedRecord<K extends VerifyRecordKind>(bytes: Buffer, kind: K): VerifyRecords[K] {
  try {
    return readCanonicalRecord(decodeText(bytes), kind);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new VerifyRefusal('forged_record');
    throw error;
  }
}

/**
 * Reads stored records of one kind by their digests, all from one tip of the store. The store does
 * not hold a digest that the answer leaves out. A blob whose bytes do not hash to its name, or that
 * is not the canonical text of a record of the kind, refuses the whole reading.
 */
export async function readStoredRecords<K extends VerifyRecordKind>(
  store: ApprovalStore,
  digests: Iterable<string>,
  kind: K,
): Promise<ReadonlyMap<string, VerifyRecords[K]>> {
  const records = new Map<string, VerifyRecords[K]>();
  await visitRecords(store, digests, (digest, bytes) => {
    records.set(digest, storedRecord(bytes, kind));
  });
  return records;
}

interface WantedRecord {
  readonly digest: string;
  readonly kind: VerifyRecordKind;
}
type RecordOf<W> = W extends { readonly kind: infer K extends VerifyRecordKind }
  ? VerifyRecords[K]
  : never;

/**
 * Reads records of several kinds together, all from one tip of the store and each as
 * `readStoredRecords` reads it; `null` for one that the store does not hold or nobody wants.
 */
export async function readRecordSet<const W extends Readonly<Record<string, WantedRecord | null>>>(
  store: ApprovalStore,
  wanted: W,
): Promise<{ readonly [N in keyof W]: RecordOf<W[N]> | null }> {
  const names = Object.entries(wanted);
  const found = new Map<string, VerifyRecords[VerifyRecordKind]>();
  await visitRecords(
    store,
    names.flatMap(([, record]) => (record === null ? [] : [record.digest])),
    (digest, bytes) => {
      for (const [name, record] of names)
        if (record?.digest === digest) found.set(name, storedRecord(bytes, record.kind));
    },
  );
  return Object.fromEntries(names.map(([name]) => [name, found.get(name) ?? null])) as {
    readonly [N in keyof W]: RecordOf<W[N]> | null;
  };
}

/** The stored record a digest names, read as `readStoredRecords` reads; `null` when there is none. */
export async function readStoredRecord<K extends VerifyRecordKind>(
  store: ApprovalStore,
  digest: string,
  kind: K,
): Promise<VerifyRecords[K] | null> {
  return (await readStoredRecords(store, [digest], kind)).get(digest) ?? null;
}

/** The approval a digest names, or `null` when the store holds none. */
export function readApproval(store: ApprovalStore, digest: string): Promise<PlanApproval | null> {
  return readStoredRecord(store, digest, 'plan-approval');
}

/** One record of a published approval store, read exactly, with its kind and digest. */
export type PublishedApprovalRecord = {
  [K in (typeof approvalStoreKinds)[number]]: {
    readonly digest: string;
    readonly kind: K;
    readonly record: VerifyRecords[K];
  };
}[(typeof approvalStoreKinds)[number]];

export interface PublishedApprovals {
  readonly tip: string | null;
  /** Every record of the store, sorted by digest. */
  readonly records: readonly PublishedApprovalRecord[];
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One stored entry read exactly: bytes under their digest, exact UTF-8, a canonical record of a kind the store holds. */
function publishedRecord(digest: string, bytes: Buffer): PublishedApprovalRecord {
  const unreadable = (code: string | null = null) =>
    new PublishedStoreRefusal('record_unreadable', digest, code);
  if (sha256(bytes) !== digest) throw unreadable();
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    throw unreadable();
  }
  let named: unknown;
  try {
    named = JSON.parse(text);
  } catch {
    throw unreadable('invalid_json');
  }
  const kind =
    typeof named === 'object' && named !== null && !Array.isArray(named)
      ? (named as { kind?: unknown }).kind
      : undefined;
  if (typeof kind !== 'string' || !approvalStoreKinds.includes(kind as VerifyRecordKind))
    throw unreadable('invalid_document');
  let record: VerifyRecords[VerifyRecordKind];
  try {
    record = parseVerifyRecord(text, kind as VerifyRecordKind);
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) throw unreadable(error.code);
    throw error;
  }
  if (canonicalText(record) !== text) throw unreadable();
  return { digest, kind, record } as PublishedApprovalRecord;
}

/**
 * The approval store as it may be published (`docs/design/published-records.md`): every commit the
 * tip reaches in the store form with the store's message, a history that only grew, and every entry
 * a canonical record of a kind the store holds, named by its digest. Anything else refuses the whole
 * store with `PublishedStoreRefusal`.
 */
export async function readPublishedApprovals(
  store: ApprovalStore,
  options: { readonly confirmedTip?: string | null } = {},
): Promise<PublishedApprovals> {
  try {
    const { tip, entries } = await readStoreSnapshot(store, approvalStoreMessage, broken, options);
    if (tip === null) return { tip, records: [] };
    const sorted = [...entries.keys()].sort();
    const records: PublishedApprovalRecord[] = [];
    await forEachStoreBlob(store, sorted, entries, (digest, bytes) => {
      records.push(publishedRecord(digest, bytes));
    });
    return { tip, records };
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
    throw new PublishedStoreRefusal(error.code === broken ? 'store_broken' : 'git_failed');
  }
}
