// The VCS and CI contracts of the shared kernel (record 0012 decisions 2 and 7, record 0002
// decision 14): domain packages take these as parameters and never import an adapter; the entry
// layer builds the adapter and passes it in. `docs/design/vcs-contracts.md` describes the binding.

export type RevisionPair = Readonly<{ id: number; base: string; head: string }>;
/** `queued`: the request waits in a merge queue; `main` has not moved yet. */
export type PullState = 'draft' | 'ready' | 'queued' | 'merged';
export type PullRequest = RevisionPair & Readonly<{ version: 1; state: PullState }>;

/**
 * The states a merge decision was taken on: the request's base and head commits and the tree the
 * merge publishes, each a 40-character lowercase object ID.
 */
export type MergeRequest = RevisionPair & Readonly<{ tree: string }>;
/** `merged`: the bound head landed. `enqueued`: it waits in the platform's merge queue. */
export type MergeOutcome = 'merged' | 'enqueued';
export type MergeResult = Readonly<{ outcome: MergeOutcome; pull: PullRequest }>;

export interface Vcs {
  openDraft(pair: RevisionPair): Promise<PullRequest>;
  read(id: number): Promise<PullRequest>;
  ready(id: number): Promise<PullRequest>;
  /**
   * Merges or enqueues exactly the bound states. Checks the binding first, then the state, then
   * the target; a refusal changes neither the target branch nor the request.
   */
  merge(request: MergeRequest): Promise<MergeResult>;
}

export type RefusalReason =
  | 'invalid_input'
  | 'invalid_repository'
  | 'invalid_record'
  | 'missing_pr'
  | 'unknown_state'
  | 'duplicate_id'
  | 'wrong_state'
  | 'base_mismatch'
  | 'head_mismatch'
  | 'tree_mismatch'
  | 'stale_base'
  | 'non_fast_forward'
  | 'concurrent_edit';

export class AdapterRefusal extends Error {
  readonly reason: RefusalReason;

  constructor(reason: RefusalReason) {
    super(reason);
    this.name = 'AdapterRefusal';
    this.reason = reason;
  }
}

export type CiStatus = 'pending' | 'passed' | 'failed';

export interface Ci {
  status(head: string): Promise<CiStatus | 'disabled'>;
}

export interface Adapters {
  readonly vcs: Vcs;
  readonly ci: Ci;
}

export const disabledCi: Ci = { status: async () => 'disabled' };

export function localCi(status: (head: string) => Promise<CiStatus>): Ci {
  return { status };
}
