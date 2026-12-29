// The governance records (verdicts, role results, acceptances, gate decisions) as Git objects under
// their fixed refs, in the form of `digest-store.ts`: one commit chain per kind whose tree holds one
// blob per record, named by the SHA-256 of its canonical bytes, moved by compare-and-set and only
// ever added to. This is the Git implementation of `@temrax/core/governance-store`;
// `docs/design/verdict-record.md` describes it.
import {
  GovernanceStoreRefusal,
  type GovernanceStore,
  type GovernanceStoreRefusalReason,
  type StoredGovernanceRecord,
} from '@temrax/core/governance-store';
import {
  canonicalGovernanceText,
  GovernanceRecordRefusal,
  governanceRefs,
  VerdictLists,
  parseGovernanceRecord,
  type GovernanceRecordKind,
  type GovernanceRecords,
} from '@temrax/schema/governance';
import { sha256 } from './canonical.ts';
import {
  addToStore,
  checkStoreRef,
  forEachStoreBlob,
  readStoreEntries,
  readStoreSnapshot,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import { gitText, type GitRepository } from './git.ts';
import { PublishedStoreRefusal, VerifyRefusal } from './refusal.ts';

const broken = 'governance_store_broken';
// Exact UTF-8: a byte order mark stays in the text, so the reader refuses it.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const unreadable = (digest: string | null, refusal: GovernanceRecordRefusal['code'] | null) =>
  new GovernanceStoreRefusal('record_unreadable', digest, refusal);

/** A store's own refusals as the port's; any other throw (an `admit` refusal) passes unchanged. */
function portRefusal(error: unknown): unknown {
  if (!(error instanceof VerifyRefusal)) return error;
  const reasons: Partial<Record<VerifyRefusal['code'], GovernanceStoreRefusalReason>> = {
    [broken]: 'store_broken',
    store_conflict: 'store_conflict',
  };
  return new GovernanceStoreRefusal(reasons[error.code] ?? 'git_failed');
}

/**
 * The record a stored blob holds: its bytes hash to its name, are exact UTF-8, the record reader
 * accepts them, and they are exactly the canonical text of what it read (the only form a store
 * writes).
 */
function blobText(digest: string, bytes: Buffer): string {
  if (sha256(bytes) !== digest) throw unreadable(digest, null);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw unreadable(digest, null);
  }
  return text;
}

function checked<T>(digest: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) throw unreadable(digest, error.code);
    throw error;
  }
}

function storedRecord<K extends GovernanceRecordKind>(
  digest: string,
  text: string,
  kind: K,
  lists: VerdictLists,
): (() => StoredGovernanceRecord<K>) | null {
  if (kind === 'verdict' && VerdictLists.shared(text)) {
    const resolve = checked(digest, () => lists.read(text));
    if (!resolve) return null;
    return () => ({ digest, record: checked(digest, resolve) as GovernanceRecords[K] });
  }
  const record = checked(digest, () => parseGovernanceRecord(text, kind));
  if (canonicalGovernanceText(record) !== text) throw unreadable(digest, null);
  return () => ({ digest, record });
}

/** Every record of a tip's entries (blob by digest), sorted by digest, in bounded batches. */
async function readRecords<K extends GovernanceRecordKind>(
  store: DigestStore,
  entries: ReadonlyMap<string, string>,
  kind: K,
): Promise<StoredGovernanceRecord<K>[]> {
  const sorted = [...entries.keys()].sort();
  const lists = new VerdictLists();
  const pending: (() => StoredGovernanceRecord<K>)[] = [];
  await forEachStoreBlob(store, sorted, entries, (digest, bytes) => {
    const read = storedRecord(digest, blobText(digest, bytes), kind, lists);
    if (read) pending.push(read);
  });
  const orphan = lists.orphan();
  if (orphan) throw unreadable(orphan, null);
  return pending.map((read) => read());
}

/** The canonical text of a record to add, which the reader must accept as it is. */
function textToAdd<K extends GovernanceRecordKind>(record: GovernanceRecords[K], kind: K): string {
  let text: string;
  try {
    text = canonicalGovernanceText(record);
  } catch {
    // No JSON value: no text, so no digest.
    throw unreadable(null, 'invalid_document');
  }
  try {
    if (canonicalGovernanceText(parseGovernanceRecord(text, kind)) !== text)
      throw unreadable(sha256(text), 'invalid_document');
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) throw unreadable(sha256(text), error.code);
    throw error;
  }
  return text;
}

/** The commit message of every write of a kind's store. */
export const storeMessage = (kind: GovernanceRecordKind) => `temrax ${kind}`;

/** A store in the form it is published in: its tip, and every record of it. */
export interface PublishedGovernanceStore<K extends GovernanceRecordKind> {
  /** The commit the kind's ref names, `null` before the first write. */
  readonly tip: string | null;
  readonly records: readonly StoredGovernanceRecord<K>[];
}

/**
 * The kind's store as it may be published (`docs/design/published-records.md`): every commit the
 * tip reaches in the store form with the kind's message (`checkStoreChain`), a history that only
 * grew (`checkStoreHistory`), and every record of the tip read exactly. Anything else refuses the
 * whole store with `PublishedStoreRefusal`; nothing is skipped.
 */
export async function readPublishedGovernanceStore<K extends GovernanceRecordKind>(
  repository: GitRepository,
  kind: K,
  options: { readonly confirmedTip?: string | null } = {},
): Promise<PublishedGovernanceStore<K>> {
  const { tip, records } = await publishedRecords(repository, kind, options);
  return { tip, records };
}

/** Observation needs the commit that added each record, excluding list blobs. */
export function publishedReviewActivity<K extends GovernanceRecordKind>(
  repository: GitRepository,
  kind: K,
) {
  return publishedRecords(repository, kind, { recordAdded: true });
}

async function publishedRecords<K extends GovernanceRecordKind>(
  repository: GitRepository,
  kind: K,
  options: { readonly confirmedTip?: string | null; readonly recordAdded?: boolean },
) {
  const store: DigestStore = { ...repository, ref: governanceRefs[kind] };
  try {
    const { tip, entries, added } = await readStoreSnapshot(
      store,
      storeMessage(kind),
      broken,
      options,
    );
    // A confirmed tip limits the history walk only. Verify every blob at this tip.
    const records = tip === null ? [] : await readRecords(store, entries, kind);
    if (options.recordAdded && kind === 'verdict') {
      const digests = new Set(records.map(({ digest }) => digest));
      for (const digest of added.keys()) if (!digests.has(digest)) added.delete(digest);
    }
    return { tip, records, added };
  } catch (error) {
    const port = portRefusal(error);
    if (!(port instanceof GovernanceStoreRefusal)) throw port;
    if (port.reason === 'store_broken' || port.reason === 'record_unreadable')
      throw new PublishedStoreRefusal(port.reason, port.digest, port.refusal);
    throw new PublishedStoreRefusal('git_failed');
  }
}

/** The store of one kind's records in a repository, at the kind's fixed ref. */
export function gitGovernanceStore<K extends GovernanceRecordKind>(
  repository: GitRepository,
  kind: K,
): GovernanceStore<K> {
  const store: DigestStore = {
    repository: repository.repository,
    git: repository.git,
    ref: governanceRefs[kind],
  };
  const list = async (): Promise<StoredGovernanceRecord<K>[]> => {
    try {
      await checkStoreRef(store, broken);
      const tip = await readStoreTip(store, broken);
      if (tip === null) return [];
      return await readRecords(store, await readStoreEntries(store, tip, broken), kind);
    } catch (error) {
      throw portRefusal(error);
    }
  };
  const add = async (
    record: GovernanceRecords[K],
    admit?: (stored: readonly StoredGovernanceRecord<K>[]) => void,
  ) => {
    const text = textToAdd(record, kind);
    const digest = sha256(text);
    let repeated = false;
    try {
      await addToStore(store, {
        texts: [text],
        message: storeMessage(kind),
        broken,
        admit: async (tip, entries) => {
          const stored = tip === null ? [] : await readRecords(store, entries, kind);
          // Every stored blob hashes to its name, so an entry under this digest holds this text.
          repeated = entries.has(digest);
          admit?.(stored);
        },
      });
    } catch (error) {
      throw portRefusal(error);
    }
    return { digest, repeated };
  };
  return Object.freeze({ kind, list, add });
}

/** Immutable verdict or role entries in append order. A digest sort and timestamps
 * cannot establish which of two interleaved replacement PRs was assessed first. */
export async function reviewHistory<K extends 'verdict' | 'role-result'>(
  repository: GitRepository,
  kind: K,
): Promise<StoredGovernanceRecord<K>[]> {
  const store = { ...repository, ref: governanceRefs[kind] };
  try {
    await checkStoreRef(store, broken);
    const tip = await readStoreTip(store, broken);
    if (tip === null) return [];
    const entries = await readStoreEntries(store, tip, broken);
    const rows = await readRecords(store, entries, kind);
    const records = new Map(rows.map((row) => [row.digest, row]));
    const commits = await gitText(store, ['rev-list', '--reverse', tip]);
    const names = await gitText(
      store,
      [
        'diff-tree',
        '--stdin',
        '--root',
        '--no-renames',
        '--no-commit-id',
        '--name-only',
        '--diff-filter=A',
      ],
      Buffer.from(commits),
    );
    const ordered = names.split('\n').filter(Boolean);
    // The entry set includes validated shared lists. They are not review rounds.
    if (
      ordered.length !== entries.size ||
      new Set(ordered).size !== entries.size ||
      ordered.some((name) => !entries.has(name))
    )
      throw new VerifyRefusal(broken);
    return ordered.flatMap((name) => records.get(name) ?? []);
  } catch (error) {
    throw portRefusal(error);
  }
}
