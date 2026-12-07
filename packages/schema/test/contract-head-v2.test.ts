// Claim 8 at the contract head version 2 boundary: the exact reader takes the version-2 example and
// the frozen version-1 example, refuses every structural mutation, every bound one past its limit,
// and every stated rule of surfaces, revision and authorizer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  applyMutation,
  assertBoundsComplete,
  checkBounds,
  declaredBounds,
  structuralMutations,
  type Bound,
  type Json,
} from './support/coverage.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const example = (): Json => JSON.parse(read('./fixtures/verify-v2/contract-head.json'));
const versionOne = (): Json => JSON.parse(read('./fixtures/verify-v1/contract-head.json'));
const schema: Json = JSON.parse(read('../verify-contract-head-v2.schema.json'));
const json = JSON.stringify;
function outcome(record: Json): string {
  try {
    parseVerifyRecord(json(record), 'contract-head');
    return 'accept';
  } catch (error) {
    if (error instanceof VerifyRecordRefusal) return error.code;
    throw error;
  }
}
function variant(change: (record: Json) => void): Json {
  const record = example();
  change(record);
  return record;
}

test('T2: the contract head version-1 schema stays byte-identical and its example reads unchanged', () => {
  const bytes = read('../verify-contract-head-v1.schema.json').replaceAll('\r\n', '\n');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'cffd2489373e09e32dc1e9051c785786dbb60d9362326338831efbd1c3a5a005',
  );
  assert.equal(outcome(versionOne()), 'accept');
  // Version 1 stays closed: it has no surfaces and no revision.
  for (const field of ['surfaces', 'revision', 'previous', 'authorizer'])
    assert.equal(
      outcome({ ...versionOne(), [field]: example()[field] }),
      'invalid_document',
      field,
    );
});

test('claim 8: version 2 reads its example and refuses an unknown version beside it', () => {
  const record = example();
  assert.deepEqual(parseVerifyRecord(json(record), 'contract-head'), record);
  assert.equal(outcome({ ...record, schemaVersion: 3 }), 'unsupported_version');
  assert.equal(outcome({ ...record, schemaVersion: 1 }), 'invalid_document');
  // A version-1 head is not a version-2 head without the new fields.
  assert.equal(outcome({ ...versionOne(), schemaVersion: 2 }), 'invalid_document');
});

test('claim 8 structure: every node of the example refuses a missing key, an extra key and a wrong type', () => {
  let mutations = 0;
  for (const mutation of structuralMutations(
    example(),
    (path) => path[0] === 'schemaVersion' || path[0] === 'kind',
    (value) => value === 'repository',
  )) {
    mutations++;
    assert.equal(outcome(applyMutation(example(), mutation)), 'invalid_document', mutation.label);
  }
  assert.ok(mutations > 100, String(mutations));
});

const pad = (index: number) => String(index).padStart(6, '0');
const prefixes = (count: number) => Array.from({ length: count }, (_, i) => `f${pad(i)}/`);
const paths = (count: number) => Array.from({ length: count }, (_, i) => `f/${pad(i)}.ts`);
const identifiers = (count: number) => Array.from({ length: count }, (_, i) => `x${pad(i)}`);
const at = (change: (record: Json, n: number) => void) => (n: number) =>
  variant((r) => change(r, n));
const bounds: Bound<'contract-head'>[] = [
  {
    kind: 'contract-head',
    path: 'scope',
    min: 1,
    max: 1024,
    at: at((r, n) => (r.scope = prefixes(n))),
  },
  {
    kind: 'contract-head',
    path: 'risks',
    min: 0,
    max: 256,
    at: at((r, n) => (r.risks = identifiers(n))),
  },
  {
    kind: 'contract-head',
    path: 'criteria',
    min: 0,
    max: 256,
    // Surfaces name criteria, so the surfaces go with them.
    at: at((r, n) => {
      r.criteria = identifiers(n).map((id) => ({ id, tests: ['t.ts'] }));
      r.surfaces = [];
    }),
    partners: ['surfaces'],
  },
  {
    kind: 'contract-head',
    path: 'criteria[].tests',
    min: 1,
    max: 1024,
    at: at((r, n) => (r.criteria[0].tests = paths(n))),
  },
  {
    kind: 'contract-head',
    path: 'surfaces',
    min: 0,
    max: 256,
    at: at(
      (r, n) =>
        (r.surfaces = identifiers(n).map((id) => ({
          id,
          mode: 'owner',
          paths: ['a/'],
          baseline: ['b/'],
          criterion: null,
        }))),
    ),
  },
  {
    kind: 'contract-head',
    path: 'surfaces[].paths',
    min: 1,
    max: 1024,
    at: at((r, n) => (r.surfaces[0].paths = prefixes(n))),
  },
  {
    kind: 'contract-head',
    path: 'surfaces[].baseline',
    min: 1,
    max: 1024,
    at: at((r, n) => (r.surfaces[0].baseline = prefixes(n))),
  },
  {
    kind: 'contract-head',
    path: 'revision',
    min: 1,
    max: 2 ** 53 - 1,
    // Revision 1 has no predecessor, so `previous` goes with it.
    at: at((r, n) => {
      r.revision = n;
      r.previous = n === 1 ? null : '2'.repeat(64);
    }),
    partners: ['previous'],
  },
];

test('the bounds table names every bound the version-2 schema declares, with the same limits', () => {
  assertBoundsComplete(bounds, 'contract-head', declaredBounds(schema));
});

test('claim 8 bounds: each version-2 limit refuses one past it and accepts the limit', () => {
  const types = new Map(
    [...declaredBounds(schema)].map(
      ([path, [, , type]]) => ['contract-head ' + path, type] as const,
    ),
  );
  assert.ok(checkBounds(bounds, types, (document) => outcome(document)) >= 10);
});

test('claim 8 rules: surfaces are sorted, unique and name a criterion of their own head', () => {
  const cases: [string, (record: Json) => void, string][] = [
    ['surfaces out of order', (r) => r.surfaces.reverse(), 'invalid_document'],
    ['a surface twice', (r) => (r.surfaces[1].id = r.surfaces[0].id), 'invalid_document'],
    ['paths out of order', (r) => r.surfaces[1].paths.reverse(), 'invalid_document'],
    ['a path twice', (r) => (r.surfaces[0].paths = ['a/', 'a/']), 'invalid_document'],
    ['baseline out of order', (r) => (r.surfaces[0].baseline = ['b/', 'a/']), 'invalid_document'],
    ['an unknown criterion', (r) => (r.surfaces[1].criterion = 'toy-none'), 'invalid_document'],
    ['regression without a criterion', (r) => (r.surfaces[1].criterion = null), 'invalid_document'],
    ['owner with a criterion', (r) => (r.surfaces[0].criterion = 'toy-look'), 'accept'],
    ['owner without a criterion', (r) => (r.surfaces[0].criterion = null), 'accept'],
    ['an unknown mode', (r) => (r.surfaces[0].mode = 'manual'), 'invalid_document'],
    ['a parent path', (r) => (r.surfaces[0].paths = ['../x/']), 'invalid_document'],
    ['an absolute baseline', (r) => (r.surfaces[0].baseline = ['/x.png']), 'invalid_document'],
    [
      'the whole repository as a path',
      (r) => (r.surfaces[0].paths = 'repository'),
      'invalid_document',
    ],
    ['no surfaces declared', (r) => (r.surfaces = []), 'accept'],
  ];
  for (const [label, change, expected] of cases)
    assert.equal(outcome(variant(change)), expected, label);
});

test('claim 8 rules: the first revision has no predecessor, every later one names exactly one', () => {
  const cases: [string, (record: Json) => void, string][] = [
    ['revision 1 without a predecessor', (r) => ((r.revision = 1), (r.previous = null)), 'accept'],
    ['revision 1 with a predecessor', (r) => (r.revision = 1), 'invalid_document'],
    ['revision 2 without a predecessor', (r) => (r.previous = null), 'invalid_document'],
    ['revision 0', (r) => ((r.revision = 0), (r.previous = null)), 'invalid_document'],
    ['an uppercase digest', (r) => (r.previous = 'A'.repeat(64)), 'invalid_document'],
    ['a Git object ID', (r) => (r.previous = 'a'.repeat(40)), 'invalid_document'],
  ];
  for (const [label, change, expected] of cases)
    assert.equal(outcome(variant(change)), expected, label);
});

test('claim 8 rules: an authorizer is an architect with a profile or an approver with an account', () => {
  const cases: [string, Json, string][] = [
    ['an architect with a profile', { role: 'architect', profile: 'toy-profile' }, 'accept'],
    ['an architect without a profile', { role: 'architect', profile: null }, 'accept'],
    ['an approver', { role: 'approver', account: 'Toy.Owner_2' }, 'accept'],
    [
      'an approver with a profile',
      { role: 'approver', profile: 'toy-profile' },
      'invalid_document',
    ],
    [
      'an approver with a model profile beside the account',
      { role: 'approver', account: 'toy-owner', profile: 'toy-profile' },
      'invalid_document',
    ],
    [
      'an architect with an account',
      { role: 'architect', account: 'toy-owner' },
      'invalid_document',
    ],
    ['an approver without an account', { role: 'approver' }, 'invalid_document'],
    ['an approver with a null account', { role: 'approver', account: null }, 'invalid_document'],
    ['an account with a space', { role: 'approver', account: 'toy owner' }, 'invalid_document'],
    ['an account with a slash', { role: 'approver', account: 'toy/owner' }, 'invalid_document'],
    ['an empty account', { role: 'approver', account: '' }, 'invalid_document'],
    [
      'an account of 101 characters',
      { role: 'approver', account: 'a'.repeat(101) },
      'invalid_document',
    ],
    ['an account of 100 characters', { role: 'approver', account: 'a'.repeat(100) }, 'accept'],
    ['an unknown role', { role: 'owner', account: 'toy-owner' }, 'invalid_document'],
    ['a model as approver role', { role: 'model', profile: 'toy-profile' }, 'invalid_document'],
  ];
  for (const [label, authorizer, expected] of cases)
    assert.equal(outcome(variant((r) => (r.authorizer = authorizer))), expected, label);
  // A secret in the form of an account is refused before the structure.
  const token = ['ghp', 'A'.repeat(36)].join('_');
  assert.equal(
    outcome(variant((r) => (r.authorizer = { role: 'approver', account: token }))),
    'secret_value',
  );
});
