export type RevisionPair = Readonly<{ id: number; base: string; head: string }>;
export type PullState = 'draft' | 'ready' | 'merged';
export type PullRequest = RevisionPair & Readonly<{ version: 1; state: PullState }>;

export interface Vcs {
  openDraft(pair: RevisionPair): Promise<PullRequest>;
  read(id: number): Promise<PullRequest>;
  ready(id: number): Promise<PullRequest>;
  merge(id: number): Promise<PullRequest>;
}

export type RefusalReason =
  | 'invalid_input'
  | 'invalid_repository'
  | 'invalid_record'
  | 'missing_pr'
  | 'unknown_state'
  | 'duplicate_id'
  | 'wrong_state'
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
