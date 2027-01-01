import type { ConfigIssue } from './config-types.ts';
import { JsonDecimal } from './decimal.ts';
import { hasFixedSecret, type JsonProblem } from './json-text.ts';
import { isRecord, type SchemaTrace } from './schema.ts';

function issue(place: string, rule: string): ConfigIssue {
  return { place, message: place + ' ' + rule + '.' };
}

function describe(value: unknown): string {
  if (typeof value === 'string') return 'string of length ' + value.length;
  if (Array.isArray(value)) return 'array of length ' + value.length;
  if (value === null) return 'null';
  if (value instanceof JsonDecimal) return 'number';
  return typeof value;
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

export function allowedIssue(
  place: string,
  allowed: readonly string[],
  value: unknown,
): ConfigIssue {
  return issue(place, 'must be one of ' + allowed.join(', ') + ' (got ' + describe(value) + ')');
}

/** Describe only the failed assertion of the selected schema. Never quote an input value. */
export function schemaIssue({ failure }: SchemaTrace): ConfigIssue | undefined {
  if (!failure) return;
  const { schema, keyword, value, path } = failure;
  const place = location(path);
  const actual = ' (got ' + describe(value) + ')';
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
        'must be ' + first.schema.const + ' or an array (got ' + describe(value) + ')',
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

// V8 gives an offset for most syntax errors, but sometimes only quotes the unexpected token.
// Skip complete tokens to locate that token without copying the parser's excerpt into a refusal.
function syntaxOffset(text: string, error: SyntaxError): number | undefined {
  const offset = / at position (\d+)(?: \(line \d+ column \d+\))?$/u.exec(error.message);
  if (offset) return Number(offset[1]);
  if (error.message === 'Unexpected end of JSON input') return text.length;
  let previous = '';
  for (const { 0: token, index } of text.matchAll(
    /"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[^ \t\r\n]/gu,
  )) {
    if (token.length === 1 && !/[\d{}\[\],:]/u.test(token)) {
      for (const literal of ['true', 'false', 'null']) {
        if (!literal.startsWith(token)) continue;
        let n = 1;
        while (n < literal.length && text[index + n] === literal[n]) n++;
        return index + n;
      }
      return index;
    }
    if ((previous === ':' || previous === ',') && [':', ',', ']', '}'].includes(token))
      return index;
    if (previous === '[' && [':', ',', '}'].includes(token)) return index;
    if (!previous && [',', ':', ']', '}'].includes(token)) return index;
    previous = token;
  }
  return;
}

export function jsonIssue(text: string, problem: JsonProblem): ConfigIssue | undefined {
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
      describe(value) +
      ')',
  );
}

export function listIssue(place: string, values?: readonly string[]): ConfigIssue {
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
