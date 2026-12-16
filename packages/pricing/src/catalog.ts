export type Provider = 'openai' | 'anthropic' | 'google';

export interface LongContextRates {
  readonly thresholdInputTokens: number;
  readonly inputPerMillion: number;
  readonly cachedInputPerMillion: number;
  readonly cacheWrite30mPerMillion: number;
  readonly cacheWrite12hPerMillion: number;
  readonly outputPerMillion: number;
}

export interface PromptThreshold {
  readonly inputTokens: number;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

interface EntryBase {
  readonly model: string;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly reasoningPerMillion: number;
  readonly cachedInputPerMillion?: number;
  readonly promptThreshold?: PromptThreshold;
  readonly source: string;
  readonly retrievedAt: string;
  readonly notes?: string;
}

export interface OpenAiEntry extends EntryBase {
  readonly provider: 'openai';
  readonly containerSmallPerSession: number;
  readonly cacheWrite30mPerMillion?: number;
  readonly cacheWrite12hPerMillion?: number;
  readonly longContext?: LongContextRates;
}

export interface AnthropicEntry extends EntryBase {
  readonly provider: 'anthropic';
  readonly cacheWrite5mPerMillion?: number;
  readonly cacheWrite1hPerMillion?: number;
}

export interface GoogleEntry extends EntryBase {
  readonly provider: 'google';
  readonly cachedInputPerMillion: number;
  readonly cacheWritePerMillion: number;
  readonly priorityMultiplier: number;
  readonly flexMultiplier: number;
  readonly thinkingLevels: readonly string[];
  readonly modelVersions: readonly string[];
  readonly maxOutputTokens: number;
  readonly promptThreshold?: never;
}

export type PriceEntry = OpenAiEntry | AnthropicEntry | GoogleEntry;

export interface PriceCatalog {
  readonly schemaVersion: 1 | 2;
  readonly models: Readonly<Record<string, PriceEntry>>;
}

export type CatalogRefusalCode = 'invalid_json' | 'invalid_document' | 'unsupported_version';

export class CatalogRefusal extends Error {
  declare readonly code: CatalogRefusalCode;
  constructor(code: CatalogRefusalCode, detail?: string) {
    super(detail === undefined ? `Price catalog refused: ${code}` : `${code}: ${detail}`);
    this.name = 'CatalogRefusal';
    Object.defineProperty(this, 'code', { value: code, enumerable: true });
  }
}

// Field lists of version 2. The JSON Schema file of the package states the same lists; a test
// compares them.
export const RATE_FIELDS = ['inputPerMillion', 'outputPerMillion', 'reasoningPerMillion'] as const;
export const OPENAI_CACHE_FIELDS = [
  'cachedInputPerMillion',
  'cacheWrite30mPerMillion',
  'cacheWrite12hPerMillion',
  'longContext',
] as const;
export const ANTHROPIC_CACHE_FIELDS = [
  'cachedInputPerMillion',
  'cacheWrite5mPerMillion',
  'cacheWrite1hPerMillion',
] as const;
export const LONG_CONTEXT_FIELDS = [
  'thresholdInputTokens',
  'inputPerMillion',
  'cachedInputPerMillion',
  'cacheWrite30mPerMillion',
  'cacheWrite12hPerMillion',
  'outputPerMillion',
] as const;
export const PROMPT_THRESHOLD_FIELDS = [
  'inputTokens',
  'inputPerMillion',
  'outputPerMillion',
] as const;
const COMMON_FIELDS = [
  'provider',
  ...RATE_FIELDS,
  'promptThreshold',
  'source',
  'retrievedAt',
  'notes',
] as const;
export const ENTRY_FIELDS: Readonly<Record<Provider, readonly string[]>> = {
  openai: [...COMMON_FIELDS, 'containerSmallPerSession', ...OPENAI_CACHE_FIELDS],
  anthropic: [...COMMON_FIELDS, ...ANTHROPIC_CACHE_FIELDS],
  google: [
    ...COMMON_FIELDS.filter((name) => name !== 'promptThreshold'),
    'cachedInputPerMillion',
    'cacheWritePerMillion',
    'priorityMultiplier',
    'flexMultiplier',
    'thinkingLevels',
    'modelVersions',
    'maxOutputTokens',
  ],
};
export const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const maximumCatalogLength = 1024 * 1024;
const maximumNotesLength = 1024;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isTokenCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

function refuse(detail: string): never {
  throw new CatalogRefusal('invalid_document', detail);
}

function checkKeys(value: Fields, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) refuse(`${where} has the unknown field ${JSON.stringify(key)}`);
}

function checkRates(value: Fields, names: readonly string[], where: string): void {
  for (const name of names)
    if (!isRate(value[name])) refuse(`${where}.${name} must be a finite number of at least 0`);
}

// A group of fields is optional, but all or nothing.
function checkGroup(value: Fields, names: readonly string[], where: string): boolean {
  const present = names.filter((name) => value[name] !== undefined);
  if (present.length === 0) return false;
  if (present.length !== names.length) refuse(`${where} needs all of ${names.join(', ')} or none`);
  return true;
}

function isCalendarDate(text: unknown): boolean {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text;
}

function isHttpsUrl(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function uniqueNames(value: unknown, accepts: (name: string) => boolean): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    new Set(value).size === value.length &&
    Array.from(value).every((name) => typeof name === 'string' && accepts(name))
  );
}

function checkGoogleEntry(value: Fields, where: string): void {
  checkRates(value, ['cachedInputPerMillion', 'cacheWritePerMillion'], where);
  for (const name of ['priorityMultiplier', 'flexMultiplier']) {
    const factor = value[name];
    if (!isRate(factor) || factor === 0) refuse(`${where}.${name} must be positive`);
  }
  if (!isTokenCount(value.maxOutputTokens) || value.maxOutputTokens > 32768)
    refuse(`${where}.maxOutputTokens must be between 1 and 32768`);
  if (
    !uniqueNames(value.thinkingLevels, (name) => ['low', 'medium', 'high', 'xhigh'].includes(name))
  )
    refuse(`${where}.thinkingLevels must list distinct supported levels`);
  if (!uniqueNames(value.modelVersions, (name) => MODEL_ID.test(name)))
    refuse(`${where}.modelVersions must list distinct exact identifiers`);
}

function checkEntry(model: string, value: unknown, version: 1 | 2): PriceEntry {
  const where = `models.${model}`;
  if (!isObject(value)) refuse(`${where} must be an object`);
  const provider = value.provider;
  if (
    provider !== 'openai' &&
    provider !== 'anthropic' &&
    !(version === 2 && provider === 'google')
  )
    refuse(`${where}.provider is unknown for this version`);
  checkKeys(value, ENTRY_FIELDS[provider], where);
  checkRates(value, RATE_FIELDS, where);
  if (!isHttpsUrl(value.source)) refuse(`${where}.source must be an https URL`);
  if (!isCalendarDate(value.retrievedAt)) refuse(`${where}.retrievedAt must be a date YYYY-MM-DD`);
  if (
    value.notes !== undefined &&
    (typeof value.notes !== 'string' || value.notes.length > maximumNotesLength)
  )
    refuse(`${where}.notes must be a text of at most ${maximumNotesLength} characters`);
  // An optional per-request prompt threshold with its higher rates.
  const threshold = value.promptThreshold;
  if (threshold !== undefined) {
    if (!isObject(threshold)) refuse(`${where}.promptThreshold must be an object`);
    checkKeys(threshold, PROMPT_THRESHOLD_FIELDS, `${where}.promptThreshold`);
    if (!isTokenCount(threshold.inputTokens))
      refuse(`${where}.promptThreshold.inputTokens must be a positive integer`);
    checkRates(threshold, ['inputPerMillion', 'outputPerMillion'], `${where}.promptThreshold`);
  }
  if (provider === 'google') {
    checkGoogleEntry(value, where);
  } else if (provider === 'anthropic') {
    if (checkGroup(value, ANTHROPIC_CACHE_FIELDS, where))
      checkRates(value, ANTHROPIC_CACHE_FIELDS, where);
  } else {
    // Only OpenAI sessions open a container.
    checkRates(value, ['containerSmallPerSession'], where);
    if (checkGroup(value, OPENAI_CACHE_FIELDS, where)) {
      checkRates(value, OPENAI_CACHE_FIELDS.slice(0, 3), where);
      const long = value.longContext;
      if (!isObject(long)) refuse(`${where}.longContext must be an object`);
      checkKeys(long, LONG_CONTEXT_FIELDS, `${where}.longContext`);
      if (!isTokenCount(long.thresholdInputTokens))
        refuse(`${where}.longContext.thresholdInputTokens must be a positive integer`);
      checkRates(long, LONG_CONTEXT_FIELDS.slice(1), `${where}.longContext`);
    }
  }
  const entry: Fields = { ...value, model };
  for (const name of ['thinkingLevels', 'modelVersions'])
    if (Array.isArray(entry[name])) entry[name] = Object.freeze([...entry[name]]);
  for (const name of ['longContext', 'promptThreshold'])
    if (isObject(entry[name])) entry[name] = Object.freeze({ ...entry[name] });
  return Object.freeze(entry) as unknown as PriceEntry;
}

// Checks a decoded catalog document. Every entry is checked, not only the one a caller needs.
export function checkCatalog(document: unknown): PriceCatalog {
  if (!isObject(document)) refuse('the catalog must be an object');
  if (!Object.hasOwn(document, 'schemaVersion')) refuse('schemaVersion is missing');
  const version = document.schemaVersion;
  if (!Number.isSafeInteger(version) || (version as number) < 1)
    refuse('schemaVersion must be a positive integer');
  if (version !== 1 && version !== 2)
    throw new CatalogRefusal('unsupported_version', `schemaVersion ${String(version)}`);
  checkKeys(document, ['schemaVersion', 'models'], 'the catalog');
  const models = document.models;
  if (!isObject(models) || Object.keys(models).length === 0)
    refuse('models must be an object with at least one entry');
  const entries: [string, PriceEntry][] = [];
  for (const [model, value] of Object.entries(models)) {
    if (!MODEL_ID.test(model)) refuse(`the model id ${JSON.stringify(model)} is not allowed`);
    entries.push([model, checkEntry(model, value, version)]);
  }
  return Object.freeze({
    schemaVersion: version,
    models: Object.freeze(Object.fromEntries(entries)),
  });
}

// Reads catalog text from a file or process boundary. The reader has no I/O.
export function parseCatalog(text: string): PriceCatalog {
  if (typeof text !== 'string') throw new CatalogRefusal('invalid_json');
  if (text.length > maximumCatalogLength) refuse('the catalog is longer than 1 MiB');
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new CatalogRefusal('invalid_json');
    throw error;
  }
  return checkCatalog(document);
}

// The entry of a model, or null: a model without an entry has no price, never a price of 0.
export function priceEntry(catalog: PriceCatalog, model: string): PriceEntry | null {
  return Object.hasOwn(catalog.models, model) ? (catalog.models[model] ?? null) : null;
}

// The provider of a model the catalog knows, or null.
export function modelProvider(catalog: PriceCatalog, model: string): Provider | null {
  return priceEntry(catalog, model)?.provider ?? null;
}
