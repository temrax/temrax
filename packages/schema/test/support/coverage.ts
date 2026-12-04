// Shared claim 8 coverage helpers: structural mutations of every node of an example, the bounds a
// published schema declares, and the isolation of a bound's refused twin from its permitted twin.
import assert from 'node:assert/strict';

export type Json = any;
type Path = (string | number)[];

function* nodes(value: Json, path: Path = []): Generator<[Path, Json]> {
  yield [path, value];
  if (Array.isArray(value))
    for (const [index, item] of value.entries()) yield* nodes(item, [...path, index]);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) yield* nodes(child, [...path, key]);
}

export interface Mutation {
  readonly label: string;
  readonly path: Path;
  readonly change: (parent: Json, key: string | number) => void;
}

/**
 * Every structural mutation of `example`: each object loses each key and gains one; each value
 * takes a wrong JSON type, and strings an empty and a control-character form, numbers a negative
 * and a fractional one. `fixed` paths (version and kind) keep their value; `listTwin` names
 * scalar values for which a list is a permitted form.
 */
export function* structuralMutations(
  example: Json,
  fixed: (path: Path) => boolean,
  listTwin: (value: Json) => boolean = () => false,
): Generator<Mutation> {
  for (const [path, value] of nodes(example)) {
    const label = path.join('.');
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value))
        yield {
          label: `${label} without ${key}`,
          path: [...path, key],
          change: (parent, at) => delete parent[at],
        };
      yield {
        label: `${label} extra key`,
        path: [...path, 'extra'],
        change: (parent) => (parent.extra = null),
      };
    }
    if (path.length === 0 || fixed(path)) continue;
    const replace = (replacement: Json, what: string): Mutation => ({
      label: `${label}: ${what}`,
      path,
      change: (parent, at) => (parent[at] = replacement),
    });
    if (Array.isArray(value)) {
      yield replace({}, 'object for list');
      yield replace('list', 'string for list');
      yield replace([...value, {}], 'object item');
    } else if (value !== null && typeof value === 'object') {
      yield replace([], 'list for object');
      yield replace('object', 'string for object');
    } else {
      yield replace({}, 'object for value');
      if (!listTwin(value)) yield replace([], 'list for value');
      if (typeof value === 'string') {
        yield replace('', 'empty string');
        yield replace('toy\u0001', 'control character');
        yield replace(7, 'number for string');
      } else if (typeof value === 'number') {
        yield replace(-1, 'negative');
        yield replace(0.5, 'fraction');
        yield replace(String(value), 'string for number');
      } else if (typeof value === 'boolean') {
        yield replace(String(value), 'string for boolean');
        yield replace(value ? 1 : 0, 'number for boolean');
      } else {
        yield replace(false, 'boolean for null');
        yield replace(0, 'number for null');
      }
    }
  }
}

/** A copy of `example` with `mutation` applied. */
export function applyMutation(example: Json, mutation: Mutation): Json {
  const copy = structuredClone(example);
  const parent = mutation.path.slice(0, -1).reduce((node, key) => node[key], copy);
  mutation.change(parent, mutation.path.at(-1)!);
  return copy;
}

/** Every array and integer bound a schema declares below `root`, by the path of its field. */
export function declaredBounds(
  schema: Json,
  root: Json = schema,
  skip: readonly string[] = ['schemaVersion', 'version'],
): Map<string, [number, number, 'array' | 'integer']> {
  const found = new Map<string, [number, number, 'array' | 'integer']>();
  function walk(node: Json, path: string, seen: Set<string>): void {
    if (node.$ref) {
      const name = node.$ref.replace('#/$defs/', '');
      if (seen.has(name)) return;
      return walk(schema.$defs[name], path, new Set([...seen, name]));
    }
    for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) walk(branch, path, seen);
    if (node.type === 'array') {
      found.set(path, [node.minItems, node.maxItems, 'array']);
      walk(node.items, path + '[]', seen);
    }
    if (node.type === 'integer' && !skip.includes(path))
      found.set(path, [node.minimum, node.maximum, 'integer']);
    for (const [key, child] of Object.entries(node.properties ?? {}))
      walk(child, path === '' ? key : path + '.' + key, seen);
  }
  walk(root, '', new Set());
  return found;
}

/** The paths at which two documents differ; array items share the path `name[]`. */
export function differences(left: Json, right: Json, path = ''): string[] {
  const at = (key: string) => (path === '' ? key : path + '.' + key);
  const isObject = (value: Json) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (Array.isArray(left) && Array.isArray(right)) {
    const found = left.length === right.length ? [] : [path];
    for (let index = 0; index < Math.min(left.length, right.length); index++)
      found.push(...differences(left[index], right[index], path + '[]'));
    return found;
  }
  if (isObject(left) && isObject(right)) {
    const found: string[] = [];
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) found.push(at(key));
      else found.push(...differences(left[key], right[key], at(key)));
    return found;
  }
  return Object.is(left, right) ? [] : [path];
}

export interface Bound<K extends string> {
  readonly kind: K;
  readonly path: string;
  readonly min: number;
  readonly max: number;
  /** The example of `kind` with the bounded collection or integer at size or value `n`. */
  readonly at: (n: number) => Json;
  /** Other fields a stated rule makes change together with the bounded one (a sum's partner). */
  readonly partners?: readonly string[];
  /** The rule that refuses every value above `max` too, so no twin isolates this bound. */
  readonly impliedAbove?: string;
  /** The rule that refuses every value below `min` too, so no twin isolates this bound. */
  readonly impliedBelow?: string;
}

/**
 * Checks each bound: the limits are accepted, one past each limit is refused, and the refused twin
 * differs from the permitted twin only in the bounded field, in `consequences` (fields a stated
 * rule derives from it, such as an identity) and in its named partners, so the bound itself, not
 * another rule, refuses it; a side another stated rule also refuses names that rule instead.
 * Returns the number of isolated twins.
 */
export function checkBounds<K extends string>(
  bounds: readonly Bound<K>[],
  types: ReadonlyMap<string, 'array' | 'integer'>,
  outcome: (document: Json, kind: K) => string,
  consequences: (kind: K) => readonly string[] = () => [],
  view: (document: Json, kind: K) => Json = (document) => document,
): number {
  const within = (path: string, root: string) =>
    path === root || path.startsWith(root + '.') || path.startsWith(root + '[]');
  const isolated = (row: Bound<K>, permitted: Json, refused: Json) => {
    for (const path of differences(view(permitted, row.kind), view(refused, row.kind)))
      assert.ok(
        within(path, row.path) ||
          consequences(row.kind).includes(path) ||
          (row.partners ?? []).some((partner) => within(path, partner)),
        `${row.kind} ${row.path}: the twin also changes ${path}`,
      );
  };
  let count = 0;
  for (const row of bounds) {
    const label = `${row.kind} ${row.path}`;
    const atMin = row.at(row.min);
    const atMax = row.at(row.max);
    assert.equal(outcome(atMin, row.kind), 'accept', `${label} at ${row.min}`);
    assert.equal(outcome(atMax, row.kind), 'accept', `${label} at ${row.max}`);
    // A list cannot be shorter than empty; every other lower bound has a refused twin below it.
    if (row.min > 0 || types.get(label) === 'integer') {
      const below = row.at(row.min - 1);
      assert.equal(outcome(below, row.kind), 'invalid_document', `${label} below`);
      if (row.impliedBelow === undefined) {
        isolated(row, atMin, below);
        count++;
      }
    }
    const above = row.at(row.max + 1);
    assert.equal(outcome(above, row.kind), 'invalid_document', `${label} above`);
    if (row.impliedAbove === undefined) {
      isolated(row, atMax, above);
      count++;
    }
  }
  return count;
}

/** The table names exactly the bounds the schema declares, with the same limits. */
export function assertBoundsComplete<K extends string>(
  bounds: readonly Bound<K>[],
  kind: K,
  declared: ReadonlyMap<string, readonly [number, number, string]>,
): void {
  const tabled = new Map(
    bounds.filter((row) => row.kind === kind).map((row) => [row.path, [row.min, row.max]] as const),
  );
  const expected = new Map([...declared].map(([path, [min, max]]) => [path, [min, max]] as const));
  assert.deepEqual(new Map([...tabled].sort()), new Map([...expected].sort()), kind);
}
