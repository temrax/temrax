import schemaV1 from '../config-v1.schema.json' with { type: 'json' };
import schemaV2 from '../config-v2.schema.json' with { type: 'json' };
import schemaV3 from '../config-v3.schema.json' with { type: 'json' };
import schemaV4 from '../config-v4.schema.json' with { type: 'json' };
import schemaV5 from '../config-v5.schema.json' with { type: 'json' };
import schemaV6 from '../config-v6.schema.json' with { type: 'json' };
import schemaV7 from '../config-v7.schema.json' with { type: 'json' };
import schemaV8 from '../config-v8.schema.json' with { type: 'json' };
import schemaV9 from '../config-v9.schema.json' with { type: 'json' };
import schemaV10 from '../config-v10.schema.json' with { type: 'json' };
import schemaV11 from '../config-v11.schema.json' with { type: 'json' };
import schemaV12 from '../config-v12.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord, type SchemaTrace } from './schema.ts';
import {
  ConfigRefusal,
  type ClientAgent,
  type ConfigIssue,
  type ConfigLayer,
  type ConfigVersion,
  type EvidenceSettings,
  type ExecutionSettings,
  type MergeGovernanceSettings,
  type ObservationSettings,
  type ObservationSettingsV7,
  type OperationSettings,
  type ProviderRelease,
  type ReviewSettings,
  type TestCommandConfig,
  type WorkSettings,
  type WrittenBy,
} from './config-types.ts';
import { compileSecretPatterns, checkConfiguredSecrets } from './config-secrets.ts';
import {
  type JsonProblem,
  type Refuse,
  decodeJsonText,
  describeJsonValue,
  hasFixedSecret,
  isCalendarDate,
  readSchemaVersion,
  syntaxOffset,
} from './json-text.ts';

export * from './config-types.ts';
export {
  checkConfiguredSecrets,
  compileSecretPatterns,
  fixedSecretPatterns,
} from './config-secrets.ts';

// Only the exact integer version selects a schema. Older schemas stay frozen.
const schemas = new Map<ConfigVersion, ReturnType<typeof compileResultSchema>>([
  [1, compileResultSchema(schemaV1)],
  [2, compileResultSchema(schemaV2)],
  [3, compileResultSchema(schemaV3)],
  [4, compileResultSchema(schemaV4)],
  [5, compileResultSchema(schemaV5)],
  [6, compileResultSchema(schemaV6)],
  [7, compileResultSchema(schemaV7)],
  [8, compileResultSchema(schemaV8)],
  [9, compileResultSchema(schemaV9)],
  [10, compileResultSchema(schemaV10)],
  [11, compileResultSchema(schemaV11)],
  [12, compileResultSchema(schemaV12)],
]);
const supportedVersions = [...schemas.keys()];
const maximumConfigLength = 1024 * 1024;

// A layer or an effective configuration: what the version guards need.
type Versioned = { readonly schemaVersion: number };

// Version guards: whether a configuration has the sections of a version or of a later one. Every
// later version keeps every section of the earlier ones, so a check is "this version or later" and
// never names one version; a new version is added here, not at each check.
/** Versions 2 and later: the observation section. */
export const fromVersion2 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 }> => config.schemaVersion >= 2;
/** Versions 3 and later: the execution section. */
export const fromVersion3 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 }> => config.schemaVersion >= 3;
/** Versions 4 and later: the evidence section. */
export const fromVersion4 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 }> => config.schemaVersion >= 4;
/** Versions 5 and later: the operation, review and merge governance sections, the contract store. */
export const fromVersion5 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 }> => config.schemaVersion >= 5;
/** Versions 6 and later: the project's data release (`security.providerData`). */
export const fromVersion6 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 }> => config.schemaVersion >= 6;
/** Versions 7 and later: work settings and the measurement line switch. */
export const fromVersion7 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 }> =>
  config.schemaVersion >= 7;
/** Versions 8 and later can require QA plans. */
export const fromVersion8 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 }> =>
  config.schemaVersion >= 8;
/** Versions 9 and later can turn the job budget into a warning. */
export const fromVersion9 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 }> =>
  config.schemaVersion >= 9;
/** Versions 10 and later can name test commands and environment variables of the stack. */
export const fromVersion10 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 }> =>
  config.schemaVersion >= 10;
/** Versions 11 and later can reserve the merge for the owner. */
export const fromVersion11 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 }> =>
  config.schemaVersion >= 11;
/** Versions 12 and later can share the results of landed changes. */
export const fromVersion12 = <T extends Versioned>(
  config: T,
): config is Exclude<T, { readonly schemaVersion: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 }> =>
  config.schemaVersion >= 12;

/** Variable names with this prefix belong to observation. Credentials cannot use them. */
export const observationVariablePrefix = 'TEMRAX_OBS_';
/** Observation defaults through version 6, including observers of version 1. */
export const observationDefaults: ObservationSettings = Object.freeze({
  destination: 'file',
  namespace: 'observation',
  freeText: false,
  paths: 'pseudonymize',
  predicate: 'default',
});
export const observationDefaultsV7: ObservationSettingsV7 = Object.freeze({
  ...observationDefaults,
  measurementLine: false,
});
export const workDefaults: WorkSettings = Object.freeze({
  roles: Object.freeze([]),
  timeoutMs: 3600000,
  maxConcurrentTurns: 1,
});

/**
 * What an absent `router.readConfinement` and `router.qualificationMaxAgeDays` mean: the `strict`
 * read confinement, and a remembered qualification valid for 7 days. Versions from 4 may state them; no
 * version fills them in.
 */
export const routerReadDefaults = Object.freeze({
  readConfinement: 'strict',
  qualificationMaxAgeDays: 7,
} as const);

/** Layer 1 of the execution section from version 3, and slots of versions 1 and 2. */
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

/** Layer 1 of the evidence section from version 4, and verification of versions 1 to 3. */
export const evidenceDefaults: EvidenceSettings = Object.freeze({
  verify: Object.freeze({ unknown: 'broad', growthApproval: 20, effectLevel: 'observing' }),
  git: Object.freeze({ approvalRef: 'refs/temrax/approvals', markerRef: 'refs/temrax/marker' }),
  collection: Object.freeze({ recommendAfter: 10 }),
  store: Object.freeze({ destination: 'local' }),
  stack: Object.freeze({ adapter: 'node' }),
});
/** Layer 1 of `evidence.git.contractRef` from version 5, the ref of the contract store. */
export const contractRefDefault = 'refs/temrax/contracts';
/** Layer 1 of the operation section: version 5, and the meaning of versions 1 to 4. */
export const operationDefaults: OperationSettings = Object.freeze({ mode: 'single-user' });
/**
 * Layer 1 of the review section: version 5, and the meaning of versions 1 to 4. No role has a
 * family policy, so a review of any role is blocked until the project names one (REQ-REVIEW-003).
 */
export const reviewDefaults: ReviewSettings = Object.freeze({
  familyMode: 'cross-family',
  familyPolicy: Object.freeze([]),
  required: Object.freeze([]),
  rounds: 2,
  shortCheck: true,
  fixLevels: Object.freeze(['blocker', 'major'] as const),
  second: Object.freeze({ role: 'second-review', tags: Object.freeze([]) }),
  acceptNonStrict: false,
});
/** Layer 1 of the merge governance section: no approver, gate and verdict `observing`. */
export const mergeGovernanceDefaults: MergeGovernanceSettings = Object.freeze({
  approvers: Object.freeze([]),
  gate: Object.freeze({ effectLevel: 'observing' }),
  verdict: Object.freeze({ effectLevel: 'observing' }),
});

function tryIssue(explain: () => ConfigIssue | undefined): ConfigIssue | undefined {
  try {
    return explain();
  } catch {
    // An explanation is optional. Keep the original refusal if it fails.
    return undefined;
  }
}

function checkUnique(values: readonly string[], place: string): void {
  if (new Set(values).size !== values.length)
    throw new ConfigRefusal(
      'invalid_document',
      undefined,
      tryIssue(() => listIssue(place)),
    );
}

/** Sorted by JavaScript string order (UTF-16 code units) and free of duplicates. */
function checkSortedUnique(values: readonly string[], place: string): void {
  if (!values.every((value, index) => index === 0 || values[index - 1]! < value))
    throw new ConfigRefusal(
      'invalid_document',
      undefined,
      tryIssue(() => listIssue(place, values)),
    );
}

/** Two refs collide when they are equal or one lies inside the other (Git cannot hold both). */
export function refsCollide(left: string, right: string): boolean {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}

/** Where a project shares the results of its landed changes. */
export const sharedResultRef = 'refs/temrax/shared';

// Checked where a layer states the refs; the effective result states all of them.
function checkEvidenceRefs(layer: ConfigLayer): void {
  if (!fromVersion4(layer)) return;
  const refs = [
    layer.evidence?.git?.approvalRef,
    layer.evidence?.git?.markerRef,
    layer.evidence?.git?.contractRef,
  ].filter((ref) => ref !== undefined);
  const namespace = layer.observation?.namespace;
  // Evidence never lies in the observation namespace (REQ-VERIFY-021).
  if (namespace !== undefined) refs.push('refs/temrax/' + namespace);
  for (const [index, ref] of refs.entries()) {
    for (const other of refs.slice(index + 1))
      if (refsCollide(ref, other)) throw new ConfigRefusal('invalid_document');
  }
  if (
    fromVersion12(layer) &&
    layer.observation?.shareResults &&
    refs.some((ref) => refsCollide(ref, sharedResultRef))
  )
    throw new ConfigRefusal(
      'invalid_document',
      undefined,
      issue(
        'observation.shareResults',
        `needs the ref ${sharedResultRef}, which this configuration uses for something else`,
      ),
    );
}

function checkSectionSemantics(layer: ConfigLayer): void {
  checkUnique(
    (layer.models ?? []).map((model) => model.id),
    'models',
  );
  checkUnique(
    (layer.credentials?.names ?? []).map((credential) => credential.provider),
    'credentials.names',
  );
  checkUnique(
    (layer.credentials?.names ?? []).map((credential) => credential.name),
    'credentials.names',
  );
  const assigned = (layer.router?.assignments ?? []).map((assignment) => assignment.role);
  checkUnique(assigned, 'router.assignments');
  if (fromVersion7(layer)) {
    const roles = layer.work?.roles ?? [];
    checkUnique(roles, 'work.roles');
    if (roles.some((role) => !assigned.includes(role)))
      throw new ConfigRefusal('invalid_reference');
  }
  for (const [i, assignment] of (layer.router?.assignments ?? []).entries())
    checkUnique(assignment.profiles, `router.assignments[${i}].profiles`);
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
  // Version 1 predates the reserved observation prefix.
  if (fromVersion2(layer)) {
    const names = [
      ...(layer.credentials?.names ?? []).map((credential) => credential.name),
      ...(layer.models ?? []).flatMap((model) => model.credentialName ?? []),
    ];
    if (names.some((name) => name.startsWith(observationVariablePrefix)))
      throw new ConfigRefusal('invalid_document');
  }
  if (fromVersion3(layer)) {
    checkUnique(
      (layer.execution?.resources ?? []).map((resource) => resource.name),
      'execution.resources',
    );
    const slots = layer.execution?.slots;
    // Checked where a layer states both; the effective result always states both.
    if (slots?.lanes !== undefined && slots.load !== undefined && slots.lanes > slots.load)
      throw new ConfigRefusal('invalid_document');
  }
  checkEvidenceRefs(layer);
  // A required check kind is named once.
  if (fromVersion4(layer))
    checkUnique(layer.evidence?.stack?.checks ?? [], 'evidence.stack.checks');
  if (fromVersion5(layer)) checkGovernance(layer);
  if (fromVersion6(layer)) checkProviderData(layer.security?.providerData ?? []);
  if (fromVersion10(layer)) {
    checkTestCommands(layer.evidence?.stack?.commands ?? []);
    checkEnvironmentNames(layer.evidence?.stack?.environment ?? []);
    checkClientAgents(layer.agents ?? [], assigned);
    checkWrittenBy(layer.review?.writtenBy ?? [], assigned);
  }
  checkConfiguredSecrets(layer, compileSecretPatterns(layer.security?.secretPatterns ?? []));
}

/**
 * The rules of version 6's data release beyond the schema: one entry per provider, and in each entry
 * an operation and a side named once.
 */
function checkProviderData(releases: readonly ProviderRelease[]): void {
  checkUnique(
    releases.map((release) => release.provider),
    'security.providerData',
  );
  for (const [i, release] of releases.entries()) {
    checkUnique(release.operations, `security.providerData[${i}].operations`);
    checkUnique(release.sides, `security.providerData[${i}].sides`);
  }
}

/**
 * Each agent once for a client, with a model to take. An agent that Temrax starts has its models in
 * `router.assignments`: two places could contradict each other.
 */
function checkClientAgents(agents: readonly ClientAgent[], routed: readonly string[]): void {
  checkUnique(
    agents.map(({ agent, client }) => client + ' ' + agent),
    'agents',
  );
  for (const [i, { agent, callerModel, profiles }] of agents.entries()) {
    if (routed.includes(agent)) throw new ConfigRefusal('agent_routed');
    if (!callerModel && !profiles) throw new ConfigRefusal('invalid_document');
    checkUnique(profiles ?? [], `agents[${i}].profiles`);
  }
}

/**
 * Each entry names one author, a family or a model, and a role has one entry for each author. The
 * role needs its general list in the same layer: an override must not be what completes a project.
 */
function checkWrittenBy(entries: readonly WrittenBy[], assigned: readonly string[]): void {
  checkUnique(
    entries.map(({ role, family, model }) => JSON.stringify([role, family, model])),
    'review.writtenBy',
  );
  for (const [i, { role, family, model, profiles }] of entries.entries()) {
    if (!assigned.includes(role)) throw new ConfigRefusal('invalid_reference');
    if ((family === undefined) === (model === undefined))
      throw new ConfigRefusal('invalid_document');
    checkUnique(profiles, `review.writtenBy[${i}].profiles`);
  }
}

const credentialWord = /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY/u;
const credentialParts = new Set(['KEY', 'KEYS', 'PAT', 'PWD', 'AUTH', 'COOKIE']);

/**
 * Whether a variable may never reach a test command: the name of a credential (Temrax's own all
 * begin with `TEMRAX_`), or a variable that changes the program watching the command. Names compare
 * without case, as on Windows.
 */
function isWithheldName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    /^(?:TEMRAX_|LD_|DYLD_|NODE_OPTIONS$)/u.test(upper) ||
    credentialWord.test(upper) ||
    upper.split('_').some((part) => credentialParts.has(part))
  );
}

function checkEnvironmentNames(names: readonly string[]): void {
  checkUnique(
    names.map((name) => name.toUpperCase()),
    'evidence.stack.environment',
  );
  if (names.some(isWithheldName)) throw new ConfigRefusal('environment_name');
}

const isLiteral = (segment: string) => !segment.includes('*');

/**
 * A report pattern beyond the schema: `**` only as a whole folder, never the file itself, nothing
 * inside `.git`, and in the checkout a fixed folder name beside every wildcard. Reports of an
 * earlier run are deleted at these places, so a pattern must say where they lie.
 */
function checkReportPattern(pattern: string, inCheckout: boolean): void {
  const segments = pattern.replace(/^\{(?:reports|module)\}\//u, '').split('/');
  if (
    segments.some((segment) => segment.includes('**') && segment !== '**') ||
    segments.at(-1) === '**' ||
    segments.some((segment) => segment.toLowerCase() === '.git') ||
    (inCheckout && !segments.every(isLiteral) && !segments.slice(0, -1).some(isLiteral))
  )
    throw new ConfigRefusal('invalid_document');
}

function checkTestCommands(commands: readonly TestCommandConfig[]): void {
  checkUnique(
    commands.map((command) => command.name),
    'evidence.stack.commands',
  );
  for (const [index, command] of commands.entries()) {
    const { cwd = '.', tool, wrapper, args = [], reports, paths } = command;
    const place = `evidence.stack.commands[${index}]`;
    if (paths !== undefined && paths !== 'repository') checkSortedUnique(paths, place + '.paths');
    // A wrapper script names its files, and is itself one of them.
    if (tool.startsWith('./') !== (wrapper !== undefined))
      throw new ConfigRefusal('invalid_document');
    if (wrapper) {
      checkUnique(wrapper, place + '.wrapper');
      const script = (cwd === '.' ? '' : cwd + '/') + tool.slice(2);
      if (
        !wrapper.some((path) => path === script || (path.endsWith('/') && script.startsWith(path)))
      )
        throw new ConfigRefusal('invalid_document');
    }
    if (reports === 'stdout') continue;
    checkUnique(
      reports.map((report) => report.files),
      place + '.reports',
    );
    if (reports.every((place) => place.optional)) throw new ConfigRefusal('invalid_document');
    for (const [i, { files, modules, optional }] of reports.entries()) {
      checkReportPattern(files, !files.startsWith('{reports}/'));
      if (modules === undefined) continue;
      checkUnique(modules, `${place}.reports[${i}].modules`);
      // Modules belong to reports that name them. An optional place cannot demand one.
      if (
        optional ||
        !files.startsWith('{module}/') ||
        modules.every((pattern) => pattern.startsWith('!'))
      )
        throw new ConfigRefusal('invalid_document');
      for (const pattern of modules)
        if (!pattern.startsWith('!')) checkReportPattern(pattern, false);
    }
    // The new folder of a run exists only for a command that is told about it.
    if (
      reports.some((place) => place.files.startsWith('{reports}/')) &&
      !args.some((arg) => arg.includes('{reports}'))
    )
      throw new ConfigRefusal('invalid_document');
  }
}

/** The rules of the review and merge governance sections from version 5 beyond the schema. */
function checkGovernance(layer: Exclude<ConfigLayer, { schemaVersion: 1 | 2 | 3 | 4 }>): void {
  const review = layer.review;
  checkUnique(
    (review?.familyPolicy ?? []).map((entry) => entry.role),
    'review.familyPolicy',
  );
  for (const [place, group] of [
    ['review.required', review?.required],
    ['qa.required', fromVersion8(layer) ? layer.qa?.required : undefined],
  ] as const) {
    if (!group) continue;
    checkUnique(
      group.map((entry) => entry.role),
      place,
    );
    for (const [i, entry] of group.entries())
      if (entry.paths !== 'repository') checkSortedUnique(entry.paths, `${place}[${i}].paths`);
  }
  checkUnique(review?.fixLevels ?? [], 'review.fixLevels');
  checkUnique(review?.second?.tags ?? [], 'review.second.tags');
  // Accounts of the usual platforms compare without case; one account is named once.
  checkUnique(
    (layer.mergeGovernance?.approvers ?? []).map((account) => account.toLowerCase()),
    'mergeGovernance.approvers',
  );
  // Check stated values on each layer. The effective team configuration supplies all three
  // levels and both lists, including empty lists for missing project decisions.
  if (fromVersion10(layer) && layer.teamCheck !== undefined && layer.githubHost !== undefined)
    throw new ConfigRefusal('team_check_host');
  if (layer.operation?.mode !== 'team') return;
  if (fromVersion11(layer) && layer.operation?.merge !== undefined)
    throw new ConfigRefusal('invalid_document');
  // The queue of a team publishes its own records.
  if (fromVersion12(layer) && layer.observation?.shareResults)
    throw new ConfigRefusal(
      'invalid_document',
      undefined,
      issue('observation.shareResults', 'works in a single-user project only'),
    );
  if (fromVersion10(layer) && layer.teamCheck !== undefined)
    throw new ConfigRefusal('team_check_mode_conflict');
  const levels = [
    layer.mergeGovernance?.gate?.effectLevel,
    layer.mergeGovernance?.verdict?.effectLevel,
    layer.evidence?.verify?.effectLevel,
  ];
  if (levels.includes('observing')) throw new ConfigRefusal('invalid_document');
  // Match the gate and the CI wrapper: only the last queue-gate record in list order counts.
  const stages = layer.delivery?.stages;
  if (
    stages !== undefined &&
    stages.findLast((record) => record.component === 'queue-gate')?.stage !== 'required'
  )
    throw new ConfigRefusal('team_queue_gate_required');
  if (layer.mergeGovernance?.approvers?.length === 0)
    throw new ConfigRefusal('team_approvers_required');
}

export function parseConfig(text: string): ConfigLayer {
  const refuse: Refuse = (code, problem) =>
    new ConfigRefusal(code, undefined, problem && tryIssue(() => jsonIssue(text, problem)));
  const document = decodeJsonText(text, maximumConfigLength, refuse);
  const version = readSchemaVersion(document, supportedVersions, refuse);
  if (
    version >= 10 &&
    typeof document === 'object' &&
    document &&
    'teamCheck' in document &&
    document.teamCheck !== 'workflow-pr' &&
    document.teamCheck !== 'workflow-queue'
  )
    throw new ConfigRefusal(
      'team_check_unknown',
      undefined,
      tryIssue(() =>
        allowedIssue('teamCheck', schemaV10.properties.teamCheck.enum, document.teamCheck),
      ),
    );
  const trace: SchemaTrace = {};
  if (!schemas.get(version)!(document, trace))
    throw new ConfigRefusal(
      'invalid_document',
      undefined,
      tryIssue(() => schemaIssue(trace)),
    );
  const layer: ConfigLayer = JSON.parse(text);
  checkSectionSemantics(layer);
  return layer;
}

// Keep explanations in the files the scope guard can load without installed packages.
function issue(place: string, rule: string): ConfigIssue {
  return { place, message: place + ' ' + rule + '.' };
}

function location(path: readonly (string | number)[]): string {
  let place = '';
  for (const part of path) {
    if (typeof part === 'number') place += '[' + part + ']';
    else if (/^[a-zA-Z_][a-zA-Z_0-9-]{0,63}$/u.test(part) && !hasFixedSecret([part]))
      place += (place ? '.' : '') + part;
    else place += '[key of length ' + part.length + ']';
  }
  return place || 'temrax.config.json';
}

function oneEdit(a: string, b: string): boolean {
  if (a.length > b.length) return oneEdit(b, a);
  if (b.length - a.length > 1 || a === b) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
  );
}

function unknownKey(path: readonly (string | number)[], key: string, known: readonly string[]) {
  const suggestion = known.find((name) => oneEdit(key, name));
  return issue(
    location([...path, key]),
    'is an unknown key' + (suggestion ? ' (try ' + suggestion + ')' : ''),
  );
}

function missing(
  path: readonly (string | number)[],
  key: string,
  value: Record<string, unknown>,
  known: readonly string[],
) {
  const typo = Object.keys(value).find((name) => !known.includes(name) && oneEdit(name, key));
  return typo ? unknownKey(path, typo, [key]) : issue(location([...path, key]), 'is required');
}

function allowedIssue(place: string, allowed: readonly string[], value: unknown): ConfigIssue {
  return issue(
    place,
    'must be one of ' + allowed.join(', ') + ' (got ' + describeJsonValue(value) + ')',
  );
}

/** Describe only the failed assertion of the selected schema. Never quote an input value. */
function schemaIssue({ failure }: SchemaTrace): ConfigIssue | undefined {
  if (!failure) return;
  const { schema, keyword, value, path } = failure;
  const place = location(path);
  const actual = ' (got ' + describeJsonValue(value) + ')';
  switch (keyword) {
    case 'type':
      return issue(place, 'must have type ' + schema.type + actual);
    case 'const':
      return issue(place, 'must be ' + String(schema.const) + actual);
    case 'enum':
      return allowedIssue(place, schema.enum!, value);
    case 'required':
    case 'additionalProperties': {
      if (failure.key === undefined || !isRecord(value)) return;
      const known = Object.keys(schema.properties ?? {});
      return keyword === 'required'
        ? missing(path, failure.key, value, known)
        : unknownKey(path, failure.key, known);
    }
    case 'oneOf':
    case 'anyOf':
      return choiceIssue(failure);
    case 'minimum':
      return issue(place, 'must be at least ' + schema.minimum);
    case 'maximum':
      return issue(place, 'must be at most ' + schema.maximum);
    case 'minItems':
      return issue(
        place,
        schema.minItems === 1
          ? 'must not be empty'
          : 'must contain at least ' + schema.minItems + ' items',
      );
    case 'maxItems':
      return issue(place, 'must contain at most ' + schema.maxItems + ' items');
    default:
      return;
  }
}

// Paths and reports allow a fixed string or an array. Resource variants use a fixed provider.
// Only describe a branch when the others failed on their fixed values.
function choiceIssue({
  alternatives = [],
  path,
  value,
}: NonNullable<SchemaTrace['failure']>): ConfigIssue | undefined {
  const failures = alternatives.flatMap((branch) => branch.failure ?? []);
  if (!failures.length || failures.length !== alternatives.length) return;
  const others = failures.filter((child) => child.keyword !== 'const');
  const first = failures[0]!;
  if (!others.length && failures.every((child) => location(child.path) === location(first.path)))
    return allowedIssue(
      location([...path, ...first.path]),
      failures.map((child) => String(child.schema.const)),
      first.value,
    );
  if (others.length === 1) {
    const child = others[0]!;
    if (
      child.path.length === 0 &&
      child.keyword === 'type' &&
      child.schema.type === 'array' &&
      first.keyword === 'const'
    )
      return issue(
        location(path),
        'must be ' + first.schema.const + ' or an array (got ' + describeJsonValue(value) + ')',
      );
    return schemaIssue({ failure: { ...child, path: [...path, ...child.path] } });
  }
  if (
    failures.every(
      (child) =>
        child.keyword === first.keyword &&
        child.key === first.key &&
        location(child.path) === location(first.path),
    )
  )
    return schemaIssue({ failure: { ...first, path: [...path, ...first.path] } });
  return;
}

function jsonIssue(text: string, problem: JsonProblem): ConfigIssue | undefined {
  if ('duplicate' in problem) return issue(location(problem.duplicate), 'is a duplicate key');
  if ('syntax' in problem) {
    const offset = syntaxOffset(text, problem.syntax);
    if (offset === undefined) return;
    const lines = text.slice(0, offset).split(/\r\n?|\n/u);
    const place = 'line ' + lines.length + ', column ' + (lines.at(-1)!.length + 1);
    return { place, message: 'Invalid JSON at ' + place + '.' };
  }
  const { field, expected, value } = problem;
  if (expected === 'required' && isRecord(value)) return missing([], field, value, [field]);
  return issue(
    expected === 'object' ? 'temrax.config.json' : field,
    'must be ' +
      (expected === 'object' ? 'an object' : 'a positive integer') +
      ' (got ' +
      describeJsonValue(value) +
      ')',
  );
}

function listIssue(place: string, values?: readonly string[]): ConfigIssue {
  if (!values) return issue(place, 'must have no repeats');
  // Positions (one based) are safe even when path names contain private text.
  const first = new Map<string, number>();
  for (const [i, value] of values.entries()) if (!first.has(value)) first.set(value, i + 1);
  const order =
    values.length <= 12
      ? ' (put the items in the order ' +
        [...first.keys()]
          .sort()
          .map((value) => first.get(value))
          .join(', ') +
        ')'
      : '';
  return issue(place, 'must be sorted and without repeats' + order);
}
