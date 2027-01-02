export type EffectLevel = 'observing' | 'required';
export type ConfigRoute = 'api-first' | 'subscription-only';
export interface Assignment {
  readonly role: string;
  readonly profiles: readonly string[];
}
/**
 * An agent that a person or another agent starts in a client. A statement: Temrax neither starts nor checks
 * it, and nothing depends on it.
 */
export interface ClientAgent {
  readonly agent: string;
  readonly client: 'claude-code' | 'codex' | 'antigravity';
  /** The agent takes the model of the session that calls it, before any of the profiles. */
  readonly callerModel?: true;
  /** Profiles of `models`, first choice first. */
  readonly profiles?: readonly string[];
}
export interface RouterConfig {
  readonly route: ConfigRoute;
  readonly assignments: readonly Assignment[];
  readonly maxBudgetUsd: number;
  // From version 9. Earlier configurations always stop at the budget.
  readonly budgetPolicy?: 'stop' | 'warn';
  readonly timeoutMs: number;
  readonly effectLevel: EffectLevel;
  // From version 4. Absent means `strict` and 7 days (`routerReadDefaults`).
  readonly readConfinement?: ReadConfinement;
  readonly qualificationMaxAgeDays?: number;
}
// The read confinement profile of the CLI review channels: the allow-list sandbox of the bound view
// (`strict`) or the client's own read-only mode with a best-effort credential deny list.
export type ReadConfinement = 'strict' | 'non-strict';
export interface ModelConfig {
  readonly id: string;
  readonly provider: string;
  readonly family: string;
  readonly model: string;
  readonly effort: string;
  readonly credentialName?: string;
  readonly endpoint?: string;
}
export interface CredentialName {
  readonly provider: string;
  readonly name: string;
}
export interface ReadProfile {
  readonly denyPaths?: readonly string[];
  readonly allowedTools?: readonly string[];
}
export interface SecurityConfig {
  readonly exclude?: readonly string[];
  readonly secretPatterns?: readonly string[];
  readonly readProfile?: ReadProfile;
}
type ReleasedOperationV6 = 'review' | 'qa' | 'role';
/** An operation whose request may go to a provider. */
export type ReleasedOperation = ReleasedOperationV6 | 'work';
/** A commit side whose files may go to a provider. */
export type ReleasedSide = 'base' | 'candidate';
/**
 * The project's data release for one provider (REQ-SEC-003): the operations whose requests may go
 * to it, the commit sides and whether attached images may, and file classes withheld from it in
 * addition to the global exclusions. It only narrows; it holds no key, endpoint or credential name.
 */
export interface ProviderRelease<Operation extends ReleasedOperation = ReleasedOperation> {
  readonly provider: string;
  readonly operations: readonly Operation[];
  readonly sides: readonly ReleasedSide[];
  readonly attachments: boolean;
  readonly exclude?: readonly string[];
}
/** Version 6's security section: version 5's, plus the project's data release. */
export interface SecurityConfigV6 extends SecurityConfig {
  readonly providerData?: readonly ProviderRelease<ReleasedOperationV6>[];
}
export interface SecurityConfigV7 extends SecurityConfig {
  readonly providerData?: readonly ProviderRelease[];
}
export interface WorkConfig {
  /** Assignment keys eligible for worker turns. */
  readonly roles?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxConcurrentTurns?: number;
}
export type WorkSettings = Required<WorkConfig>;
export interface StageRecord {
  readonly component: string;
  readonly stage: 'built' | 'accepted' | 'observing' | 'required' | 'suspended';
  readonly date: string;
  readonly evidence: string;
  readonly decision: string;
}
export type ObservationDestinationKind = 'file' | 'git-ref';
export type PathTreatment = 'shorten' | 'pseudonymize';
export interface ObservationConfig {
  readonly destination?: ObservationDestinationKind;
  readonly namespace?: string;
  readonly freeText?: boolean;
  readonly paths?: PathTreatment;
  readonly predicate?: string;
}
export type ObservationSettings = Required<ObservationConfig>;
export interface ObservationConfigV7 extends ObservationConfig {
  readonly measurementLine?: boolean;
}
export type ObservationSettingsV7 = Required<ObservationConfigV7>;
export interface ObservationConfigV10 extends ObservationConfigV7 {
  /** Absent means `true`. */
  readonly collectAfterDelivery?: boolean;
}
/** The separate slot parameters of version 3 (REQ-SUP-005); times in milliseconds. */
export interface SlotsConfig {
  readonly load?: number;
  readonly lanes?: number;
  readonly exclusive?: boolean;
  readonly acquisitionDeadlineMs?: number;
  readonly runtimeLimitMs?: number;
  readonly reportIntervalMs?: number;
  readonly cancelWaitMs?: number;
  readonly stateDir?: string;
}
export type SlotSettings = Required<SlotsConfig>;
export type ResourceProvider = 'none' | 'postgres-docker';
export interface NoneResource {
  readonly name: string;
  readonly provider: 'none';
}
export interface PostgresDockerResource {
  readonly name: string;
  readonly provider: 'postgres-docker';
  readonly container: string;
  readonly port: number;
  readonly image: string;
}
export type ResourceConfig = NoneResource | PostgresDockerResource;
export interface ExecutionConfig {
  readonly slots?: SlotsConfig;
  readonly resources?: readonly ResourceConfig[];
}
export interface ExecutionSettings {
  readonly slots: SlotSettings;
  readonly resources: readonly ResourceConfig[];
}
export type UnknownPolicy = 'broad' | 'block';
export type EvidenceDestination = 'local' | 'ci-artifact';
/**
 * A build or static check kind the trusted configuration requires of the stack adapter (claim 11):
 * each named kind must be planned completely, or the adapter refuses.
 */
export type CheckKind = 'build' | 'format' | 'lint' | 'typecheck';
/** Where one kind of report of a test command appears; see `docs/design/test-commands.md`. */
export interface ReportPlace {
  readonly files: string;
  /**
   * Tracked files that mark a module: each folder they name must have a report. An entry that
   * begins with `!` names a folder that needs none.
   */
  readonly modules?: readonly string[];
  /** Whether this place may stay empty; `false` when absent. */
  readonly optional?: boolean;
}
/** One test command of version 10, read from the base only. */
export interface TestCommandConfig {
  readonly name: string;
  /** From the repository root. An unscoped command always runs. */
  readonly paths?: 'repository' | readonly string[];
  /** The repository root when absent. */
  readonly cwd?: string;
  /** A program name on `PATH`, or `./name` for a wrapper script in `cwd`. */
  readonly tool: string;
  /** The files of the wrapper script, from the repository root. */
  readonly wrapper?: readonly string[];
  readonly args?: readonly string[];
  readonly format: string;
  readonly reports: 'stdout' | readonly ReportPlace[];
}
/** The stack section; from version 10 with test commands and names of environment variables. */
export interface StackConfig {
  readonly adapter?: string;
  readonly checks?: readonly CheckKind[];
  readonly commands?: readonly TestCommandConfig[];
  readonly environment?: readonly string[];
}
/** The evidence section of version 4; the register names its fields relative to it. */
export interface EvidenceConfig {
  readonly verify?: {
    readonly unknown?: UnknownPolicy;
    /** Case growth in percent above which an approver decides (REQ-VERIFY-016). */
    readonly growthApproval?: number;
    readonly effectLevel?: EffectLevel;
    /**
     * The slot state folder of verify runs, by the name rule of `execution.slots.stateDir`; absent,
     * verify runs share that folder. Every other slot parameter stays the one of `execution.slots`.
     */
    readonly stateDir?: string;
  };
  readonly git?: {
    readonly approvalRef?: string;
    readonly markerRef?: string;
    /** From version 5, the ref of the contract store. */
    readonly contractRef?: string;
  };
  readonly collection?: { readonly recommendAfter?: number };
  readonly store?: { readonly destination?: EvidenceDestination };
  readonly stack?: StackConfig;
}
export interface EvidenceSettings {
  readonly verify: {
    readonly unknown: UnknownPolicy;
    readonly growthApproval: number;
    readonly effectLevel: EffectLevel;
    /** Absent: verify runs use `execution.slots.stateDir`. */
    readonly stateDir?: string;
  };
  readonly git: {
    readonly approvalRef: string;
    readonly markerRef: string;
    /** Present from version 5. Without it no contract revision can be authorized. */
    readonly contractRef?: string;
  };
  readonly collection: { readonly recommendAfter: number };
  readonly store: { readonly destination: EvidenceDestination };
  /** `checks` absent: no kind required. */
  readonly stack: StackConfig & { readonly adapter: string };
}
/** The operating mode of version 5 (REQ-TEAM-001); `team` sets every effect level to `required`. */
export type OperationMode = 'single-user' | 'team';
export interface OperationConfig {
  readonly mode?: OperationMode;
}
export type OperationSettings = Required<OperationConfig>;
/**
 * The family rule of a review role (REQ-REVIEW-003, -004): `other-family` takes a reviewer from a
 * family other than every author's, `other-model` any family but a model other than the first
 * review's whenever the role's list has one, `any` no family rule.
 */
export type FamilyPolicy = 'other-family' | 'other-model' | 'any';
/**
 * `single-family` is the explicit switch of REQ-REVIEW-014: an `other-family` role then takes a
 * model of the authors' family that is none of the authors' models.
 */
export type FamilyMode = 'cross-family' | 'single-family';
export type FindingLevel = 'blocker' | 'major' | 'minor';
export interface FamilyPolicyEntry {
  readonly role: string;
  readonly policy: FamilyPolicy;
}
/** A path class that needs an assignment of `role` when a change touches it. */
export interface RequiredReview {
  readonly role: string;
  /** `repository` or sorted, unique path prefixes. */
  readonly paths: 'repository' | readonly string[];
}
export interface ReviewConfig {
  readonly familyMode?: FamilyMode;
  readonly familyPolicy?: readonly FamilyPolicyEntry[];
  readonly required?: readonly RequiredReview[];
  readonly rounds?: number;
  readonly shortCheck?: boolean;
  readonly fixLevels?: readonly FindingLevel[];
  /** A contract risk tag in `tags` requires an assignment of `role` (REQ-REVIEW-009). */
  readonly second?: { readonly role?: string; readonly tags?: readonly string[] };
  /** Whether a `non-strict` review may satisfy a required assignment; never by default. */
  readonly acceptNonStrict?: boolean;
}
/**
 * The reviewers of `role` for work that a family or one model wrote, in the order to try them. It
 * has either `family` or `model`; the entry of a model wins over the one of its family.
 */
export interface WrittenBy {
  readonly role: string;
  readonly family?: string;
  readonly model?: string;
  readonly profiles: readonly string[];
}
export interface ReviewSettings {
  readonly familyMode: FamilyMode;
  readonly familyPolicy: readonly FamilyPolicyEntry[];
  readonly required: readonly RequiredReview[];
  readonly rounds: number;
  readonly shortCheck: boolean;
  readonly fixLevels: readonly FindingLevel[];
  readonly second: { readonly role: string; readonly tags: readonly string[] };
  readonly acceptNonStrict: boolean;
}
export interface MergeGovernanceConfig {
  /** VCS accounts of this repository's approvers (REQ-GATE-005). */
  readonly approvers?: readonly string[];
  readonly gate?: { readonly effectLevel?: EffectLevel };
  readonly verdict?: { readonly effectLevel?: EffectLevel };
}
export interface MergeGovernanceSettings {
  readonly approvers: readonly string[];
  readonly gate: { readonly effectLevel: EffectLevel };
  readonly verdict: { readonly effectLevel: EffectLevel };
}
interface SharedSections {
  readonly router?: Partial<RouterConfig>;
  readonly models?: readonly ModelConfig[];
  readonly credentials?: { readonly names?: readonly CredentialName[] };
  readonly security?: SecurityConfig;
  readonly delivery?: { readonly stages?: readonly StageRecord[] };
}
/** Version 1 is frozen; it has no observation section. */
export interface ConfigLayerV1 extends SharedSections {
  readonly schemaVersion: 1;
}
/** Version 2 equals version 1 plus the observation section. */
export interface ConfigLayerV2 extends SharedSections {
  readonly schemaVersion: 2;
  readonly observation?: ObservationConfig;
}
/** Version 3 equals version 2 plus the execution section. */
export interface ConfigLayerV3 extends SharedSections {
  readonly schemaVersion: 3;
  readonly observation?: ObservationConfig;
  readonly execution?: ExecutionConfig;
}
/** Version 4 equals version 3 plus the evidence section. */
export interface ConfigLayerV4 extends SharedSections {
  readonly schemaVersion: 4;
  readonly observation?: ObservationConfig;
  readonly execution?: ExecutionConfig;
  readonly evidence?: EvidenceConfig;
}
/** Version 5 equals version 4 plus the operation, review and merge governance sections. */
export interface ConfigLayerV5 extends SharedSections {
  readonly schemaVersion: 5;
  readonly observation?: ObservationConfig;
  readonly execution?: ExecutionConfig;
  readonly evidence?: EvidenceConfig;
  readonly operation?: OperationConfig;
  readonly review?: ReviewConfig;
  readonly mergeGovernance?: MergeGovernanceConfig;
}
/** Version 6 equals version 5 plus the project's data release in the security section. */
export interface ConfigLayerV6 extends Omit<ConfigLayerV5, 'schemaVersion' | 'security'> {
  readonly schemaVersion: 6;
  readonly security?: SecurityConfigV6;
}
export interface ConfigLayerV7 extends Omit<
  ConfigLayerV6,
  'schemaVersion' | 'security' | 'observation'
> {
  readonly schemaVersion: 7;
  readonly security?: SecurityConfigV7;
  readonly observation?: ObservationConfigV7;
  readonly work?: WorkConfig;
}
export interface ConfigLayerV8 extends Omit<ConfigLayerV7, 'schemaVersion'> {
  readonly schemaVersion: 8;
  readonly qa?: { readonly required: readonly RequiredReview[] };
}
export interface ConfigLayerV9 extends Omit<ConfigLayerV8, 'schemaVersion'> {
  readonly schemaVersion: 9;
}
/**
 * Version 10 equals version 9 plus the test commands and environment names of the stack, the
 * switch of the collection after a delivery, the agents that work in a client and the reviewers for
 * each author.
 */
export interface ConfigLayerV10 extends Omit<
  ConfigLayerV9,
  'schemaVersion' | 'observation' | 'review'
> {
  readonly schemaVersion: 10;
  /** Host confirmed at setup, authoritative only on the default branch. */
  readonly githubHost?: string;
  readonly teamCheck?: 'workflow-pr' | 'workflow-queue';
  readonly observation?: ObservationConfigV10;
  readonly review?: ReviewConfig & { readonly writtenBy?: readonly WrittenBy[] };
  readonly agents?: readonly ClientAgent[];
}
/** Version 11 lets the target project reserve the final merge for its owner. */
export interface ConfigLayerV11 extends Omit<ConfigLayerV10, 'schemaVersion' | 'operation'> {
  readonly schemaVersion: 11;
  readonly operation?: OperationConfig & { readonly merge?: 'default' | 'owner' };
}
/** Version 12 lets a project share the results of its landed changes with everyone who can read it. */
export interface ConfigLayerV12 extends Omit<ConfigLayerV11, 'schemaVersion' | 'observation'> {
  readonly schemaVersion: 12;
  readonly observation?: ObservationConfigV10 & { readonly shareResults?: boolean };
}
export type ConfigLayer =
  | ConfigLayerV1
  | ConfigLayerV2
  | ConfigLayerV3
  | ConfigLayerV4
  | ConfigLayerV5
  | ConfigLayerV6
  | ConfigLayerV7
  | ConfigLayerV8
  | ConfigLayerV9
  | ConfigLayerV10
  | ConfigLayerV11
  | ConfigLayerV12;
export type ConfigVersion = ConfigLayer['schemaVersion'];
interface EffectiveSections {
  readonly router: RouterConfig;
  readonly models: readonly ModelConfig[];
  readonly credentials: { readonly names: readonly CredentialName[] };
  readonly security: {
    readonly exclude: readonly string[];
    readonly secretPatterns: readonly string[];
    readonly readProfile: {
      readonly denyPaths: readonly string[];
      readonly allowedTools: readonly string[];
    };
  };
}
export type EffectiveConfigV1 = ConfigLayerV1 & EffectiveSections;
export type EffectiveConfigV2 = ConfigLayerV2 &
  EffectiveSections & { readonly observation: ObservationSettings };
export type EffectiveConfigV3 = ConfigLayerV3 &
  EffectiveSections & {
    readonly observation: ObservationSettings;
    readonly execution: ExecutionSettings;
  };
export type EffectiveConfigV4 = ConfigLayerV4 &
  EffectiveSections & {
    readonly observation: ObservationSettings;
    readonly execution: ExecutionSettings;
    readonly evidence: EvidenceSettings;
  };
interface GovernanceSections {
  readonly observation: ObservationSettings;
  readonly execution: ExecutionSettings;
  readonly evidence: EvidenceSettings;
  readonly operation: OperationSettings;
  readonly review: ReviewSettings;
  readonly mergeGovernance: MergeGovernanceSettings;
}
export type EffectiveConfigV5 = ConfigLayerV5 & EffectiveSections & GovernanceSections;
export type EffectiveConfigV6 = ConfigLayerV6 & EffectiveSections & GovernanceSections;
export type EffectiveConfigV7 = ConfigLayerV7 &
  EffectiveSections &
  GovernanceSections & {
    readonly observation: ObservationSettingsV7;
    readonly work: WorkSettings;
  };
export type EffectiveConfigV8 = ConfigLayerV8 & Omit<EffectiveConfigV7, 'schemaVersion'>;
export type EffectiveConfigV9 = ConfigLayerV9 & Omit<EffectiveConfigV8, 'schemaVersion'>;
export type EffectiveConfigV10 = ConfigLayerV10 & Omit<EffectiveConfigV9, 'schemaVersion'>;
export type EffectiveConfigV11 = ConfigLayerV11 & Omit<EffectiveConfigV10, 'schemaVersion'>;
export type EffectiveConfigV12 = ConfigLayerV12 & Omit<EffectiveConfigV11, 'schemaVersion'>;
export type EffectiveConfig =
  | EffectiveConfigV1
  | EffectiveConfigV2
  | EffectiveConfigV3
  | EffectiveConfigV4
  | EffectiveConfigV5
  | EffectiveConfigV6
  | EffectiveConfigV7
  | EffectiveConfigV8
  | EffectiveConfigV9
  | EffectiveConfigV10
  | EffectiveConfigV11
  | EffectiveConfigV12;
/** A configuration of version 5 or later: every section of version 5. */
export type EffectiveConfigFromV5 = Exclude<EffectiveConfig, { schemaVersion: 1 | 2 | 3 | 4 }>;
export type ConfigLayerName = 'defaults' | 'project' | 'override' | 'effective';
export type ConfigRefusalCode =
  | 'invalid_json'
  | 'invalid_document'
  | 'unsupported_version'
  | 'secret_value'
  | 'invalid_pattern'
  | 'invalid_reference'
  | 'environment_name'
  | 'agent_routed'
  | 'team_check_unknown'
  | 'team_check_host'
  | 'team_check_mode_conflict'
  | 'team_queue_gate_required'
  | 'team_approvers_required'
  | 'protected_override'
  | 'unsupported_source'
  | 'source_unavailable';

export interface ConfigIssue {
  readonly place: string;
  readonly message: string;
}

export class ConfigRefusal extends Error {
  readonly code: ConfigRefusalCode;
  readonly layer: ConfigLayerName | undefined;

  readonly issue?: ConfigIssue;

  constructor(code: ConfigRefusalCode, layer?: ConfigLayerName, issue?: ConfigIssue) {
    super(issue ? `${code}: ${issue.message}` : code);
    if (issue) this.issue = issue;
    this.name = 'ConfigRefusal';
    this.code = code;
    this.layer = layer;
  }
}
