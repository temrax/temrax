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
}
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
export type ConfigLayer = ConfigLayerV1 | ConfigLayerV2;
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
export type EffectiveConfig = EffectiveConfigV1 | EffectiveConfigV2;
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
