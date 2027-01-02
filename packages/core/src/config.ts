import {
  ConfigRefusal,
  fromVersion5,
  fromVersion7,
  fromVersion10,
  fromVersion11,
  parseConfig,
  compileSecretPatterns,
  checkConfiguredSecrets,
  type ClientAgent,
  type ConfigLayer,
  type ConfigLayerName,
  type ConfigLayerV10,
  type ConfigLayerV11,
  type ConfigLayerV12,
  type EffectiveConfig,
  type MergeGovernanceSettings,
  type OperationSettings,
  type ReviewSettings,
  type WorkSettings,
  type WrittenBy,
  contractRefDefault,
  evidenceDefaults,
  executionDefaults,
  mergeGovernanceDefaults,
  observationDefaults,
  observationDefaultsV7,
  operationDefaults,
  reviewDefaults,
  workDefaults,
} from '@temrax/schema/config';
import { readConfigSource, validateConfigSource, type ConfigSource } from './config-source.ts';

export {
  ConfigRefusal,
  contractRefDefault,
  fromVersion2,
  fromVersion3,
  fromVersion4,
  fromVersion5,
  fromVersion6,
  fromVersion7,
  fromVersion8,
  fromVersion9,
  fromVersion10,
  fromVersion11,
  fromVersion12,
  evidenceDefaults,
  executionDefaults,
  mergeGovernanceDefaults,
  observationDefaults,
  observationDefaultsV7,
  operationDefaults,
  reviewDefaults,
  routerReadDefaults,
  workDefaults,
} from '@temrax/schema/config';
export type {
  ClientAgent,
  ConfigLayer,
  EffectiveConfig,
  ReadConfinement,
  EffectiveConfigV1,
  EffectiveConfigV2,
  EffectiveConfigV3,
  EffectiveConfigV4,
  EffectiveConfigV5,
  EffectiveConfigV6,
  EffectiveConfigV7,
  EffectiveConfigV8,
  EffectiveConfigV9,
  EffectiveConfigV10,
  EffectiveConfigV11,
  EffectiveConfigV12,
  EffectiveConfigFromV5,
  EvidenceSettings,
  ExecutionSettings,
  FamilyMode,
  FamilyPolicy,
  FamilyPolicyEntry,
  FindingLevel,
  MergeGovernanceSettings,
  ObservationSettings,
  ObservationSettingsV7,
  OperationMode,
  OperationSettings,
  RequiredReview,
  ReviewSettings,
  WorkSettings,
  WrittenBy,
} from '@temrax/schema/config';
export {
  configurationAnswer,
  configurationQuestion,
  readConfigSource,
  type ConfigSource,
  type NoConfiguration,
} from './config-source.ts';

const defaultText = JSON.stringify({
  schemaVersion: 1,
  router: {
    route: 'api-first',
    assignments: [],
    maxBudgetUsd: 0,
    timeoutMs: 1_800_000,
    effectLevel: 'observing',
  },
  models: [],
  credentials: { names: [] },
  security: { exclude: [], secretPatterns: [], readProfile: { denyPaths: [], allowedTools: [] } },
});

export interface ConfigLayers {
  readonly project?: string;
  readonly override?: string;
}
export interface LoadConfigOptions {
  readonly source: ConfigSource;
  readonly override?: string;
}
export interface ConfigReader {
  readonly read: (source: ConfigSource) => Promise<string>;
}

function inLayer<T>(name: ConfigLayerName, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ConfigRefusal) throw new ConfigRefusal(error.code, name, error.issue);
    throw error;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkOptions(value: unknown, fields: readonly string[]): void {
  if (!record(value) || Object.keys(value).some((key) => !fields.includes(key)))
    throw new ConfigRefusal('invalid_document');
}

function mergeObjects(
  lower: Record<string, unknown>,
  upper: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...lower };
  for (const [key, value] of Object.entries(upper)) {
    const previous = Object.hasOwn(lower, key) ? lower[key] : undefined;
    merged[key] = record(previous) && record(value) ? mergeObjects(previous, value) : value;
  }
  return merged;
}

function checkOverride(layer: ConfigLayer): void {
  if (
    Object.keys(layer).some((key) => !['schemaVersion', 'router'].includes(key)) ||
    Object.keys(layer.router ?? {}).some(
      (key) =>
        !['route', 'assignments', 'maxBudgetUsd', 'timeoutMs', 'readConfinement'].includes(key),
    )
  )
    throw new ConfigRefusal('protected_override');
}

function checkReferences(config: ConfigLayer): void {
  const profiles = new Map((config.models ?? []).map((model) => [model.id, model]));
  const credentials = new Map(
    (config.credentials?.names ?? []).map((entry) => [entry.name, entry.provider]),
  );
  for (const assignment of config.router?.assignments ?? []) {
    for (const profile of assignment.profiles) {
      if (!profiles.has(profile)) throw new ConfigRefusal('invalid_reference');
    }
  }
  for (const { profiles: named = [] } of fromVersion10(config) ? (config.agents ?? []) : [])
    if (!named.every((id) => profiles.has(id))) throw new ConfigRefusal('invalid_reference');
  if (fromVersion10(config)) checkWrittenBy(config);
  for (const model of profiles.values()) {
    if (
      model.credentialName !== undefined &&
      credentials.get(model.credentialName) !== model.provider
    )
      throw new ConfigRefusal('invalid_reference');
  }
}

/**
 * An entry of `review.writtenBy` that no review could ever use is a mistake: its role reviews
 * nothing, or nobody known is the author it names. The jobs of a role that writes or plans tests do
 * not ask who wrote.
 */
function checkWrittenBy({
  models = [],
  review,
  work,
  qa,
}: ConfigLayerV10 | ConfigLayerV11 | ConfigLayerV12): void {
  const named = (list: readonly { readonly role: string }[] = []) => list.map(({ role }) => role);
  const governed = named(review?.familyPolicy);
  const reviewing = [...named(review?.required), review?.second?.role];
  const planning = named(qa?.required);
  for (const { role, family, model, profiles } of review?.writtenBy ?? []) {
    const reviews =
      governed.includes(role) &&
      !work?.roles?.includes(role) &&
      (reviewing.includes(role) || !planning.includes(role));
    const known = models.some((entry) => entry.family === family || entry.model === model);
    if (!reviews || !known || !profiles.every((id) => models.some((entry) => entry.id === id)))
      throw new ConfigRefusal('invalid_reference');
  }
}

/**
 * Differences from single-user defaults. Slots and credentials stay local in both modes.
 * Empty stages and approvers grant nothing: the effective reader requires the project to
 * supply both, even when the input layer omitted them entirely.
 */
export const teamPreset = Object.freeze({
  delivery: Object.freeze({ stages: Object.freeze([]) }),
  observation: Object.freeze({ destination: 'git-ref' }),
  evidence: Object.freeze({ verify: Object.freeze({ effectLevel: 'required' }) }),
  mergeGovernance: Object.freeze({
    gate: Object.freeze({ effectLevel: 'required' }),
    verdict: Object.freeze({ effectLevel: 'required' }),
  }),
} as const);

/** The required workflow is a project decision. */
export function teamCheck(config: EffectiveConfig) {
  return 'teamCheck' in config ? config.teamCheck : undefined;
}

/** The operation section of version 5; versions 1 to 4 run as `single-user`. */
export function operationSettings(config: EffectiveConfig): OperationSettings {
  return fromVersion5(config) ? config.operation : operationDefaults;
}

/** Only the target configuration can reserve the merge for the owner. */
export function ownerMerges(config: EffectiveConfig): boolean {
  return fromVersion11(config) && config.operation.merge === 'owner';
}

/** The review section of version 5; versions 1 to 4 get the defaults. */
export function reviewSettings(config: EffectiveConfig): ReviewSettings {
  return fromVersion5(config) ? config.review : reviewDefaults;
}

/** The merge governance section of version 5; versions 1 to 4 get the defaults. */
export function mergeGovernanceSettings(config: EffectiveConfig): MergeGovernanceSettings {
  return fromVersion5(config) ? config.mergeGovernance : mergeGovernanceDefaults;
}

/** Older projects have no eligible worker roles. */
export function workSettings(config: EffectiveConfig): WorkSettings {
  return fromVersion7(config) ? config.work : workDefaults;
}

/** The agents that work in a client, as the project wrote them down from version 10 on. */
export function clientAgents(config: EffectiveConfig): readonly ClientAgent[] {
  return fromVersion10(config) ? (config.agents ?? []) : [];
}

/** The reviewers for each author, as the project wrote them down from version 10 on. */
export function writtenByEntries(config: EffectiveConfig): readonly WrittenBy[] {
  return fromVersion10(config) ? (config.review.writtenBy ?? []) : [];
}

/** Pure layer seam. Project and override text must be supplied by a trusted launcher. */
export function resolveConfig(layers: ConfigLayers = {}): EffectiveConfig {
  checkOptions(layers, ['project', 'override']);
  const defaults = inLayer('defaults', () => parseConfig(defaultText));
  const project =
    layers.project === undefined
      ? undefined
      : inLayer('project', () => parseConfig(layers.project!));
  const override =
    layers.override === undefined
      ? undefined
      : inLayer('override', () => {
          const layer = parseConfig(layers.override!);
          checkOverride(layer);
          return layer;
        });
  // The project layer decides the version and so the meaning; an override of any version may
  // change only router fields, which mean the same in all of them.
  const version = project?.schemaVersion ?? 1;
  let merged: Record<string, unknown> = { ...defaults };
  if (version >= 2)
    merged = mergeObjects(merged, {
      observation: { ...(version >= 7 ? observationDefaultsV7 : observationDefaults) },
    });
  if (version >= 3)
    merged = mergeObjects(merged, {
      execution: { slots: { ...executionDefaults.slots }, resources: [] },
    });
  if (version >= 4) merged = mergeObjects(merged, { evidence: structuredClone(evidenceDefaults) });
  if (version >= 5) {
    merged = mergeObjects(merged, {
      evidence: { git: { contractRef: contractRefDefault } },
      operation: { ...operationDefaults },
      review: structuredClone(reviewDefaults),
      mergeGovernance: structuredClone(mergeGovernanceDefaults),
    });
    if (project !== undefined && fromVersion5(project) && project.operation?.mode === 'team')
      merged = mergeObjects(merged, structuredClone(teamPreset));
  }
  if (version >= 7) merged = mergeObjects(merged, { work: structuredClone(workDefaults) });
  if (version >= 9) merged = mergeObjects(merged, { router: { budgetPolicy: 'stop' } });
  if (project) merged = mergeObjects(merged, { ...project });
  if (override) merged = mergeObjects(merged, { ...override });
  merged.schemaVersion = version;
  const effective = inLayer('effective', () => {
    const checked = parseConfig(JSON.stringify(merged));
    checkReferences(checked);
    return checked as EffectiveConfig;
  });
  const patterns = compileSecretPatterns(effective.security.secretPatterns);
  for (const [name, layer] of [
    ['defaults', defaults],
    ['project', project],
    ['override', override],
  ] as const) {
    if (layer) inLayer(name, () => checkConfiguredSecrets(layer, patterns));
  }
  return effective;
}

/** Reads a fixed file from an explicitly trusted source; never searches the candidate or cwd. */
export async function loadConfig(
  options: LoadConfigOptions,
  reader: ConfigReader = { read: readConfigSource },
): Promise<EffectiveConfig> {
  checkOptions(options, ['source', 'override']);
  validateConfigSource(options.source);
  let project: string;
  try {
    project = await reader.read(options.source);
  } catch (error) {
    if (error instanceof ConfigRefusal) throw error;
    throw new ConfigRefusal('source_unavailable', 'project');
  }
  return resolveConfig({ project, override: options.override });
}
