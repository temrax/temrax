import type { AccountReader } from '@temrax/core/vcs';
import type { StoredGovernanceRecord } from '@temrax/core/governance-store';
import type { JobResult, ViewBinding } from '@temrax/router';
import type { ReadProfile, RoleResult, Verdict } from '@temrax/schema/governance';
import type { Assigned, SwitchChain } from './types.ts';

/** What a finished review job is bound to; values between Temrax modules. */
export interface VerdictInput {
  readonly content: import('./content.ts').ReviewContent;
  /** Required to attest a team result. */
  readonly vcs?: AccountReader;
  /** The answer of `assignReview` the job was assigned by. */
  readonly assigned: Assigned;
  /** The router's request binding the job was sent with. */
  readonly request: ViewBinding;
  /** The router's job result. */
  readonly job: JobResult;
  /** The first profile of the job and the job's switches. */
  readonly chain: SwitchChain;
  /** The read confinement the job ran under. */
  readonly readProfile: ReadProfile;
  /** The repository's name at its VCS, such as `owner/name`. */
  readonly repository: string;
  readonly pullRequest: number;
  readonly round: number;
}

export type VerdictRefusalCode =
  | 'account_unavailable'
  | 'review_unconfigured'
  | 'ref_collision'
  | 'job_not_finished'
  | 'binding_mismatch'
  | 'switch_chain_invalid'
  | 'requested_ineligible'
  | 'fallback_ineligible'
  | 'invalid_record'
  | 'round_taken'
  | 'store_refused';

export type VerdictReadRefusalCode = 'store_refused' | 'round_conflict';

/** A refusal with its structured reason (REQ-CORE-012). */
export interface VerdictRefused<C extends string = VerdictRefusalCode> {
  readonly status: 'refused';
  readonly reason: { readonly code: C; readonly detail: Readonly<Record<string, unknown>> };
}

export interface VerdictWritten {
  readonly status: 'written';
  readonly digest: string;
  readonly record: Verdict;
  /** The store held this verdict already; nothing moved. */
  readonly repeated: boolean;
}

export type VerdictWrite = VerdictWritten | VerdictRefused;

/** The pull request whose verdicts are read. */
export interface ReviewedPullRequest {
  readonly repository: string;
  readonly pullRequest: number;
}

export interface VerdictsRead {
  readonly status: 'read';
  /** Sorted by role and round. */
  readonly verdicts: readonly StoredGovernanceRecord<'verdict'>[];
}

export type VerdictRead = VerdictsRead | VerdictRefused<VerdictReadRefusalCode>;

/** What a finished QA or role job is bound to: the verdict's input and the job's operation. */
export type RoleResultInput =
  | (VerdictInput & { readonly operation: 'role' })
  | (Omit<VerdictInput, 'content'> & { readonly operation: 'qa' });

export interface RoleResultWritten {
  readonly status: 'written';
  readonly digest: string;
  readonly record: RoleResult;
  /** The store held this result already; nothing moved. */
  readonly repeated: boolean;
}

/** The writer's refusals are the verdict writer's, with the same codes. */
export type RoleResultWrite = RoleResultWritten | VerdictRefused;

export interface RoleResultsRead {
  readonly status: 'read';
  /** Sorted by role and round. */
  readonly results: readonly StoredGovernanceRecord<'role-result'>[];
}

export type RoleResultRead = RoleResultsRead | VerdictRefused<VerdictReadRefusalCode>;

/** The pull request now, as the validity of a verdict is judged against it (REQ-REVIEW-006). */
export interface CurrentReview {
  readonly head: string;
  readonly base: string;
  /**
   * The router's view of the verdict's own pair (`binding.base`, `binding.head`), built again under
   * the release rules in force now.
   */
  readonly view: { readonly sha256: string; readonly paths: readonly string[] };
  /** The paths whose entries differ between `binding.base` and `base`. */
  readonly baseChanges: readonly string[];
  /** The paths whose entries differ between `binding.head` and `head`. */
  readonly headChanges: readonly string[];
}

export type StaleReason = 'head_changed' | 'view_changed' | 'base_moved_in_view';

export interface StaleCause {
  readonly code: StaleReason;
  /** Sorted, unique: the paths this reason asks the same role to review. */
  readonly paths: readonly string[];
}

export type Validity =
  | { readonly status: 'effective'; readonly request?: boolean }
  | {
      readonly status: 'stale';
      /** Changing the required set needs the full scope even when the delta is readable. */
      readonly requiredPathsChanged?: true;
      /** In the order head, view, base. */
      readonly reasons: readonly StaleCause[];
      /** The role that reviews again, and the sorted union of the reasons' paths. */
      readonly delta: { readonly role: string; readonly paths: readonly string[] };
    };
