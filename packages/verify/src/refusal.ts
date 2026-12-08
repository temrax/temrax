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
