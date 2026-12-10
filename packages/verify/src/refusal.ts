/** Why verification refused to plan, store, read or admit; a refusal never starts anything. */
export type VerifyRefusalCode =
  | 'invalid_plan'
  | 'forged_record'
  | 'approval_store_broken'
  | 'contract_store_broken'
  | 'invalid_contract'
  | 'store_conflict'
  | 'git_failed'
  | 'candidate_source'
  | 'unresolvable_source'
  | 'unsafe_git_configuration'
  | 'tree_entry_refused'
  | 'folder_not_empty'
  | 'marker_store_broken'
  | 'governance_store_broken'
  | 'invalid_marker';

export class VerifyRefusal extends Error {
  readonly code: VerifyRefusalCode;

  constructor(code: VerifyRefusalCode) {
    super(code);
    this.name = 'VerifyRefusal';
    this.code = code;
  }
}

/** The reasons a store cannot be read in the form it is published in. */
export type PublishedStoreReason = 'store_broken' | 'record_unreadable' | 'git_failed';

/**
 * Why a store could not be read in the form it is published in (`docs/design/published-records.md`):
 * the store's form, chain or history (`store_broken`), one entry that is no record of the store
 * (`record_unreadable`, with the digest it is named by and the record reader's code where the reader
 * refused it), or Git.
 */
export class PublishedStoreRefusal extends Error {
  readonly reason: PublishedStoreReason;
  readonly digest: string | null;
  readonly refusal: string | null;

  constructor(
    reason: PublishedStoreReason,
    digest: string | null = null,
    refusal: string | null = null,
  ) {
    super(reason);
    this.name = 'PublishedStoreRefusal';
    this.reason = reason;
    this.digest = digest;
    this.refusal = refusal;
  }
}
