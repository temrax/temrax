import {
  ConfigRefusal,
  parseConfig,
  compileSecretPatterns,
  checkConfiguredSecrets,
  type ConfigLayer,
  type ConfigLayerName,
  type EffectiveConfig,
  evidenceDefaults,
  executionDefaults,
  observationDefaults,
} from '@temrax/schema/config';
import { readConfigSource, validateConfigSource, type ConfigSource } from './config-source.ts';

export {
  ConfigRefusal,
  evidenceDefaults,
  executionDefaults,
  observationDefaults,
  routerReadDefaults,
} from '@temrax/schema/config';
export type {
  ConfigLayer,
  EffectiveConfig,
  ReadConfinement,
  EffectiveConfigV1,
  EffectiveConfigV2,
  EffectiveConfigV3,
  EffectiveConfigV4,
  EvidenceSettings,
  ExecutionSettings,
  ObservationSettings,
} from '@temrax/schema/config';
export type { ConfigSource } from './config-source.ts';

const defaultText = JSON.stringify({
  schemaVersion: 1,
  router: {
    route: 'api-first',
    assignments: [],
    maxBudgetUsd: 0,
    timeoutMs: 60000,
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
    if (error instanceof ConfigRefusal) throw new ConfigRefusal(error.code, name);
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
  for (const model of profiles.values()) {
    if (
      model.credentialName !== undefined &&
      credentials.get(model.credentialName) !== model.provider
    )
      throw new ConfigRefusal('invalid_reference');
  }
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
  if (version !== 1) merged = mergeObjects(merged, { observation: { ...observationDefaults } });
  if (version >= 3)
    merged = mergeObjects(merged, {
      execution: { slots: { ...executionDefaults.slots }, resources: [] },
    });
  if (version === 4) merged = mergeObjects(merged, { evidence: structuredClone(evidenceDefaults) });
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
