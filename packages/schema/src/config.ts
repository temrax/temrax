import schemaV1 from '../config-v1.schema.json' with { type: 'json' };
import schemaV2 from '../config-v2.schema.json' with { type: 'json' };
import schemaV3 from '../config-v3.schema.json' with { type: 'json' };
import { compileResultSchema } from './schema.ts';
import {
  ConfigRefusal,
  type ConfigLayer,
  type ConfigVersion,
  type ExecutionSettings,
  type ObservationSettings,
} from './config-types.ts';
import { compileSecretPatterns, checkConfiguredSecrets } from './config-secrets.ts';
import { decodeJsonText, isCalendarDate, readSchemaVersion } from './json-text.ts';

export * from './config-types.ts';
export {
  checkConfiguredSecrets,
  compileSecretPatterns,
  fixedSecretPatterns,
} from './config-secrets.ts';

// The reader picks the schema by the exact integer version; versions 1 and 2 stay frozen beside 3.
const schemas = new Map<ConfigVersion, (value: unknown) => boolean>([
  [1, compileResultSchema(schemaV1)],
  [2, compileResultSchema(schemaV2)],
  [3, compileResultSchema(schemaV3)],
]);
const supportedVersions: readonly ConfigVersion[] = [1, 2, 3];
const maximumConfigLength = 1024 * 1024;
/** Variable names with this prefix belong to observation; credentials cannot use them. */
export const observationVariablePrefix = 'TEMRAX_OBS_';
/** Layer 1 of the observation section: versions 2 and 3, and observers of version 1. */
export const observationDefaults: ObservationSettings = Object.freeze({
  destination: 'file',
  namespace: 'observation',
  freeText: false,
  paths: 'pseudonymize',
  predicate: 'default',
});

/** Layer 1 of the execution section: version 3, and slots of versions 1 and 2. */
export const executionDefaults: ExecutionSettings = Object.freeze({
  slots: Object.freeze({
    load: 2,
    lanes: 1,
    exclusive: true,
    acquisitionDeadlineMs: 14400000,
    runtimeLimitMs: 3600000,
    reportIntervalMs: 60000,
    cancelWaitMs: 120000,
    stateDir: 'default',
  }),
  resources: Object.freeze([]),
});

const refuse = (code: ConfigRefusal['code']) => new ConfigRefusal(code);

function checkUnique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new ConfigRefusal('invalid_document');
}

function checkSectionSemantics(layer: ConfigLayer): void {
  checkUnique((layer.models ?? []).map((model) => model.id));
  checkUnique((layer.credentials?.names ?? []).map((credential) => credential.provider));
  checkUnique((layer.credentials?.names ?? []).map((credential) => credential.name));
  checkUnique((layer.router?.assignments ?? []).map((assignment) => assignment.role));
  for (const assignment of layer.router?.assignments ?? []) checkUnique(assignment.profiles);
  for (const model of layer.models ?? []) {
    if (model.endpoint === undefined) continue;
    let endpoint: URL;
    try {
      endpoint = new URL(model.endpoint);
    } catch {
      throw new ConfigRefusal('invalid_document');
    }
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash)
      throw new ConfigRefusal('invalid_document');
  }
  for (const record of layer.delivery?.stages ?? []) {
    if (!isCalendarDate(record.date)) throw new ConfigRefusal('invalid_document');
  }
  // Versions 2 and 3 reserve the observation prefix; version 1 keeps its meaning.
  if (layer.schemaVersion !== 1) {
    const names = [
      ...(layer.credentials?.names ?? []).map((credential) => credential.name),
      ...(layer.models ?? []).flatMap((model) => model.credentialName ?? []),
    ];
    if (names.some((name) => name.startsWith(observationVariablePrefix)))
      throw new ConfigRefusal('invalid_document');
  }
  if (layer.schemaVersion === 3) {
    checkUnique((layer.execution?.resources ?? []).map((resource) => resource.name));
    const slots = layer.execution?.slots;
    // Checked where a layer states both; the effective result always states both.
    if (slots?.lanes !== undefined && slots.load !== undefined && slots.lanes > slots.load)
      throw new ConfigRefusal('invalid_document');
  }
  checkConfiguredSecrets(layer, compileSecretPatterns(layer.security?.secretPatterns ?? []));
}

export function parseConfig(text: string): ConfigLayer {
  const document = decodeJsonText(text, maximumConfigLength, refuse);
  const version = readSchemaVersion(document, supportedVersions, refuse);
  if (!schemas.get(version)!(document)) throw new ConfigRefusal('invalid_document');
  const layer: ConfigLayer = JSON.parse(text);
  checkSectionSemantics(layer);
  return layer;
}
