import schemaV1 from '../config-v1.schema.json' with { type: 'json' };
import schemaV2 from '../config-v2.schema.json' with { type: 'json' };
import schemaV3 from '../config-v3.schema.json' with { type: 'json' };
import schemaV4 from '../config-v4.schema.json' with { type: 'json' };
import { compileResultSchema } from './schema.ts';
import {
  ConfigRefusal,
  type ConfigLayer,
  type ConfigVersion,
  type EvidenceSettings,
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

// The reader picks the schema by the exact integer version; versions 1 to 3 stay frozen beside 4.
const schemas = new Map<ConfigVersion, (value: unknown) => boolean>([
  [1, compileResultSchema(schemaV1)],
  [2, compileResultSchema(schemaV2)],
  [3, compileResultSchema(schemaV3)],
  [4, compileResultSchema(schemaV4)],
]);
const supportedVersions: readonly ConfigVersion[] = [1, 2, 3, 4];
const maximumConfigLength = 1024 * 1024;
/** Variable names with this prefix belong to observation; credentials cannot use them. */
export const observationVariablePrefix = 'TEMRAX_OBS_';
/** Layer 1 of the observation section: versions 2 to 4, and observers of version 1. */
export const observationDefaults: ObservationSettings = Object.freeze({
  destination: 'file',
  namespace: 'observation',
  freeText: false,
  paths: 'pseudonymize',
  predicate: 'default',
});

/**
 * What an absent `router.readConfinement` and `router.qualificationMaxAgeDays` mean: the `strict`
 * read confinement, and a remembered qualification valid for 7 days. Version 4 may state them; no
 * version fills them in.
 */
export const routerReadDefaults = Object.freeze({
  readConfinement: 'strict',
  qualificationMaxAgeDays: 7,
} as const);

/** Layer 1 of the execution section: versions 3 and 4, and slots of versions 1 and 2. */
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

/** Layer 1 of the evidence section: version 4, and verification of versions 1 to 3. */
export const evidenceDefaults: EvidenceSettings = Object.freeze({
  verify: Object.freeze({ unknown: 'broad', growthApproval: 20, effectLevel: 'observing' }),
  git: Object.freeze({ approvalRef: 'refs/temrax/approvals', markerRef: 'refs/temrax/marker' }),
  collection: Object.freeze({ recommendAfter: 10 }),
  store: Object.freeze({ destination: 'local' }),
  stack: Object.freeze({ adapter: 'node' }),
});

const refuse = (code: ConfigRefusal['code']) => new ConfigRefusal(code);

function checkUnique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new ConfigRefusal('invalid_document');
}

/** Two refs collide when they are equal or one lies inside the other (Git cannot hold both). */
export function refsCollide(left: string, right: string): boolean {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

// Checked where a layer states the refs; the effective result states all of them.
function checkEvidenceRefs(layer: ConfigLayer): void {
  if (layer.schemaVersion !== 4) return;
  const refs = [layer.evidence?.git?.approvalRef, layer.evidence?.git?.markerRef].filter(
    (ref) => ref !== undefined,
  );
  const namespace = layer.observation?.namespace;
  // Evidence never lies in the observation namespace (REQ-VERIFY-021).
  if (namespace !== undefined) refs.push('refs/temrax/' + namespace);
  for (const [index, ref] of refs.entries()) {
    for (const other of refs.slice(index + 1))
      if (refsCollide(ref, other)) throw new ConfigRefusal('invalid_document');
  }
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
  // Versions 2 to 4 reserve the observation prefix; version 1 keeps its meaning.
  if (layer.schemaVersion !== 1) {
    const names = [
      ...(layer.credentials?.names ?? []).map((credential) => credential.name),
      ...(layer.models ?? []).flatMap((model) => model.credentialName ?? []),
    ];
    if (names.some((name) => name.startsWith(observationVariablePrefix)))
      throw new ConfigRefusal('invalid_document');
  }
  if (layer.schemaVersion === 3 || layer.schemaVersion === 4) {
    checkUnique((layer.execution?.resources ?? []).map((resource) => resource.name));
    const slots = layer.execution?.slots;
    // Checked where a layer states both; the effective result always states both.
    if (slots?.lanes !== undefined && slots.load !== undefined && slots.lanes > slots.load)
      throw new ConfigRefusal('invalid_document');
  }
  checkEvidenceRefs(layer);
  // A required check kind is named once.
  if (layer.schemaVersion === 4) checkUnique(layer.evidence?.stack?.checks ?? []);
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
