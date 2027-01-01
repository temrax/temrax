import document from '../result-v1.schema.json' with { type: 'json' };
import google from '../result-v3.schema.json' with { type: 'json' };
import { JsonDecimal } from './decimal.ts';

// A caller can ask which assertion failed. Only the boolean result decides acceptance.
export interface SchemaTrace {
  failure?: {
    readonly schema: Exclude<Schema, boolean>;
    readonly keyword: string;
    readonly key?: string;
    readonly alternatives?: readonly SchemaTrace[];
    readonly value: unknown;
    readonly path: (string | number)[];
  };
}
type Check = (value: unknown, trace?: SchemaTrace) => boolean;
type Schema =
  | boolean
  | {
      readonly $schema?: string;
      readonly title?: string;
      readonly $defs?: Readonly<Record<string, Schema>>;
      readonly $ref?: string;
      readonly type?: string;
      readonly const?: string | number | boolean;
      readonly enum?: readonly string[];
      readonly minimum?: number;
      readonly maximum?: number;
      readonly pattern?: string;
      readonly properties?: Readonly<Partial<Record<string, Schema>>>;
      readonly required?: readonly string[];
      readonly additionalProperties?: boolean;
      readonly items?: Schema;
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly oneOf?: readonly Schema[];
      readonly anyOf?: readonly Schema[];
    };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof JsonDecimal)
  );
}

const typeChecks = new Map<string, Check>([
  ['object', isRecord],
  ['array', Array.isArray],
  ['integer', (value) => value instanceof JsonDecimal && value.isInteger()],
  ['number', (value) => value instanceof JsonDecimal],
  ['boolean', (value) => typeof value === 'boolean'],
  ['string', (value) => typeof value === 'string'],
  ['null', (value) => value === null],
]);

function numericCheck(
  limit: number,
  accepts: (order: number) => boolean,
  otherTypesMatch: boolean,
): Check {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Unsupported schema bound');
  return (value) =>
    value instanceof JsonDecimal ? accepts(value.compareTo(limit)) : otherTypesMatch;
}

// Only the trusted, packaged schema is compiled. References never leave this document.
export function compileResultSchema(root: Exclude<Schema, boolean>): Check {
  if (root.$schema !== 'https://json-schema.org/draft/2020-12/schema')
    throw new Error('Unsupported result schema dialect');
  const definitions = new Map(Object.entries(root.$defs ?? {}));
  const compiled = new Map<Schema, Check>();

  function compile(schema: Schema): Check {
    if (typeof schema === 'boolean') return () => schema;
    const previous = compiled.get(schema);
    if (previous) return previous;
    const checks = Object.keys(schema).map((keyword) => ({
      keyword,
      check: assertion(schema, keyword),
    }));
    const matches: Check = (value, trace) => {
      for (const { keyword, check } of checks) {
        if (check(value, trace)) continue;
        if (trace) trace.failure ??= { schema, keyword, value, path: [] };
        return false;
      }
      return true;
    };
    compiled.set(schema, matches);
    return matches;
  }

  function assertion(schema: Exclude<Schema, boolean>, keyword: string): Check {
    switch (keyword) {
      case '$schema':
      case '$defs':
        if (schema !== root) throw new Error('Nested schema resources are unsupported');
        return () => true;
      case 'title':
        return () => true;
      case '$ref': {
        const name = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(schema.$ref!)?.[1];
        const target = name === undefined ? undefined : definitions.get(name);
        if (target === undefined) throw new Error('Unresolved result schema reference');
        return compile(target);
      }
      case 'type': {
        const check = typeChecks.get(schema.type!);
        if (!check) throw new Error('Unsupported result schema type');
        return check;
      }
      case 'const':
        if (typeof schema.const === 'number')
          return numericCheck(schema.const, (order) => order === 0, false);
        return (value) => value === schema.const;
      case 'enum':
        return (value) => typeof value === 'string' && schema.enum!.includes(value);
      case 'pattern': {
        const pattern = new RegExp(schema.pattern!, 'u');
        return (value) => typeof value !== 'string' || pattern.test(value);
      }
      case 'minimum':
        return numericCheck(schema.minimum!, (order) => order >= 0, true);
      case 'maximum':
        return numericCheck(schema.maximum!, (order) => order <= 0, true);
      case 'required':
        return (value, trace) =>
          !isRecord(value) ||
          schema.required!.every((key) => {
            if (Object.hasOwn(value, key)) return true;
            if (trace) trace.failure = { schema, keyword, key, value, path: [] };
            return false;
          });
      case 'properties': {
        const fields = Object.entries(schema.properties!).map(
          ([key, child]) => [key, compile(child!)] as const,
        );
        return (value, trace) =>
          !isRecord(value) ||
          fields.every(([key, check]) => {
            if (!Object.hasOwn(value, key) || check(value[key], trace)) return true;
            trace?.failure?.path.unshift(key);
            return false;
          });
      }
      case 'additionalProperties': {
        if (schema.additionalProperties !== false) throw new Error('Unsupported object policy');
        const keys = new Set(Object.keys(schema.properties ?? {}));
        return (value, trace) =>
          !isRecord(value) ||
          Object.keys(value).every((key) => {
            if (keys.has(key)) return true;
            if (trace) trace.failure = { schema, keyword, key, value, path: [] };
            return false;
          });
      }
      case 'items': {
        const item = compile(schema.items!);
        return (value, trace) =>
          !Array.isArray(value) ||
          value.every((entry, index) => {
            if (item(entry, trace)) return true;
            trace?.failure?.path.unshift(index);
            return false;
          });
      }
      case 'minItems':
        return (value) => !Array.isArray(value) || value.length >= schema.minItems!;
      case 'maxItems':
        return (value) => !Array.isArray(value) || value.length <= schema.maxItems!;
      case 'oneOf':
      case 'anyOf': {
        const options = schema[keyword]!.map(compile);
        return (value, trace) => {
          // A failed alternative must never explain a later, unrelated failure.
          const alternatives = trace ? options.map((): SchemaTrace => ({})) : undefined;
          const matches = (check: Check, index: number) => check(value, alternatives?.[index]);
          const ok =
            keyword === 'oneOf' ? options.filter(matches).length === 1 : options.some(matches);
          if (!ok && trace) trace.failure = { schema, keyword, value, path: [], alternatives };
          return ok;
        };
      }
      default:
        throw new Error('Unsupported result schema keyword: ' + keyword);
    }
  }

  for (const definition of definitions.values()) compile(definition);
  return compile(root);
}

export const matchesResultSchema = compileResultSchema(document);
export const matchesGoogleResultSchema = compileResultSchema(google);
