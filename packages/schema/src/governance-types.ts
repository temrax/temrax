/**
 * The records review and the gate decide from (REQ-GATE-003): records only, never comment text.
 * Each kind has its own schema and version; `docs/design/governance-records.md` describes them.
 */
export type GovernanceRecordKind =
  'verdict' | 'role-result' | 'acceptance' | 'gate-decision' | 'contract-choice';
export type ReadProfile = 'strict' | 'non-strict';
export type Billing = 'api' | 'subscription';

/** One declared model author of the candidate: author, co-author or writer (REQ-REVIEW-002). */
export interface DeclaredAuthor {
  readonly kind: 'author' | 'co-author' | 'writer';
  readonly family: string;
  readonly model: string;
}
/** What a review job is bound to (REQ-REVIEW-005); object IDs share one length. */
export interface ReviewBinding {
  /** The repository's name at its VCS, such as `owner/name`. */
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  /** The pull request head the job reviewed. */
  readonly head: string;
  /** The router's view hash and the sorted, unique paths of the view on either side. */
  readonly view: { readonly sha256: string; readonly paths: readonly string[] };
  /** SHA-256 of the retained original diff. */
  readonly diff: string;
  /** SHA-256 of the exact request text (the router's `requestSha256`). */
  readonly request: string;
  /** SHA-256 of each attachment, in the router's order. */
  readonly attachments: readonly string[];
  /** Items of the view the reviewer could not read, sorted by item. */
  readonly omissions: readonly {
    readonly item: string;
    readonly reason: 'excluded' | 'redacted' | 'unreadable';
  }[];
  /** The declared author set, sorted by kind, family and model, at least one. */
  readonly authors: readonly DeclaredAuthor[];
  readonly assignment: { readonly role: string; readonly round: number };
}
/** A switch of the router between attempts: of billing on one profile, or to the next profile. */
export interface ProfileSwitch {
  readonly kind: 'billing' | 'model';
  readonly reason: 'unavailable' | 'credit_exhausted' | 'spending_limit';
  readonly from: { readonly profile: string; readonly billing: Billing };
  readonly to: { readonly profile: string; readonly billing: Billing };
}
/** The model profile the job asked for, the one it ran on, and every switch between them. */
export interface ReviewerProfile {
  readonly requested: string;
  readonly used: {
    readonly id: string;
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  };
  readonly switches: readonly ProfileSwitch[];
}
/** The router job and SHA-256 of the bytes of its `result.json`. */
export interface JobReference {
  readonly id: string;
  readonly result: string;
}
type EarlierAttestation =
  | { readonly schemaVersion: 1; readonly team: null }
  | { readonly schemaVersion: 2 | 3; readonly team: { readonly account: string } };

export type ReviewAttestation =
  | EarlierAttestation
  | { readonly schemaVersion: 4 | 5; readonly team: { readonly account: string } | null };

/** Each non-null side fingerprints a Git mode and object at this path, even when withheld. */
export interface ReviewUnit {
  readonly path: string;
  readonly base: string | null;
  readonly candidate: string | null;
}
export interface ReviewContentKey {
  readonly judged: readonly ReviewUnit[];
  readonly imports: readonly ReviewUnit[];
  readonly rules: string;
  readonly order: string;
  readonly profile: string;
}
type ReviewRecordBase = {
  readonly binding: ReviewBinding;
  readonly profile: ReviewerProfile;
  readonly job: JobReference;
  /** The read confinement the job ran under. */
  readonly readProfile: ReadProfile;
};
/** A review verdict (REQ-REVIEW-005, -006, -008, -014); it holds counts, never finding text. */
export type Verdict = ReviewRecordBase &
  (
    | EarlierAttestation
    | {
        readonly schemaVersion: 4 | 5;
        readonly team: { readonly account: string } | null;
        readonly contentKey: ReviewContentKey;
        readonly toolRevision: string;
      }
  ) & {
    readonly kind: 'verdict';
    readonly familyMode: 'cross-family' | 'single-family';
    readonly verdictLine: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES';
    readonly findings: { readonly blocker: number; readonly major: number; readonly minor: number };
  };
/** The result of a QA or role job, with the domain state the router read (REQ-REVIEW-013). */
export type RoleResult = (
  | EarlierAttestation
  | {
      readonly schemaVersion: 4;
      readonly team: { readonly account: string } | null;
      readonly contentKey: ReviewContentKey;
      readonly operation: 'role';
    }
) &
  ReviewRecordBase & {
    readonly kind: 'role-result';
    readonly operation: 'qa' | 'role';
    readonly state: 'finished' | 'owner_needed' | 'blocked';
  };
/**
 * An approver's acceptance of a state (REQ-GATE-004, -005, REQ-PROD-016). It names no model: a
 * model never writes one. `provenance` says how it was made; in version 1 only by an interactive
 * command, where the approver's identity is a text rule.
 */
export type Acceptance = (
  | { readonly schemaVersion: 1; readonly provenance: 'interactive-text-rule' }
  | { readonly schemaVersion: 2; readonly provenance: 'interactive-vcs-account' }
) & {
  readonly kind: 'acceptance';
  readonly approver: { readonly account: string };
  readonly repository: string;
  readonly accepted: {
    readonly head: string;
    readonly tree: string;
    /** Sorted by `id`: the digest of the accepted image state of each surface. */
    readonly surfaces: readonly { readonly id: string; readonly image: string }[];
  };
  /** SHA-256 of the contract head the acceptance is for. */
  readonly contract: string;
  readonly acceptedAt: string;
};
export type GateOutcome = 'merge' | 'block' | 'would-merge' | 'would-block';
export type Disclosure =
  'non-strict-read-review' | 'observing-no-merge-guarantee' | 'same-family-review';
/** A structured reason of a block (REQ-CORE-012); the gate owns the codes. */
export interface BlockReason {
  readonly code: string;
  readonly role: string | null;
  readonly surface: string | null;
  /** The digest of the record the reason is about. */
  readonly record: string | null;
}
/** A verified fast-forward confirmed on the remote default branch. No pull request exists. */
export interface DirectGateDecision {
  readonly schemaVersion: 2;
  readonly kind: 'gate-decision';
  readonly decision: 'merge';
  readonly effectLevel: 'required';
  readonly subject: {
    readonly host: string;
    readonly port: string | null;
    readonly path: string;
    readonly target: string;
    readonly base: string;
    readonly head: string;
    readonly tree: string;
  };
  readonly inputs: { readonly verify: string };
}

/**
 * One gate decision (REQ-GATE-001, -008, -016, -019). It holds no time, so a replay of the same
 * inputs gives the same record and digest.
 */
export interface GateDecision {
  readonly schemaVersion: 1;
  readonly kind: 'gate-decision';
  readonly decision: GateOutcome;
  readonly effectLevel: 'observing' | 'required';
  readonly subject: {
    readonly repository: string;
    readonly pullRequest: number;
    readonly base: string;
    readonly head: string;
    /** The merge tree the decision is for. */
    readonly tree: string;
  };
  /** Every input by digest; the lists sorted and unique. */
  readonly inputs: {
    readonly contract: string;
    readonly configuration: string;
    readonly diff: string;
    /** The bound verify result, or `null` without one. */
    readonly verify: string | null;
    readonly verdicts: readonly string[];
    readonly results: readonly string[];
    readonly acceptances: readonly string[];
  };
  /** The required set the gate derived from contract head, configuration and diff. */
  readonly required: {
    /** Sorted by role; each required by a path class, by risk tags, or both. */
    readonly assignments: readonly {
      readonly role: string;
      readonly paths: boolean;
      readonly tags: readonly string[];
    }[];
    /** The sorted, unique surfaces that need an acceptance. */
    readonly acceptances: readonly string[];
  };
  readonly disclosures: readonly Disclosure[];
  /** Sorted by code, role, surface and record; empty exactly for a merge. */
  readonly reasons: readonly BlockReason[];
}
/**
 * The contract the operator names for one pull request head (stage 1a of the queue gate,
 * `docs/design/published-records.md`). It names no account and no model.
 */
export interface ContractChoice {
  readonly schemaVersion: 1;
  readonly kind: 'contract-choice';
  readonly repository: string;
  readonly pullRequest: number;
  /** The pull request head the choice is for. */
  readonly head: string;
  /** SHA-256 of the contract head the operator names. */
  readonly contract: string;
}
export interface GovernanceRecords {
  readonly verdict: Verdict;
  readonly 'role-result': RoleResult;
  readonly acceptance: Acceptance;
  readonly 'gate-decision': GateDecision | DirectGateDecision;
  readonly 'contract-choice': ContractChoice;
}
/** The tip a run read of each published store, by ref; sorted by ref, one object ID length. */
export interface RecordTips {
  readonly schemaVersion: 1;
  readonly kind: 'record-tips';
  readonly repository: string;
  readonly tips: readonly { readonly ref: string; readonly commit: string }[];
}
export type GovernanceRecord = GovernanceRecords[GovernanceRecordKind];
export type GovernanceRecordRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class GovernanceRecordRefusal extends Error {
  readonly code: GovernanceRecordRefusalCode;

  constructor(code: GovernanceRecordRefusalCode) {
    super(code);
    this.name = 'GovernanceRecordRefusal';
    this.code = code;
  }
}

// Local spending permission, never an input to the publication gate.
export interface RoundGrant {
  readonly schemaVersion: 1;
  readonly kind: 'review-round-grant';
  readonly repository: string;
  readonly role: string;
  readonly operation: 'review' | 'role';
  readonly order: string;
  /** Hashed PR and path anchors, including those of earlier linked work. */
  readonly links: readonly string[];
  /** Digest of the exact history, change, delta and budget presented for approval. */
  readonly subject: string;
  readonly account: string;
  readonly provenance: 'interactive-text-rule' | 'interactive-vcs-account';
  readonly authorizedAt: string;
  /** A claim repeats the permission and names its digest. */
  readonly claim: string | null;
}

/** A local observation of a green run. It grants no permission and stays out of published records. */
export interface DeliveryProof {
  readonly schemaVersion: 1;
  readonly kind: 'delivery-proof';
  readonly subject: { readonly base: string; readonly head: string; readonly tree: string };
  readonly verify: string;
  /** Whether the required review read the request. Null when no review was required. */
  readonly review: { readonly request: boolean } | null;
  readonly criteria: readonly {
    readonly id: string;
    readonly in: string | null;
    readonly text: string | null;
    readonly expected: string | null;
    readonly state: 'proven' | 'open' | 'dropped';
    readonly by: 'test' | 'file' | 'check' | null;
    readonly reason: string | null;
    readonly named: 'before' | 'after';
    readonly changed: { readonly in: string | null; readonly expected: string } | null;
  }[];
  readonly none: string | null;
  readonly unreadable: number;
}

/**
 * What the computer that delivered a change reported about its landing, for everyone who can read the
 * repository. Only object IDs, counts and fixed words, so no name, path, value or text can be in it.
 * It is no proof and grants nothing: a gate never reads it.
 */
export interface SharedResult {
  readonly schemaVersion: 1;
  readonly kind: 'shared-result';
  /** The commit on main. A squash makes it another one than the tested `head`. */
  readonly landed: string;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
  readonly verify: string;
  readonly check: 'tests' | 'tests + review';
  /** Whether the required review read the request. Null when no review was required. */
  readonly request: boolean | null;
  readonly criteria: {
    /** Proven by a value that a test reported, by a check command, by a line in a file. */
    readonly test: number;
    readonly check: number;
    readonly file: number;
    readonly open: number;
    readonly dropped: number;
    /** Expected values that were changed after the first commit. */
    readonly changed: number;
    readonly unreadable: number;
    /** The change says itself that it has no criterion. */
    readonly none: boolean;
  };
  /** The version of Temrax that shared it. */
  readonly temrax: string;
}
