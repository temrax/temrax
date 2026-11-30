import taskSchema from '../task-v1.schema.json' with { type: 'json' };

// The suite schema uses only these assertions. References are local to this version.
interface Schema {
  readonly $ref?: string;
  readonly const?: string | number;
  readonly enum?: readonly string[];
  readonly type?: string;
  readonly pattern?: string;
  readonly properties?: Readonly<Partial<Record<string, Schema>>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly minItems?: number;
  readonly items?: Schema;
  readonly oneOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
}

const definitions: Readonly<Record<string, Schema>> = taskSchema.$defs;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesObject(schema: Schema, value: Record<string, unknown>): boolean {
  const properties = schema.properties ?? {};
  if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
  return Object.entries(value).every(([key, field]) =>
    Object.hasOwn(properties, key)
      ? matches(properties[key]!, field)
      : schema.additionalProperties !== false,
  );
}

function matches(schema: Schema, value: unknown): boolean {
  if (schema.$ref) {
    const definition = definitions[schema.$ref.slice('#/$defs/'.length)];
    if (!definition) throw new Error('Unresolved suite schema reference');
    return matches(definition, value);
  }
  if (schema.oneOf) return schema.oneOf.filter((option) => matches(option, value)).length === 1;
  if (schema.allOf) return schema.allOf.every((part) => matches(part, value));
  if (schema.const !== undefined) return value === schema.const;
  if (schema.enum) return typeof value === 'string' && schema.enum.includes(value);
  if (schema.type === 'array') {
    return (
      Array.isArray(value) &&
      value.length >= (schema.minItems ?? 0) &&
      value.every((item: unknown) => matches(schema.items!, item))
    );
  }
  if (schema.type === 'string') {
    return (
      typeof value === 'string' && (!schema.pattern || new RegExp(schema.pattern, 'u').test(value))
    );
  }
  if (schema.type === 'object' || schema.properties)
    return isRecord(value) && matchesObject(schema, value);
  throw new Error('Unsupported suite schema assertion');
}

export function matchesTaskSchema(value: unknown): boolean {
  return matches(taskSchema, value);
}
