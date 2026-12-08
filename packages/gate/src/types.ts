import type { Validity } from '@temrax/review';
import type { Acceptance, BlockReason, RoleResult, Verdict } from '@temrax/schema/governance';
import type { ContractHead } from '@temrax/schema/verify';

/** The reason codes of the gate (REQ-CORE-012); `docs/design/gate.md` owns the list. */
export const reasonCodes = Object.freeze([
  'acceptance_missing',
  'acceptance_stale',
  'acceptance_unlisted',
  'assignment_missing',
  'binding_mismatch',
  'changes_requested',
  'content_omitted',
  'contract_unauthorized',
  'contract_unknown',
  'family_ineligible',
  'first_review_missing',
  'gate_unconfigured',
  'image_changed',
  'kinds_mixed',
  'non_strict_review',
  'record_stale',
  'result_blocked',
  'result_owner_needed',
  'role_unconfigured',
  'round_conflict',
  'state_unknown',
  'validity_unknown',
  'verify_contract_mismatch',
  'verify_missing',
  'verify_observing',
  'verify_stale',
] as const);
export type ReasonCode = (typeof reasonCodes)[number];

/** A block reason in the form of the gate decision record, with a code of the gate. */
export interface GateReason extends BlockReason {
  readonly code: ReasonCode;
}

/** One required assignment: needed by a path class, by risk tags, or both. */
export interface RequiredAssignment {
  readonly role: string;
  readonly paths: boolean;
  /** Sorted, unique risk tags of the contract that need the role. */
  readonly tags: readonly string[];
}
/** What the gate requires, derived from contract head, base configuration and diff only. */
export interface RequiredSet {
  /** Sorted by role, one entry per role. */
  readonly assignments: readonly RequiredAssignment[];
  /** Sorted, unique IDs of the surfaces that need an acceptance. */
  readonly acceptances: readonly string[];
}

/** The pull request and the merge tree a judgement is about. */
export interface Subject {
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  /** The merge tree. */
  readonly tree: string;
}

/** The delivery's contract head and whether the contract store authorizes it. */
export interface ContractInput {
  /** SHA-256 of the contract head record. */
  readonly digest: string;
  /** `null` when no readable head exists. */
  readonly head: ContractHead | null;
  /** Whether the head is its package's contract in the store the base configuration names. */
  readonly authorized: boolean;
}

/** The answer of verify's `recheck` on the merge commit. */
export type RecheckAnswer =
  { readonly outcome: 'holds' } | { readonly outcome: 'stale'; readonly reason: string };

/** The green record the delivery is bound to, with its recheck on the merge commit. */
export interface VerifyInput {
  /** SHA-256 of the green record. */
  readonly digest: string;
  /** The run's effect level; `observing` is a verify result with `gateValid: null`. */
  readonly mode: 'observing' | 'required';
  /** The contract digest of the green record's plan binding. */
  readonly contract: string;
  readonly recheck: RecheckAnswer;
}

/**
 * The answer of `readProfileStanding` of `@temrax/review` on the record's read profile. A local copy
 * of that type until the review package exports it; then it is imported from there.
 */
export type ReadProfileStanding =
  | { readonly counts: true; readonly disclosure: 'non-strict-read-review' | null }
  | { readonly counts: false; readonly reason: 'non_strict_unaccepted' };

/**
 * The answer of `verdictValidity` of `@temrax/review` on a record's binding, or `unknown` when the
 * composition could not compute it (the view of the record's pair or a Git read failed).
 */
export type GateValidity = Validity | { readonly status: 'unknown' };

/** A record the gate received, by digest, with the answers the composition computed for it. */
export interface Received<R> {
  readonly digest: string;
  readonly record: R;
  readonly validity: GateValidity;
  readonly standing: ReadProfileStanding;
}

/** A stored acceptance by digest. */
export interface ReceivedAcceptance {
  readonly digest: string;
  readonly record: Acceptance;
}

/** A surface's image (`docs/design/gate.md`, "Surfaces and their image"). */
export interface SurfaceImage {
  readonly id: string;
  readonly image: string;
}

/** What lands: the tree of the subject's head and each surface's image at the merge commit. */
export interface Landing {
  readonly headTree: string;
  readonly images: readonly SurfaceImage[];
}

export interface JudgementInput {
  readonly subject: Subject;
  /** Sorted paths the merge changes on the base: `changedPaths(base, merge commit)`. */
  readonly changed: readonly string[];
  readonly contract: ContractInput;
  /** `null` without a green record. */
  readonly verify: VerifyInput | null;
  readonly verdicts: readonly Received<Verdict>[];
  readonly results: readonly Received<RoleResult>[];
  readonly acceptances: readonly ReceivedAcceptance[];
  readonly landing: Landing;
}

export type GateDisclosure = 'non-strict-read-review' | 'same-family-review';

export interface Judgement {
  /** Exactly when `reasons` is empty. */
  readonly open: boolean;
  readonly required: RequiredSet;
  /** Sorted, unique digests of the records that counted. */
  readonly counted: {
    readonly verdicts: readonly string[];
    readonly results: readonly string[];
    readonly acceptances: readonly string[];
  };
  /** The green record's digest, or `null` without one. */
  readonly verify: string | null;
  /** Sorted, unique: the weaker guarantees of the counted records. */
  readonly disclosures: readonly GateDisclosure[];
  /** Unique, sorted by code, role, surface and record, `null` first. */
  readonly reasons: readonly GateReason[];
}
