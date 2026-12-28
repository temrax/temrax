// Batched reader for published digest stores (`refs/temrax/contracts`, `approvals`, `verdicts`,
// `decisions`), built on `@temrax/verify/digest-store` so verification and observation share one
// implementation of commit-chain, tree-history and bounded blob reading.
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
  PublishedStoreRefusal,
  sha256,
  storeMessage,
  VerifyRefusal,
  type ContractRevision,
  type GitRepository,
  type PublishedApprovalRecord,
} from '@temrax/verify';
import {
  forEachStoreBlob,
  readStoreSnapshot,
  type BrokenStore,
  type DigestStore,
} from '@temrax/verify/digest-store';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkedBlobText(digest: string, bytes: Buffer): string {
  if (sha256(bytes) !== digest) throw new PublishedStoreRefusal('record_unreadable', digest, null);
  try {
    return decoder.decode(bytes);
  } catch {
    throw new PublishedStoreRefusal('record_unreadable', digest, null);
  }
}

async function readPublishedEntries(
  target: GitRepository,
  ref: string,
  message: string,
  broken: BrokenStore,
  visit: (digest: string, text: string) => void,
): Promise<{ readonly tip: string | null; readonly added: ReadonlyMap<string, string> }> {
  const store: DigestStore = { ...target, ref };
  try {
    const { tip, entries, added } = await readStoreSnapshot(store, message, broken, {
      recordAdded: true,
    });
    if (tip === null) return { tip: null, added };
    const sorted = [...entries.keys()].sort();
    await forEachStoreBlob(store, sorted, entries, (digest, bytes) => {
      visit(digest, checkedBlobText(digest, bytes));
    });
    return { tip, added };
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
    throw new PublishedStoreRefusal(error.code === broken ? 'store_broken' : 'git_failed');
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
  const revisions: ContractRevision[] = [];
  const { tip, added } = await readPublishedEntries(
    target,
    ref,
    contractStoreMessage,
    'contract_store_broken',
    (digest, text) => {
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
    },
  );
  return { tip, revisions, added };
}

export async function readBatchedApprovals(
  target: GitRepository,
  ref: string,
): Promise<{
  readonly tip: string | null;
  readonly records: readonly PublishedApprovalRecord[];
  readonly added: ReadonlyMap<string, string>;
}> {
  const records: PublishedApprovalRecord[] = [];
  const { tip, added } = await readPublishedEntries(
    target,
    ref,
    approvalStoreMessage,
    'approval_store_broken',
    (digest, text) => {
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
    },
  );
  return { tip, records, added };
}

export async function readBatchedGovernanceStore<K extends GovernanceRecordKind>(
  target: GitRepository,
  kind: K,
): Promise<{
  readonly tip: string | null;
  readonly records: readonly { readonly digest: string; readonly record: GovernanceRecords[K] }[];
  readonly added: ReadonlyMap<string, string>;
}> {
  const records: { readonly digest: string; readonly record: GovernanceRecords[K] }[] = [];
  const { tip, added } = await readPublishedEntries(
    target,
    governanceRefs[kind],
    storeMessage(kind),
    'governance_store_broken',
    (digest, text) => {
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
    },
  );
  return { tip, records, added };
}
