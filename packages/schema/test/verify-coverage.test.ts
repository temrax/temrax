// Claim 8 coverage of every field of every verify record: (1) a structural walker mutates every
// node of every example (each object loses each key and gains one, each value takes a wrong type
// and an empty or control-character form) and expects a refusal; (2) a bounds table gives each
// collection and integer bound of the schemas its refused and permitted twins, and a meta-test
// checks the table against the bounds the published schema files declare.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  parseVerifyRecord,
  stepIdentity,
  verifyRecordKinds,
  VerifyRecordRefusal,
  type VerifyRecordKind,
} from '@temrax/schema/verify';

type Json = any;
const read = (kind: VerifyRecordKind): Json =>
  JSON.parse(readFileSync(new URL(`./fixtures/verify-v1/${kind}.json`, import.meta.url), 'utf8'));
const schemaOf = (kind: VerifyRecordKind): Json =>
  JSON.parse(readFileSync(new URL(`../verify-${kind}-v1.schema.json`, import.meta.url), 'utf8'));
const json = JSON.stringify;
function outcome(text: string, kind: VerifyRecordKind): string {
  try {
    parseVerifyRecord(text, kind);
    return 'accept';
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) return error.code;
    throw error;
  }
}

/** Recomputes step identities after a change, so the changed rule alone decides. */
function reidentify(kind: VerifyRecordKind, record: Json): Json {
  const identify = (step: Json) => {
    if (step === null || typeof step !== 'object' || !step.command) return step.id;
    const { id: _id, ...draft } = step;
    try {
      step.id = stepIdentity(draft);
    } catch {}
    return step.id;
  };
  if (kind === 'step') identify(record);
  if (kind === 'base-plan' && Array.isArray(record.steps)) {
    const renamed = new Map<string, string>();
    for (const step of record.steps) {
      if (step === null || typeof step !== 'object') continue;
      const before = step.id;
      renamed.set(before, identify(step));
    }
    if (Array.isArray(record.groups))
      for (const group of record.groups)
        if (group && Array.isArray(group.steps))
          group.steps = group.steps.map((id: string) => renamed.get(id) ?? id);
  }
  return record;
}

type Path = (string | number)[];
function* nodes(value: Json, path: Path = []): Generator<[Path, Json]> {
  yield [path, value];
  if (Array.isArray(value))
    for (const [index, item] of value.entries()) yield* nodes(item, [...path, index]);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) yield* nodes(child, [...path, key]);
}
function mutate(
  kind: VerifyRecordKind,
  path: Path,
  change: (parent: Json, key: string | number) => void,
): string {
  const record = read(kind);
  const parent = path.slice(0, -1).reduce((node, key) => node[key], record);
  change(parent, path.at(-1)!);
  // A changed `id` must stay changed; every other change keeps identities consistent.
  if (path.at(-1) !== 'id') reidentify(kind, record);
  return json(record);
}

test('claim 8 structure: every node of every example refuses a missing key, an extra key and a wrong type', () => {
  let mutations = 0;
  for (const kind of verifyRecordKinds) {
    const example = read(kind);
    for (const [path, value] of nodes(example)) {
      const label = `${kind} ${path.join('.')}`;
      const expectRefused = (text: string, what: string) => {
        mutations++;
        assert.equal(outcome(text, kind), 'invalid_document', `${label}: ${what}`);
      };
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of Object.keys(value))
          expectRefused(
            mutate(kind, [...path, key], (parent, at) => delete parent[at]),
            `without ${key}`,
          );
        expectRefused(
          mutate(kind, [...path, 'extra'], (parent) => (parent.extra = null)),
          'extra key',
        );
      }
      if (path.length === 0 || path[0] === 'schemaVersion' || path[0] === 'kind') continue;
      const replace = (replacement: Json, what: string) =>
        expectRefused(
          mutate(kind, path, (parent, at) => (parent[at] = replacement)),
          what,
        );
      if (Array.isArray(value)) {
        replace({}, 'object for list');
        replace('list', 'string for list');
        if (value.length > 0) replace([...value, {}], 'object item');
        else replace([{}], 'object item');
      } else if (value !== null && typeof value === 'object') {
        replace([], 'list for object');
        replace('object', 'string for object');
      } else {
        replace({}, 'object for value');
        // `repository` stands for a list of path prefixes, so a list is its permitted twin.
        if (value !== 'repository') replace([], 'list for value');
        if (typeof value === 'string') {
          replace('', 'empty string');
          replace('toy\u0001', 'control character');
          replace(7, 'number for string');
        } else if (typeof value === 'number') {
          replace(-1, 'negative');
          replace(0.5, 'fraction');
          replace(String(value), 'string for number');
        } else if (typeof value === 'boolean') {
          replace(String(value), 'string for boolean');
          replace(value ? 1 : 0, 'number for boolean');
        } else {
          replace(false, 'boolean for null');
          replace(0, 'number for null');
        }
      }
    }
  }
  assert.ok(mutations > 1000, String(mutations));
});

// Distinct, sorted values of each form.
const pad = (index: number) => String(index).padStart(6, '0');
const paths = (count: number) => Array.from({ length: count }, (_, i) => `f/${pad(i)}.ts`);
const prefixes = (count: number) => Array.from({ length: count }, (_, i) => `f${pad(i)}/`);
const identifiers = (count: number) => Array.from({ length: count }, (_, i) => `x${pad(i)}`);
const digests = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, i) => (i + offset).toString(16).padStart(64, '0'));
const unitBody = () => {
  const { schemaVersion: _version, kind: _kind, ...body } = read('step');
  return body;
};
function testSteps(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...unitBody(),
    members: [`t/${pad(i)}.test.ts`],
  }));
}
/** A base plan whose steps and groups were replaced; identities and references are recomputed. */
function plan(steps: Json[], groups: (ids: string[]) => Json[]) {
  const record = read('base-plan');
  record.steps = steps;
  reidentify('base-plan', record);
  record.groups = groups(record.steps.map((step: Json) => step.id));
  return record;
}

interface Bound {
  readonly kind: VerifyRecordKind;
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
const B = 2 ** 53 - 1;
const I32 = 2147483647;
const U32 = 4294967295;
function edit(kind: VerifyRecordKind, change: (record: Json, n: number) => void) {
  return (n: number) => {
    const record = read(kind);
    change(record, n);
    return reidentify(kind, record);
  };
}
/** Bounds of a step body, in the step record and in a base plan's steps. */
function stepBounds(): Bound[] {
  const rows: [string, number, number, (step: Json, n: number) => void][] = [
    [
      'members',
      0,
      4096,
      (step, n) => {
        if (n === 0) Object.assign(step, { class: 'build', testKind: null, runner: null });
        step.members = paths(n);
        step.command.args = [];
      },
    ],
    [
      'command.args',
      0,
      1024,
      (step, n) => (step.command.args = Array.from({ length: n }, (_, i) => `--a${i}`)),
    ],
    ['inputs', 0, 1024, (step, n) => (step.inputs = prefixes(n))],
    ['outputs', 0, 1024, (step, n) => (step.outputs = prefixes(n))],
    ['resources', 0, 256, (step, n) => (step.resources = identifiers(n))],
    ['risks', 0, 256, (step, n) => (step.risks = identifiers(n))],
    ['criteria', 0, 256, (step, n) => (step.criteria = identifiers(n))],
  ];
  return rows.flatMap(([path, min, max, change]): Bound[] => [
    { kind: 'step', path, min, max, at: edit('step', (step, n) => change(step, n)) },
    {
      kind: 'base-plan',
      path: 'steps[].' + path,
      min,
      max,
      at: (n) => {
        const step = unitBody();
        change(step, n);
        return plan([step], (ids) => [{ group: 'toy', steps: ids, fixed: false }]);
      },
    },
  ]);
}
const exactlyOnce = 'the inventory names each scaffold group exactly once';
const bounds: Bound[] = [
  ...stepBounds(),
  {
    kind: 'contract-head',
    path: 'scope',
    min: 1,
    max: 1024,
    at: edit('contract-head', (r, n) => (r.scope = prefixes(n))),
  },
  {
    kind: 'contract-head',
    path: 'risks',
    min: 0,
    max: 256,
    at: edit('contract-head', (r, n) => (r.risks = identifiers(n))),
  },
  {
    kind: 'contract-head',
    path: 'criteria',
    min: 0,
    max: 256,
    at: edit(
      'contract-head',
      (r, n) => (r.criteria = identifiers(n).map((id) => ({ id, tests: ['a.ts'] }))),
    ),
  },
  {
    kind: 'contract-head',
    path: 'criteria[].tests',
    min: 1,
    max: 1024,
    at: edit('contract-head', (r, n) => (r.criteria[0].tests = paths(n))),
  },
  {
    kind: 'base-plan',
    path: 'adapter.version',
    min: 1,
    max: I32,
    at: edit('base-plan', (r, n) => (r.adapter.version = n)),
  },
  {
    kind: 'base-plan',
    path: 'changed',
    min: 0,
    max: 32768,
    at: edit('base-plan', (r, n) =>
      Object.assign(r, { changed: paths(n), unknown: [], selection: 'complete' }),
    ),
  },
  {
    kind: 'base-plan',
    path: 'unknown',
    min: 0,
    max: 32768,
    at: edit('base-plan', (r, n) => Object.assign(r, { changed: paths(32768), unknown: paths(n) })),
    impliedAbove: '`unknown` lies within `changed`, which holds at most 32768 paths',
  },
  {
    kind: 'base-plan',
    path: 'groups',
    min: 0,
    max: 1024,
    at: (n) =>
      plan(n === 0 ? [] : testSteps(1), (ids) =>
        identifiers(n).map((group) => ({ group, steps: ids, fixed: false })),
      ),
  },
  {
    kind: 'base-plan',
    path: 'groups[].steps',
    min: 1,
    max: 4096,
    // The first group holds n steps; a second group keeps the first step in a group at n = 0.
    at: (n) =>
      plan(testSteps(Math.max(n, 1)), (ids) => [
        { group: 'toy', steps: ids.slice(0, n), fixed: false },
        { group: 'zz-keep', steps: ids.slice(0, 1), fixed: false },
      ]),
    impliedAbove:
      "a group's steps are unique and name steps of the plan, which holds at most 4096 steps",
  },
  {
    kind: 'base-plan',
    path: 'steps',
    min: 0,
    max: 4096,
    // Two groups of at most 4096 steps each, so only the plan's own list passes its bound.
    at: (n) =>
      plan(testSteps(n), (ids) =>
        n === 0
          ? []
          : [
              { group: 'toy', steps: ids.slice(0, 4096), fixed: false },
              { group: 'zz-last', steps: ids.slice(-1), fixed: false },
            ],
      ),
  },
  {
    kind: 'plan-scaffold',
    path: 'groups',
    min: 1,
    max: 1024,
    at: edit('plan-scaffold', (r, n) => {
      r.groups = identifiers(n).map((group) => ({
        group,
        members: [],
        fixed: false,
        steps: digests(1),
      }));
      r.inventory.groups = identifiers(n).map((group) => ({ group, cases: 0 }));
    }),
    impliedAbove: exactlyOnce + ', and it names at most 1024 groups',
    impliedBelow: exactlyOnce + ', and it names at least one group',
  },
  {
    kind: 'plan-scaffold',
    path: 'groups[].members',
    min: 0,
    max: 4096,
    at: edit('plan-scaffold', (r, n) => (r.groups[1].members = paths(n))),
  },
  {
    kind: 'plan-scaffold',
    path: 'groups[].steps',
    min: 1,
    max: 4096,
    at: edit('plan-scaffold', (r, n) => (r.groups[1].steps = digests(n))),
  },
  {
    kind: 'plan-scaffold',
    path: 'inventory.total',
    min: 0,
    max: B,
    // Above the bound, two kinds of at most the bound each add up to the total.
    at: edit('plan-scaffold', (r, n) =>
      Object.assign(r.inventory, {
        total: n,
        kinds:
          n <= B
            ? [{ testKind: 'unit', cases: n }]
            : [
                { testKind: 'unit', cases: B },
                { testKind: 'zz', cases: n - B },
              ],
      }),
    ),
    partners: ['inventory.kinds'],
    impliedBelow: 'the kinds, each a count of at least 0, add up to the total',
  },
  {
    kind: 'plan-scaffold',
    path: 'inventory.kinds',
    min: 0,
    max: 256,
    at: edit('plan-scaffold', (r, n) =>
      Object.assign(r.inventory, {
        total: 0,
        kinds: identifiers(n).map((testKind) => ({ testKind, cases: 0 })),
      }),
    ),
  },
  {
    kind: 'plan-scaffold',
    path: 'inventory.kinds[].cases',
    min: 0,
    max: B,
    // Below the bound, a second kind balances the sum, so the total stays a valid count.
    at: edit('plan-scaffold', (r, n) =>
      Object.assign(r.inventory, {
        total: Math.max(n, 0),
        kinds:
          n >= 0
            ? [{ testKind: 'unit', cases: n }]
            : [
                { testKind: 'unit', cases: n },
                { testKind: 'zz', cases: -n },
              ],
      }),
    ),
    partners: ['inventory.kinds'],
    impliedAbove: 'the kinds add up to the total, which is at most 2^53 − 1',
  },
  {
    kind: 'plan-scaffold',
    path: 'inventory.groups',
    min: 1,
    max: 1024,
    at: edit('plan-scaffold', (r, n) => {
      r.groups = identifiers(Math.max(n, 1)).map((group) => ({
        group,
        members: [],
        fixed: false,
        steps: digests(1),
      }));
      r.inventory.groups = identifiers(n).map((group) => ({ group, cases: 0 }));
    }),
    impliedAbove: exactlyOnce + ', and a scaffold has at most 1024 groups',
    impliedBelow: exactlyOnce + ', and a scaffold has at least one group',
  },
  {
    kind: 'plan-scaffold',
    path: 'inventory.groups[].cases',
    min: 0,
    max: B,
    at: edit('plan-scaffold', (r, n) => (r.inventory.groups[0].cases = n)),
  },
  {
    kind: 'plan-approval',
    path: 'decisions',
    min: 1,
    max: 1024,
    at: edit('plan-approval', (r, n) => {
      r.decisions = identifiers(n).map((group) => ({
        group,
        decision: 'run',
        reason: 'affected',
        evidence: [{ path: 'a.ts', line: 1 }],
      }));
    }),
  },
  {
    kind: 'plan-approval',
    path: 'decisions[].evidence',
    min: 1,
    max: 64,
    at: edit(
      'plan-approval',
      (r, n) => (r.decisions[0].evidence = paths(n).map((path) => ({ path, line: 1 }))),
    ),
  },
  {
    kind: 'plan-approval',
    path: 'decisions[].evidence[].line',
    min: 1,
    max: I32,
    at: edit('plan-approval', (r, n) => (r.decisions[0].evidence[0].line = n)),
  },
  {
    kind: 'dispatch',
    path: 'sequence',
    min: 0,
    max: B,
    at: edit('dispatch', (r, n) => (r.sequence = n)),
  },
  {
    kind: 'dispatch',
    path: 'attempt',
    min: 1,
    max: 2,
    at: edit('dispatch', (r, n) => (r.attempt = n)),
  },
  {
    kind: 'step-record',
    path: 'attempt',
    min: 1,
    max: 2,
    at: edit('step-record', (r, n) => (r.attempt = n)),
  },
  {
    kind: 'step-record',
    path: 'receipt.exit',
    min: 0,
    max: U32,
    // A failed record may carry any exit code, so only the code itself changes.
    at: edit('step-record', (r, n) => {
      r.outcome = 'failed';
      r.receipt.exit = n;
    }),
  },
  {
    kind: 'step-record',
    path: 'receipt.cases.total',
    min: 0,
    max: B,
    // Above the bound the skipped count stays at the bound and one failed case completes the sum.
    at: edit('step-record', (r, n) => {
      r.outcome = 'failed';
      r.receipt.exit = 1;
      r.receipt.cases =
        n <= B
          ? { total: n, passed: 0, failed: 0, skipped: n }
          : { total: n, passed: 0, failed: n - B, skipped: B };
    }),
    partners: ['receipt.cases.failed'],
    impliedBelow: 'passed, failed and skipped, each a count of at least 0, add up to the total',
  },
  ...(['passed', 'failed', 'skipped'] as const).map((field): Bound => {
    // Below the bound another count balances the sum, so the total stays a valid count.
    const partner = field === 'skipped' ? 'passed' : 'skipped';
    return {
      kind: 'step-record',
      path: 'receipt.cases.' + field,
      min: 0,
      max: B,
      at: edit('step-record', (r, n) => {
        r.outcome = 'failed';
        r.receipt.exit = 1;
        r.receipt.cases = {
          total: Math.max(n, 0),
          passed: 0,
          failed: 0,
          skipped: 0,
          [field]: n,
          ...(n < 0 ? { [partner]: -n } : {}),
        };
      }),
      partners: ['receipt.cases.' + partner],
      impliedAbove: 'passed, failed and skipped add up to the total, which is at most 2^53 − 1',
    };
  }),
  {
    kind: 'green-record',
    path: 'steps',
    min: 1,
    max: 4096,
    at: edit(
      'green-record',
      (r, n) =>
        (r.steps = digests(n).map((step, i) => ({ step, record: digests(1, 100000 + i)[0] }))),
    ),
  },
  {
    kind: 'marker',
    path: 'revision',
    min: 0,
    max: B,
    at: edit('marker', (r, n) => (r.revision = n)),
  },
  {
    kind: 'marker',
    path: 'running.holder.pid',
    min: 1,
    max: U32,
    at: edit('marker', (r, n) => (r.running.holder.pid = n)),
  },
];

/** Every array and integer bound a schema declares, by the path of the field it bounds. */
function declaredBounds(kind: VerifyRecordKind): Map<string, [number, number, string]> {
  const schema = schemaOf(kind);
  const found = new Map<string, [number, number, string]>();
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
    if (node.type === 'integer' && path !== 'schemaVersion')
      found.set(path, [node.minimum, node.maximum, 'integer']);
    for (const [key, child] of Object.entries(node.properties ?? {}))
      walk(child, path === '' ? key : path + '.' + key, seen);
  }
  walk(schema, '', new Set());
  return found;
}

/** The paths at which two documents differ; array items share the path `name[]`. */
function differences(left: Json, right: Json, path = ''): string[] {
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
// Fields a changed step body changes by its identity: its own id, and the groups that name it.
const identityFields: Partial<Record<VerifyRecordKind, readonly string[]>> = {
  step: ['id'],
  'base-plan': ['steps[].id', 'groups[].steps[]'],
};
/**
 * The refused twin differs from the permitted twin only in the bounded field, the identity it
 * implies and the named sum partners, all of which stay within their own bounds: so the bound
 * itself, not another rule, refuses it.
 */
function assertIsolated(row: Bound, permitted: Json, refusedTwin: Json): void {
  const within = (path: string, root: string) =>
    path === root || path.startsWith(root + '.') || path.startsWith(root + '[]');
  for (const path of differences(permitted, refusedTwin))
    assert.ok(
      within(path, row.path) ||
        (identityFields[row.kind] ?? []).includes(path) ||
        (row.partners ?? []).some((partner) => within(path, partner)),
      `${row.kind} ${row.path}: the twin also changes ${path}`,
    );
}

test('the bounds table names every bound the published schemas declare, with the same limits', () => {
  for (const kind of verifyRecordKinds) {
    const declared = new Map(
      [...declaredBounds(kind)].map(([path, [min, max]]) => [path, [min, max]] as const),
    );
    const tabled = new Map(
      bounds
        .filter((row) => row.kind === kind)
        .map((row) => [row.path, [row.min, row.max]] as const),
    );
    assert.deepEqual(new Map([...tabled].sort()), new Map([...declared].sort()), kind);
  }
});

test('claim 8 bounds: each limit refuses one past it, in isolation, and accepts the limit', () => {
  const types = new Map(
    verifyRecordKinds.flatMap((kind) =>
      [...declaredBounds(kind)].map(([path, [, , type]]) => [kind + ' ' + path, type] as const),
    ),
  );
  let isolated = 0;
  for (const row of bounds) {
    const label = `${row.kind} ${row.path}`;
    const atMin = row.at(row.min);
    const atMax = row.at(row.max);
    assert.equal(outcome(json(atMin), row.kind), 'accept', `${label} at ${row.min}`);
    assert.equal(outcome(json(atMax), row.kind), 'accept', `${label} at ${row.max}`);
    // A list cannot be shorter than empty; every other lower bound has a refused twin below it.
    if (row.min > 0 || types.get(label) === 'integer') {
      const below = row.at(row.min - 1);
      assert.equal(outcome(json(below), row.kind), 'invalid_document', `${label} below`);
      if (row.impliedBelow === undefined) {
        assertIsolated(row, atMin, below);
        isolated++;
      }
    }
    const above = row.at(row.max + 1);
    assert.equal(outcome(json(above), row.kind), 'invalid_document', `${label} above`);
    if (row.impliedAbove === undefined) {
      assertIsolated(row, atMax, above);
      isolated++;
    }
  }
  // Implied bounds are the exception: each names the stated rule that also refuses its twins.
  const implied = bounds.flatMap((row) =>
    [row.impliedAbove, row.impliedBelow].filter((text) => text !== undefined),
  );
  assert.ok(implied.every((text) => text.length > 20));
  assert.ok(implied.length <= 12 && isolated >= 58, `${implied.length} implied, ${isolated}`);
});
