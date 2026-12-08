// The store contract of the governance records (record 0008 decision 7, record 0002 decision 14):
// review and the gate take a store as a parameter and never import its implementation; the entry
// layer builds it (verify's `gitGovernanceStore`) and passes it in. `docs/design/verdict-record.md`
// describes the store.
import type {
  GovernanceRecordKind,
  GovernanceRecordRefusalCode,
  GovernanceRecords,
} from '@temrax/schema/governance';

/** A record of the store and its name there: the SHA-256 of its canonical text. */
export interface StoredGovernanceRecord<K extends GovernanceRecordKind> {
  readonly digest: string;
  readonly record: GovernanceRecords[K];
}

/** What an addition stored: the record's digest, and whether the store held it already. */
export interface GovernanceStoreAddition {
  readonly digest: string;
  readonly repeated: boolean;
}

/** The records of one kind at the kind's fixed ref; only ever added to. */
export interface GovernanceStore<K extends GovernanceRecordKind> {
  readonly kind: K;
  /**
   * Every record of the store, sorted by digest, each read exactly. One entry that fails refuses
   * the whole list with `record_unreadable`; no entry is skipped.
   */
  list(): Promise<readonly StoredGovernanceRecord<K>[]>;
  /**
   * Adds the record's canonical text by compare-and-set on the store's tip. Before every attempt,
   * also when the record is stored already, `admit` sees the records as `list` reads them; a throw
   * from `admit` ends the write unchanged and reaches the caller as thrown. A stored record added
   * again moves nothing.
   */
  add(
    record: GovernanceRecords[K],
    admit?: (stored: readonly StoredGovernanceRecord<K>[]) => void,
  ): Promise<GovernanceStoreAddition>;
}

export type GovernanceStoreRefusalReason =
  'store_broken' | 'record_unreadable' | 'store_conflict' | 'git_failed';

/**
 * Why a store refused to list or add. For `record_unreadable`: the digest the entry is named by
 * (`null` for a record to add that has no canonical text) and, where the record reader refused, its
 * code.
 */
export class GovernanceStoreRefusal extends Error {
  readonly reason: GovernanceStoreRefusalReason;
  readonly digest: string | null;
  readonly refusal: GovernanceRecordRefusalCode | null;

  constructor(
    reason: GovernanceStoreRefusalReason,
    digest: string | null = null,
    refusal: GovernanceRecordRefusalCode | null = null,
  ) {
    super(reason);
    this.name = 'GovernanceStoreRefusal';
    this.reason = reason;
    this.digest = digest;
    this.refusal = refusal;
  }
}
