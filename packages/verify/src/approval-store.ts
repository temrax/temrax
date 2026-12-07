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
import {
  canonicalJson,
  canonicalText,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
} from './canonical.ts';
import {
  addToStore,
  checkStoreRef,
  isDigestName,
  readStoreBlob,
  readStoreEntries,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import { decodeText } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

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
  await checkStoreRef(store, broken);
  // Nothing is stored that the record reader would refuse (claim 8 at the writing side).
  const texts = [
    checkedRecord(contract, 'contract-head'),
    checkedRecord(basePlan, 'base-plan'),
    checkedRecord(scaffold, 'plan-scaffold'),
    checkedRecord(approval, 'plan-approval'),
  ].map((record) => canonicalText(record));
  await addToStore(store, { texts, message: 'temrax plan approval', broken });
  return recordDigest(approval);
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
  if (!isDigestName(digest)) return null;
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return null;
  const blob = (await readStoreEntries(store, tip, broken)).get(digest);
  if (blob === undefined) return null;
  const bytes = await readStoreBlob(store, digest, blob);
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
