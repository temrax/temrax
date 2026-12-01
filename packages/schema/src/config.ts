import schema from '../config-v1.schema.json' with { type: 'json' };
import { JsonDecimal, preserveDecimal } from './decimal.ts';
import { compileResultSchema, isRecord } from './schema.ts';
import { ConfigRefusal, type ConfigLayer } from './config-types.ts';
import {
  checkSecretStrings,
  compileSecretPatterns,
  checkConfiguredSecrets,
} from './config-secrets.ts';

export * from './config-types.ts';
export {
  checkConfiguredSecrets,
  compileSecretPatterns,
  fixedSecretPatterns,
} from './config-secrets.ts';

const matchesConfigSchema = compileResultSchema(schema);
const maximumConfigLength = 1024 * 1024;

function checkKeysAndSecrets(text: string): void {
  // Syntax has already been checked by JSON.parse. Tokens retain all occurrences, including
  // values that JSON.parse would otherwise discard after a duplicate key.
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/gu) ?? [];
  const scopes: (Set<string> | null)[] = [];
  const strings: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"')) {
      const decoded: string = JSON.parse(token);
      strings.push(decoded);
      if (tokens[index + 1] !== ':') continue;
      const keys = scopes.at(-1);
      if (!keys || keys.has(decoded) || ['__proto__', 'constructor', 'prototype'].includes(decoded))
        throw new ConfigRefusal('invalid_document');
      keys.add(decoded);
    }
  }
  checkSecretStrings(strings);
}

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
    const timestamp = Date.parse(record.date);
    if (
      !Number.isFinite(timestamp) ||
      new Date(timestamp).toISOString().slice(0, 10) !== record.date
    )
      throw new ConfigRefusal('invalid_document');
  }
  checkConfiguredSecrets(layer, compileSecretPatterns(layer.security?.secretPatterns ?? []));
}

export function parseConfig(text: string): ConfigLayer {
  if (typeof text !== 'string') throw new ConfigRefusal('invalid_json');
  if (text.length > maximumConfigLength) throw new ConfigRefusal('invalid_document');
  let document: unknown;
  try {
    document = JSON.parse(text, preserveDecimal);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConfigRefusal('invalid_json');
    if (error instanceof RangeError) throw new ConfigRefusal('invalid_document');
    throw error;
  }
  checkKeysAndSecrets(text);
  if (!isRecord(document) || !Object.hasOwn(document, 'schemaVersion'))
    throw new ConfigRefusal('invalid_document');
  const version = document.schemaVersion;
  if (!(version instanceof JsonDecimal) || !version.isInteger() || version.compareTo(1) < 0)
    throw new ConfigRefusal('invalid_document');
  if (version.compareTo(1) !== 0) throw new ConfigRefusal('unsupported_version');
  if (!matchesConfigSchema(document)) throw new ConfigRefusal('invalid_document');
  const layer: ConfigLayer = JSON.parse(text);
  checkSectionSemantics(layer);
  return layer;
}
