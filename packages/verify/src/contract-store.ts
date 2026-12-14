// Authorized contract revisions under `evidence.git.contractRef` (REQ-GATE-016, REQ-PROD-016): the
// contract head a delivery is bound to, in a store of the form of `digest-store.ts` that only grows.
// Each version-2 head is one revision of its package, names its predecessor by digest and its
// authorizer; the package's contract is the last revision of a whole chain. A revision that narrows
// its predecessor counts only with a listed approver, so a candidate cannot silently drop a risk tag
// or a surface, and verify and the gate share one digest for the bound head.
import { operationSettings, type EffectiveConfig } from '@temrax/core/config';
import { isListedPerson } from '@temrax/core/vcs';
import type { ContractHead, ContractHeadV2 } from '@temrax/schema/verify';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  canonicalJson,
  canonicalText,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
} from './canonical.ts';
import {
  addToStore,
  checkStoreChain,
  checkStoreHistory,
  checkStoreRef,
  readStoreBlob,
  readStoreEntries,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import { decodeText } from './git.ts';
import { PublishedStoreRefusal, VerifyRefusal } from './refusal.ts';

/** A single-user delivery gets its scope from the protected base. The subject and
 * evidence still identify the exact pull request, commits and tree. Nothing is stored. */
export function repositoryHead(): ContractHeadV2 {
  return {
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'REPOSITORY',
    scope: 'repository',
    risks: [],
    criteria: [],
    protective: false,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: null },
  };
}

export function usesRepositoryHead(config: EffectiveConfig, digest: string): boolean {
  return (
    operationSettings(config).mode === 'single-user' && digest === recordDigest(repositoryHead())
  );
}

/** The contract store; `ref` is `evidence.git.contractRef` of the base's configuration. */
export type ContractStore = DigestStore;
/** A stored revision: the head and the digest of its canonical bytes. */
export interface ContractRevision {
  readonly head: ContractHeadV2;
  readonly digest: string;
}
export type ContractChain =
  | {
      readonly outcome: 'authorized';
      readonly latest: ContractRevision;
      readonly revisions: readonly ContractRevision[];
    }
  | { readonly outcome: 'none' }
  | {
      readonly outcome: 'unauthorized';
      /** The first failing revision under the requested refusal order. */
      readonly revision: number;
      readonly reason: 'chain_broken' | 'approver_unlisted' | 'narrowing_unapproved';
    };
/** How verify may use a contract head as the input of a delivery. */
export type ContractCheck =
  | { readonly outcome: 'bound'; readonly digest: string }
  | { readonly outcome: 'legacy' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'contract_unauthorized' | 'contract_superseded';
    };

const broken = 'contract_store_broken';

const contains = (larger: readonly string[], smaller: readonly string[]) =>
  smaller.every((value) => larger.includes(value));

/**
 * Whether `next` keeps everything of `previous` and only adds: the same scope; every risk tag;
 * `protective` not lowered; every criterion with every test; every surface with its mode and
 * criterion and every path and baseline entry. Anything else narrows the contract.
 */
export function isAddendum(previous: ContractHeadV2, next: ContractHeadV2): boolean {
  if (canonicalJson(previous.scope) !== canonicalJson(next.scope)) return false;
  if (!contains(next.risks, previous.risks)) return false;
  if (previous.protective && !next.protective) return false;
  for (const criterion of previous.criteria) {
    const kept = next.criteria.find((entry) => entry.id === criterion.id);
    if (kept === undefined || !contains(kept.tests, criterion.tests)) return false;
  }
  for (const surface of previous.surfaces) {
    const kept = next.surfaces.find((entry) => entry.id === surface.id);
    if (
      kept === undefined ||
      kept.mode !== surface.mode ||
      kept.criterion !== surface.criterion ||
      !contains(kept.paths, surface.paths) ||
      !contains(kept.baseline, surface.baseline)
    )
      return false;
  }
  return true;
}

/**
 * The package's chain among `revisions`: one head per revision 1..N, each naming the digest of the
 * one before; an approver authorizer is always listed, and a revision that is no pure addendum of
 * its predecessor needs one. Publication must detect a broken link or an unapproved narrowing
 * even after an unlisted approver, since only the latter refusal is local to the package.
 */
export function resolveChain(
  revisions: readonly ContractRevision[],
  contractPackage: string,
  approvers: readonly string[],
  refusalOrder: 'first' | 'integrity-first' = 'first',
): ContractChain {
  const own = revisions.filter((revision) => revision.head.package === contractPackage);
  if (own.length === 0) return { outcome: 'none' };
  const ordered = [...own].sort((left, right) => left.head.revision - right.head.revision);
  let unlisted: number | undefined;
  for (const [index, current] of ordered.entries()) {
    const { head } = current;
    const previous = index === 0 ? null : ordered[index - 1]!;
    // The first revision at which the chain breaks: a missing one, a second head of a revision, or
    // a head that names another predecessor.
    if (head.revision !== index + 1 || head.previous !== (previous?.digest ?? null))
      return {
        outcome: 'unauthorized',
        revision: Math.min(head.revision, index + 1),
        reason: 'chain_broken',
      };
    if (
      head.authorizer.role === 'approver' &&
      !isListedPerson(head.authorizer.account, approvers)
    ) {
      unlisted ??= head.revision;
      if (refusalOrder === 'first') break;
    }
    if (
      previous !== null &&
      head.authorizer.role !== 'approver' &&
      !isAddendum(previous.head, head)
    )
      return { outcome: 'unauthorized', revision: head.revision, reason: 'narrowing_unapproved' };
  }
  if (unlisted !== undefined)
    return { outcome: 'unauthorized', revision: unlisted, reason: 'approver_unlisted' };
  return { outcome: 'authorized', latest: ordered.at(-1)!, revisions: ordered };
}

/** Every stored revision; an entry that is no canonical version-2 head breaks the store. */
async function readRevisions(
  store: ContractStore,
  entries: ReadonlyMap<string, string>,
): Promise<ContractRevision[]> {
  const revisions: ContractRevision[] = [];
  for (const [digest, blob] of entries) {
    const bytes = await readStoreBlob(store, digest, blob);
    let head: ContractHead;
    try {
      head = readCanonicalRecord(decodeText(bytes), 'contract-head');
    } catch (error) {
      if (error instanceof VerifyRefusal) throw new VerifyRefusal('forged_record');
      throw error;
    }
    if (head.schemaVersion !== 2) throw new VerifyRefusal('forged_record');
    revisions.push({ head, digest });
  }
  return revisions;
}

/** The revisions the tip holds, once its history is checked to have only grown. */
async function revisionsAt(
  store: ContractStore,
  tip: string | null,
  entries: ReadonlyMap<string, string>,
): Promise<ContractRevision[]> {
  if (tip === null) return [];
  await checkStoreHistory(store, tip, entries, broken);
  return readRevisions(store, entries);
}

async function storedRevisions(store: ContractStore): Promise<ContractRevision[]> {
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return [];
  return revisionsAt(store, tip, await readStoreEntries(store, tip, broken));
}

/** The commit message of every write of the contract store. */
export const contractStoreMessage = 'temrax contract revision';

/** The contract store in the form it is published in: its tip, and every revision of it. */
export interface PublishedContracts {
  readonly tip: string | null;
  readonly revisions: readonly ContractRevision[];
}

/**
 * One stored entry read exactly: bytes that hash to the digest it is named by, exact UTF-8, a head
 * the contract head reader takes, of version 2, whose canonical text the bytes are. Anything else
 * is `record_unreadable` with the digest and, where the reader refused, the reader's code.
 */
async function publishedRevision(
  store: ContractStore,
  digest: string,
  blob: string,
): Promise<ContractRevision> {
  const unreadable = (code: string | null = null) =>
    new PublishedStoreRefusal('record_unreadable', digest, code);
  let bytes: Buffer;
  try {
    bytes = await readStoreBlob(store, digest, blob);
  } catch (error) {
    if (error instanceof VerifyRefusal && error.code === 'forged_record') throw unreadable();
    throw error;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw unreadable();
  }
  let head: ContractHead;
  try {
    head = parseVerifyRecord(text, 'contract-head');
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) throw unreadable(error.code);
    throw error;
  }
  if (head.schemaVersion !== 2 || canonicalText(head) !== text) throw unreadable();
  return { head, digest };
}

/**
 * The contract store as it may be published (`docs/design/published-records.md`): every commit
 * the tip reaches in the store form with the store's message (`checkStoreChain`), a history that
 * only grew, and every entry a canonical version-2 head named by its digest. Anything else
 * refuses the whole store with `PublishedStoreRefusal`.
 */
export async function readPublishedContracts(store: ContractStore): Promise<PublishedContracts> {
  try {
    await checkStoreRef(store, broken);
    const tip = await readStoreTip(store, broken);
    if (tip === null) return { tip, revisions: [] };
    const entries = await readStoreEntries(store, tip, broken);
    await checkStoreChain(store, tip, contractStoreMessage, broken);
    await checkStoreHistory(store, tip, entries, broken);
    const revisions: ContractRevision[] = [];
    for (const [digest, blob] of [...entries].sort(([left], [right]) => (left < right ? -1 : 1)))
      revisions.push(await publishedRevision(store, digest, blob));
    return { tip, revisions };
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
    throw new PublishedStoreRefusal(error.code === broken ? 'store_broken' : 'git_failed');
  }
}

/** The package's authorized contract as the store holds it now, with `approvers` of the base. */
export async function authorizedContract(
  store: ContractStore,
  contractPackage: string,
  approvers: readonly string[],
): Promise<ContractChain> {
  return resolveChain(await storedRevisions(store), contractPackage, approvers);
}

/**
 * Stores `head` as the next revision of its package and returns its digest. Only a head that the
 * readers would then take as the package's authorized contract is added: the next revision of a
 * whole chain, authorized as the chain rules say. Anything else refuses `invalid_contract`.
 */
export async function storeContract(
  store: ContractStore,
  head: ContractHeadV2,
  approvers: readonly string[],
): Promise<string> {
  await checkStoreRef(store, broken);
  // Nothing is stored that the record reader would refuse (claim 8 at the writing side).
  let checked: ContractHead;
  try {
    checked = checkedRecord(head, 'contract-head');
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new VerifyRefusal('invalid_contract');
    throw error;
  }
  if (checked.schemaVersion !== 2) throw new VerifyRefusal('invalid_contract');
  const text = canonicalText(checked);
  const digest = recordDigest(checked);
  await addToStore(store, {
    texts: [text],
    message: contractStoreMessage,
    broken,
    admit: async (tip, entries) => {
      const revisions = await revisionsAt(store, tip, entries);
      const before = resolveChain(revisions, head.package, approvers);
      if (before.outcome === 'unauthorized') throw new VerifyRefusal('invalid_contract');
      // A head stored already counts only while it is still the package's contract.
      if (entries.has(digest)) {
        if (before.outcome !== 'authorized' || before.latest.digest !== digest)
          throw new VerifyRefusal('invalid_contract');
        return;
      }
      const after = resolveChain([...revisions, { head, digest }], head.package, approvers);
      if (after.outcome !== 'authorized' || after.latest.digest !== digest)
        throw new VerifyRefusal('invalid_contract');
    },
  });
  return digest;
}

/**
 * Whether verify may plan with `head`. A version-1 head reads as before (`legacy`): it declares no
 * surfaces and is never authorized, which the gate treats as unknown. A version-2 head must be its
 * package's authorized contract in `store`, the contract store of the base's configuration; without
 * one (a base before version 5) no version-2 head is authorized.
 */
export async function checkContract(
  store: ContractStore | null,
  head: ContractHead,
  approvers: readonly string[],
): Promise<ContractCheck> {
  if (head.schemaVersion === 1) return { outcome: 'legacy' };
  if (store === null) return { outcome: 'refused', reason: 'contract_unauthorized' };
  const digest = recordDigest(head);
  const chain = await authorizedContract(store, head.package, approvers);
  if (chain.outcome !== 'authorized')
    return { outcome: 'refused', reason: 'contract_unauthorized' };
  if (chain.latest.digest === digest) return { outcome: 'bound', digest };
  // An older revision of a whole chain was authorized once and is superseded by an addendum.
  return chain.revisions.some((revision) => revision.digest === digest)
    ? { outcome: 'refused', reason: 'contract_superseded' }
    : { outcome: 'refused', reason: 'contract_unauthorized' };
}

/** Why a carried contract chain cannot stand in for the store (row M7.6f). */
export type CarriedChainReason =
  /** The carried heads do not include the bound head, or it is no version-2 head. */
  | 'chain_missing'
  /** The carried heads are not the package's authorized chain with the bound head as its latest. */
  | 'chain_unauthorized'
  /** The store does not read back exactly the carried chain, or it cannot be read or written. */
  | 'chain_mismatch';

export type CarriedChain =
  | { readonly outcome: 'ready'; readonly written: boolean }
  | { readonly outcome: 'refused'; readonly reason: CarriedChainReason };

/**
 * Makes a contract store hold the chain the trusted planner carried (row M7.6f): job V's checkout
 * holds the group commit's objects and no record, so its `checkContract` needs the bound head's
 * chain. `heads` are the carried contract heads; those of the bound head's package must include
 * it and be that package's authorized chain under `approvers` with the bound head as the latest
 * revision. A store without a tip gets them in revision order through `storeContract`; a store with
 * a tip is not written. Either way the package's chain is read back through `authorizedContract`
 * and must be exactly the carried one, digest by digest in revision order. `checkContract` then
 * runs on the store unchanged.
 */
export async function installCarriedChain(
  store: ContractStore,
  heads: readonly ContractHead[],
  bound: string,
  approvers: readonly string[],
): Promise<CarriedChain> {
  const boundHead = heads.find((head) => recordDigest(head) === bound);
  if (boundHead === undefined || boundHead.schemaVersion !== 2)
    return { outcome: 'refused', reason: 'chain_missing' };
  // Records travel by digest: a head given twice is one record, not a second head of its revision.
  const byDigest = new Map<string, ContractHeadV2>();
  for (const head of heads)
    if (head.schemaVersion === 2 && head.package === boundHead.package)
      byDigest.set(recordDigest(head), head);
  const chain: ContractRevision[] = [...byDigest].map(([digest, head]) => ({ head, digest }));
  const carried = resolveChain(chain, boundHead.package, approvers);
  if (carried.outcome !== 'authorized' || carried.latest.digest !== bound)
    return { outcome: 'refused', reason: 'chain_unauthorized' };
  let written = false;
  try {
    if ((await readPublishedContracts(store)).tip === null) {
      for (const revision of carried.revisions)
        await storeContract(store, revision.head as ContractHeadV2, approvers);
      written = true;
    }
    const stored = await authorizedContract(store, boundHead.package, approvers);
    if (
      stored.outcome !== 'authorized' ||
      stored.revisions.length !== carried.revisions.length ||
      stored.revisions.some(
        (revision, index) => revision.digest !== carried.revisions[index]!.digest,
      )
    )
      return { outcome: 'refused', reason: 'chain_mismatch' };
  } catch (error) {
    if (error instanceof VerifyRefusal || error instanceof PublishedStoreRefusal)
      return { outcome: 'refused', reason: 'chain_mismatch' };
    throw error;
  }
  return { outcome: 'ready', written };
}
