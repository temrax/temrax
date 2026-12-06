export type EffectLevel = 'observing' | 'required';
export type ConfigRoute = 'api-first' | 'subscription-only';
export interface Assignment {
  readonly role: string;
  readonly profiles: readonly string[];
}
export interface RouterConfig {
  readonly route: ConfigRoute;
  readonly assignments: readonly Assignment[];
  readonly maxBudgetUsd: number;
  readonly timeoutMs: number;
  readonly effectLevel: EffectLevel;
  // Version 4 only; absent means `strict` and 7 days (`routerReadDefaults`), no default is filled.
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
  readonly git?: { readonly approvalRef?: string; readonly markerRef?: string };
  readonly collection?: { readonly recommendAfter?: number };
  readonly store?: { readonly destination?: EvidenceDestination };
  readonly stack?: { readonly adapter?: string; readonly checks?: readonly CheckKind[] };
}
export interface EvidenceSettings {
  readonly verify: {
    readonly unknown: UnknownPolicy;
    readonly growthApproval: number;
    readonly effectLevel: EffectLevel;
    /** Absent: verify runs use `execution.slots.stateDir`. */
    readonly stateDir?: string;
  };
  readonly git: { readonly approvalRef: string; readonly markerRef: string };
  readonly collection: { readonly recommendAfter: number };
  readonly store: { readonly destination: EvidenceDestination };
  /** `checks` absent: no kind required. */
  readonly stack: { readonly adapter: string; readonly checks?: readonly CheckKind[] };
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
export type ConfigLayer = ConfigLayerV1 | ConfigLayerV2 | ConfigLayerV3 | ConfigLayerV4;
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
export type EffectiveConfig =
  EffectiveConfigV1 | EffectiveConfigV2 | EffectiveConfigV3 | EffectiveConfigV4;
export type ConfigLayerName = 'defaults' | 'project' | 'override' | 'effective';
export type ConfigRefusalCode =
  | 'invalid_json'
  | 'invalid_document'
  | 'unsupported_version'
  | 'secret_value'
  | 'invalid_pattern'
  | 'invalid_reference'
  | 'protected_override'
  | 'unsupported_source'
  | 'source_unavailable';

export class ConfigRefusal extends Error {
  readonly code: ConfigRefusalCode;
  readonly layer: ConfigLayerName | undefined;

  constructor(code: ConfigRefusalCode, layer?: ConfigLayerName) {
    super(code);
    this.name = 'ConfigRefusal';
    this.code = code;
    this.layer = layer;
  }
}
