/** The record kinds of verification, each with its own schema and version. */
export type VerifyRecordKind =
  | 'contract-head'
  | 'step'
  | 'base-plan'
  | 'plan-scaffold'
  | 'plan-approval'
  | 'dispatch'
  | 'step-record'
  | 'green-record'
  | 'marker'
  | 'known-failing'
  | 'aggregate-assignment'
  | 'history-index';
/** `repository` stands for the whole tree; otherwise sorted, unique path prefixes. */
export type PathScope = 'repository' | readonly string[];
export type StepClass = 'build' | 'static' | 'test';

/** What a verification plan is bound to (REQ-VERIFY-004); digests name exact bytes. */
export interface PlanBinding {
  readonly head: string;
  readonly tree: string;
  readonly base: string;
  readonly package: string;
  /** SHA-256 of the contract head record. */
  readonly contract: string;
  /** SHA-256 of the environment profile. */
  readonly profile: string;
  /** SHA-256 of the base plan record. */
  readonly basePlan: string;
}
export interface Criterion {
  readonly id: string;
  readonly tests: readonly string[];
}
/** Version 1 declares no surfaces and carries no authorization; it is never authorized. */
export interface ContractHeadV1 {
  readonly schemaVersion: 1;
  readonly kind: 'contract-head';
  readonly package: string;
  readonly scope: PathScope;
  readonly risks: readonly string[];
  readonly criteria: readonly Criterion[];
  readonly protective: boolean;
}
/**
 * A declared surface (REQ-PROD-016): the paths it covers, the committed accepted image state, and
 * how it is guarded. `regression` runs the comparison as the named criterion of the head; `owner`
 * needs an approver's acceptance of a new or changed surface.
 */
export interface Surface {
  readonly id: string;
  readonly mode: 'regression' | 'owner';
  /** Sorted, unique path prefixes. */
  readonly paths: readonly string[];
  /** Sorted, unique path prefixes of the committed accepted image state. */
  readonly baseline: readonly string[];
  /** A criterion ID of the same head; required in `regression` mode. */
  readonly criterion: string | null;
}
/** Who authorized a contract revision; a model is never an approver. */
export type ContractAuthorizer =
  | { readonly role: 'architect'; readonly profile: string | null }
  | { readonly role: 'approver'; readonly account: string };
/** Version 2: version 1 plus surfaces, and the revision with its authorizer. */
export interface ContractHeadV2 extends Omit<ContractHeadV1, 'schemaVersion'> {
  readonly schemaVersion: 2;
  readonly surfaces: readonly Surface[];
  /** 1 for the first authorized revision of the package. */
  readonly revision: number;
  /** SHA-256 of the preceding revision's head; `null` exactly at revision 1. */
  readonly previous: string | null;
  readonly authorizer: ContractAuthorizer;
}
export type ContractHead = ContractHeadV1 | ContractHeadV2;
/** A command as data; `tool` names an executable the core resolves from trusted settings. */
export interface StepCommand {
  readonly tool: string;
  readonly args: readonly string[];
  /** `.` or a repository-relative folder. */
  readonly cwd: string;
}
/** One obligation as data (record 0004 decisions 4, 5 and 11). */
export interface StepBody {
  /** SHA-256 of the identity fields; see `stepIdentity`. */
  readonly id: string;
  /** Display name only; it never makes identity. */
  readonly label: string;
  readonly class: StepClass;
  readonly testKind: string | null;
  readonly runner: string | null;
  readonly members: readonly string[];
  readonly command: StepCommand;
  readonly inputs: PathScope;
  readonly outputs: readonly string[];
  readonly resources: readonly string[];
  readonly needs: { readonly window: boolean; readonly capture: boolean };
  readonly fixed: boolean;
  readonly risks: readonly string[];
  readonly criteria: readonly string[];
}
export interface Step extends StepBody {
  readonly schemaVersion: 1;
  readonly kind: 'step';
}
export interface PlanGroup {
  readonly group: string;
  readonly steps: readonly string[];
  readonly fixed: boolean;
}
export interface BasePlan {
  readonly schemaVersion: 1;
  readonly kind: 'base-plan';
  readonly base: string;
  /** SHA-256 of the configuration text the plan was computed from. */
  readonly configuration: string;
  readonly adapter: { readonly name: string; readonly version: number };
  readonly changed: readonly string[];
  readonly unknown: readonly string[];
  readonly selection: 'complete' | 'unknown';
  readonly unknownPolicy: 'broad' | 'block';
  readonly groups: readonly PlanGroup[];
  readonly steps: readonly StepBody[];
}
export interface ScaffoldGroup extends PlanGroup {
  readonly members: readonly string[];
}
/** Executable cases counted before any dispatch (REQ-VERIFY-016). */
export interface CaseInventory {
  readonly total: number;
  readonly kinds: readonly { readonly testKind: string; readonly cases: number }[];
  readonly groups: readonly { readonly group: string; readonly cases: number }[];
}
export interface PlanScaffold {
  readonly schemaVersion: 1;
  readonly kind: 'plan-scaffold';
  readonly binding: PlanBinding;
  readonly groups: readonly ScaffoldGroup[];
  readonly inventory: CaseInventory;
}
export type RunReason = 'fixed' | 'affected' | 'risk' | 'criterion' | 'changed_test' | 'broad';
export type ExcludeReason = 'unaffected' | 'covered';
/** A line of a versioned file at the bound head that supports a decision. */
export interface DecisionEvidence {
  readonly path: string;
  readonly line: number;
}
export type GroupDecision =
  | {
      readonly group: string;
      readonly decision: 'run';
      readonly reason: RunReason;
      readonly evidence: readonly DecisionEvidence[];
    }
  | {
      readonly group: string;
      readonly decision: 'exclude';
      readonly reason: ExcludeReason;
      readonly evidence: readonly DecisionEvidence[];
    };
export interface Approver {
  readonly role: string;
  /** The model profile of an agent approver; a team approval always names one. */
  readonly profile: string | null;
}
/** The comparison basis of case growth and whether growth needed and got an approver. */
export type CaseGrowth<T extends Approver = Approver> =
  | {
      /** SHA-256 of the package's initial plan scaffold. */
      readonly initial: string;
      /** SHA-256 of the scaffold of the last comparable approval, or `null`. */
      readonly previous: string | null;
      readonly decision: 'within';
      readonly approver: null;
    }
  | {
      readonly initial: string;
      readonly previous: string | null;
      readonly decision: 'approved';
      readonly approver: T;
    };
export interface PlanApprovalV1 {
  readonly schemaVersion: 1;
  readonly kind: 'plan-approval';
  readonly binding: PlanBinding;
  /** SHA-256 of the plan scaffold record. */
  readonly scaffold: string;
  readonly mode: 'single-user' | 'team';
  readonly approver: Approver;
  readonly decisions: readonly GroupDecision[];
  readonly growth: CaseGrowth;
  readonly approvedAt: string;
}
/**
 * The pull request a confirmation names (REQ-VERIFY-024): the base and head the launcher merges
 * and the tree of that merge. The approval's binding names the predicted merge commit, whose base
 * and tree these are.
 */
export interface PlanSubject {
  readonly base: string;
  readonly head: string;
  readonly tree: string;
}
/**
 * Version 2, the confirmation of stage 1b: version 1 plus the subject, made by the architect role
 * with its model profile for the scaffold of the predicted merge.
 */
export interface PlanApprovalV2 extends Omit<PlanApprovalV1, 'schemaVersion'> {
  readonly schemaVersion: 2;
  readonly subject: PlanSubject;
}
export interface TeamApprover {
  readonly role: 'architect';
  readonly profile: string;
  readonly account: string;
}

/** Only a confirmation names a predicted merge. */
export interface PlanApprovalV3 extends Omit<
  PlanApprovalV1,
  'schemaVersion' | 'mode' | 'approver' | 'growth'
> {
  readonly schemaVersion: 3;
  readonly mode: 'team';
  readonly approver: TeamApprover;
  readonly growth: CaseGrowth<TeamApprover>;
  readonly subject: PlanSubject | null;
}
export type PlanApproval = PlanApprovalV1 | PlanApprovalV2 | PlanApprovalV3;
export type Confirmation = PlanApprovalV2 | (PlanApprovalV3 & { readonly subject: PlanSubject });
export interface Dispatch {
  readonly schemaVersion: 1;
  readonly kind: 'dispatch';
  readonly run: string;
  readonly sequence: number;
  /** The step's identity digest. */
  readonly step: string;
  readonly attempt: 1 | 2;
  readonly binding: PlanBinding;
  /** SHA-256 of the plan approval record, or `null` without one. */
  readonly approval: string | null;
  readonly effective: {
    readonly inputs: string;
    readonly environment: string;
    readonly tool: string;
  };
  /** The slot hold the step ran under, or `null`. */
  readonly acquisition: string | null;
  readonly startedAt: string;
}
export interface CaseCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}
/** What a fresh dispatch recorded on completion; an interrupted dispatch has none. */
export interface Receipt {
  /** SHA-256 of the dispatch record. */
  readonly dispatch: string;
  readonly endedAt: string;
  readonly exit: number | null;
  readonly report: string | null;
  readonly cases: CaseCounts | null;
  readonly outputs: string | null;
}
export interface OriginalResult {
  /** SHA-256 of the original step record. */
  readonly record: string;
  readonly run: string;
  readonly head: string;
  readonly tree: string;
  readonly base: string;
}
interface StepRecordBase {
  readonly schemaVersion: 1;
  readonly kind: 'step-record';
  readonly run: string;
  readonly step: string;
  readonly class: StepClass;
  readonly attempt: 1 | 2;
}
export type StepRecord =
  | (StepRecordBase & {
      readonly outcome: 'passed' | 'failed';
      readonly origin: 'fresh';
      readonly receipt: Receipt;
      readonly original: null;
    })
  | (StepRecordBase & {
      readonly outcome: 'passed';
      readonly origin: 'reused';
      readonly receipt: null;
      readonly original: OriginalResult;
    });
export interface GreenRecord {
  readonly schemaVersion: 1;
  readonly kind: 'green-record';
  readonly binding: PlanBinding;
  readonly scaffold: string;
  readonly approval: string;
  readonly run: string;
  readonly mode: 'observing' | 'required';
  readonly steps: readonly { readonly step: string; readonly record: string }[];
  readonly finishedAt: string;
}
export interface MarkerHolder {
  readonly pid: number;
  readonly created: string;
}
export interface AggregateAssignment {
  readonly schemaVersion: 1;
  readonly kind: 'aggregate-assignment';
  readonly repository: string;
  readonly target: string;
  readonly approver: { readonly account: string };
  readonly initialBase: string;
  readonly scope: PathScope;
  readonly validFrom: string;
  readonly validUntil: string;
}
export interface TeamMarker {
  readonly schemaVersion: 2;
  readonly kind: 'marker';
  readonly repository: string;
  readonly revision: number;
  readonly start: string;
  readonly lastGreen: string | null;
  readonly running: {
    readonly run: string;
    readonly job: string;
    readonly attempt: number;
    readonly candidate: string;
    readonly since: string;
    readonly assignment: string;
    readonly plan: string;
  } | null;
  readonly updatedAt: string;
}
export interface Marker {
  readonly schemaVersion: 1;
  readonly kind: 'marker';
  readonly revision: number;
  readonly lastGreen: string | null;
  readonly running: {
    readonly run: string;
    readonly candidate: string;
    readonly since: string;
    readonly holder: MarkerHolder;
    /** SHA-256 pseudonym of the host. */
    readonly host: string;
  } | null;
  readonly updatedAt: string;
}
/** One step of a history entry's green run: its step record and the dispatch its receipt names. */
export interface HistoryStep {
  /** The step identity. */
  readonly step: string;
  /** SHA-256 of the step record. */
  readonly record: string;
  /** SHA-256 of the dispatch the step record's receipt names. */
  readonly dispatch: string;
  /**
   * The cases a test step's run showed (its receipt's total), which the growth check compares; `null`
   * for a step of another class.
   */
  readonly cases: number | null;
}
/**
 * One green run the queue run keeps as a growth basis (stage 1b, row M7.6b), keyed by package and
 * scaffold digest: the records it consists of, by digest, which travel as files beside the index.
 */
export interface HistoryEntry {
  /** The package the scaffold binds. */
  readonly package: string;
  /** SHA-256 of the plan scaffold. */
  readonly scaffold: string;
  /** SHA-256 of the base plan the scaffold binds. */
  readonly basePlan: string;
  /** SHA-256 of the green record. */
  readonly green: string;
  /** The green record's `finishedAt`: the age the retention is judged on. */
  readonly finishedAt: string;
  /** Every step of the green record, sorted by step identity. */
  readonly steps: readonly HistoryStep[];
  /** The queue run that wrote the entry: its run ID and attempt. */
  readonly run: { readonly id: string; readonly attempt: number };
}
/** A published record ref and the commit its tip named when it was read, or `null` for none. */
export interface RecordTip {
  readonly ref: string;
  readonly commit: string | null;
}
/**
 * The history the merge queue run carries forward (stage 1b, row M7.6b): every kept green run by
 * package and scaffold digest, and the record tips the writing run read, so a later run can check
 * that the published stores only grew.
 */
export interface HistoryIndex {
  readonly schemaVersion: 1;
  readonly kind: 'history-index';
  /** `owner/name` of the repository. */
  readonly repository: string;
  /** Sorted by package, then by scaffold digest; each scaffold once. */
  readonly entries: readonly HistoryEntry[];
  /** Sorted by ref, each once. */
  readonly recordTips: readonly RecordTip[];
}
export interface VerifyRecords {
  readonly 'contract-head': ContractHead;
  readonly step: Step;
  readonly 'base-plan': BasePlan;
  readonly 'plan-scaffold': PlanScaffold;
  readonly 'plan-approval': PlanApproval;
  readonly dispatch: Dispatch;
  readonly 'step-record': StepRecord;
  readonly 'green-record': GreenRecord;
  readonly marker: Marker | TeamMarker;
  readonly 'known-failing': KnownFailing;
  readonly 'aggregate-assignment': AggregateAssignment;
  readonly 'history-index': HistoryIndex;
}
export type VerifyRecordRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class VerifyRecordRefusal extends Error {
  readonly code: VerifyRecordRefusalCode;

  constructor(code: VerifyRecordRefusalCode) {
    super(code);
    this.name = 'VerifyRecordRefusal';
    this.code = code;
  }
}

export interface FailureCase {
  readonly step: string;
  readonly member: string;
  readonly case: string;
}

export interface KnownFailing {
  readonly schemaVersion: 1;
  readonly kind: 'known-failing';
  readonly base: string;
  readonly approver: { readonly account: string };
  readonly evidence: string;
  readonly failures: readonly FailureCase[];
}
