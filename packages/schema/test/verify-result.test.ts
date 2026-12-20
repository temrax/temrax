import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import schema from '@temrax/schema/verify-result-v1.schema.json' with { type: 'json' };

// Invented results; values in the form of a secret are assembled at run time.
type Json = Record<string, any>;
const example = (name: string): Json =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/verify-result-v1/${name}.json`, import.meta.url), 'utf8'),
  );
const json = JSON.stringify;
function refused(text: string, code: string, label = text): void {
  assert.throws(
    () => parseVerifyResult(text),
    (error) => error instanceof VerifyResultRefusal && error.code === code,
    label.slice(0, 300),
  );
}
const variant = (name: string, change: (result: Json) => void) => {
  const result = example(name);
  change(result);
  return json(result);
};
const checkout = (reason = 'dirty_tree'): Json => ({
  ...example('blocked'),
  schemaVersion: 2,
  reason,
});
const names = ['passed', 'failed', 'blocked'];

test('claim 8: each example reads and an unknown version or another kind is refused', () => {
  for (const name of names) {
    const text = json(example(name));
    assert.deepEqual(parseVerifyResult(text), JSON.parse(text));
    refused(text.replace('"schemaVersion":1', '"schemaVersion":3'), 'unsupported_version');
    for (const token of ['1.5', '0', '"1"', 'null'])
      refused(text.replace('"schemaVersion":1', '"schemaVersion":' + token), 'invalid_document');
    assert.equal(
      parseVerifyResult(text.replace('"schemaVersion":1', '"schemaVersion":10e-1')).schemaVersion,
      1,
    );
    refused(text.replace('"schemaVersion":1,', ''), 'invalid_document');
    refused(
      variant(name, (result) => (result.kind = 'verify-record')),
      'invalid_document',
    );
    refused(
      variant(name, (result) => delete result.kind),
      'invalid_document',
    );
    for (const field of Object.keys(example(name)))
      refused(
        variant(name, (result) => delete result[field]),
        'invalid_document',
        field,
      );
    refused(
      variant(name, (result) => (result.extra = null)),
      'invalid_document',
    );
  }
  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.equal(schema.properties.kind.const, 'verify-result');
});

test('T6: the result carries no free text, path or raw identifier', () => {
  const twins: [(result: Json) => void, boolean][] = [
    [(r) => (r.run = 'd'.repeat(32)), false],
    [(r) => (r.run = 'verify run 7'), false],
    [(r) => (r.reason = 'tests failed in src/a.ts'), false],
    [(r) => (r.note = 'free text'), false],
    [(r) => (r.candidate = 'main'), false],
    [(r) => (r.candidate = 'refs/heads/main'), false],
    [(r) => (r.plan.basePlan = 'plans/base.json'), false],
    [(r) => (r.counts.cases = '12'), false],
    [(r) => (r.mode = 'Observing'), false],
    [(r) => (r.timing.startedAt = 'yesterday'), false],
  ];
  for (const [change, valid] of twins) {
    const text = variant('passed', change);
    const refusal = checkout();
    change(refusal);
    refused(json(refusal), 'invalid_document', String(change));
    if (valid) assert.doesNotThrow(() => parseVerifyResult(text));
    else refused(text, 'invalid_document', String(change));
  }
  const token = ['sk', 'invented'.repeat(5)].join('-');
  refused(json(example('passed')).replace('{', `{"note":"${token}",`), 'secret_value');
  refused(json(example('passed')).slice(0, -1), 'invalid_json');
  refused(json(example('passed')) + ' '.repeat(64 * 1024), 'invalid_document');
});

test('verdict, reason, counts and plan binding agree', () => {
  const twins: [string, (result: Json) => void, boolean][] = [
    ['passed', (r) => (r.reason = 'red_evidence'), false],
    ['passed', (r) => (r.plan.bound = false), false],
    ['passed', (r) => (r.plan.approval = null), false],
    ['passed', (r) => (r.counts.cases = null), false],
    ['passed', (r) => (r.counts.cases = 0), false],
    ['passed', (r) => ((r.counts.passed -= 1), (r.counts.failed = 1)), false],
    ['passed', (r) => ((r.counts.passed -= 1), (r.counts.blocked = 1)), false],
    ['passed', (r) => (r.counts.obligations += 1), false],
    ['passed', (r) => (r.counts.fresh += 1), false],
    ['passed', (r) => ((r.counts.fresh -= 1), (r.counts.reused += 1)), true],
    ['passed', (r) => (r.gateValid = null), true],
    ['passed', (r) => (r.mode = 'required'), true],
    ['failed', (r) => (r.reason = null), false],
    ['failed', (r) => (r.reason = 'interrupted'), false],
    ['failed', (r) => ((r.counts.failed = 0), (r.counts.passed += 1)), false],
    ['failed', (r) => (r.plan.bound = false), true],
    ['blocked', (r) => (r.reason = null), false],
    ['blocked', (r) => (r.reason = 'red_evidence'), false],
    ['blocked', (r) => (r.reason = 'growth_unapproved'), true],
    ['blocked', (r) => (r.reason = 'stale'), false],
    ['blocked', (r) => (r.plan.bound = true), false],
    [
      'blocked',
      (r) =>
        Object.assign(r.plan, {
          bound: true,
          basePlan: 'a'.repeat(64),
          scaffold: 'b'.repeat(64),
          approval: 'c'.repeat(64),
        }),
      true,
    ],
    ['blocked', (r) => (r.counts.cases = 0), true],
  ];
  for (const [name, change, valid] of twins) {
    const text = variant(name, change);
    if (valid) assert.doesNotThrow(() => parseVerifyResult(text), `${name} ${change}`);
    else refused(text, 'invalid_document', `${name} ${change}`);
  }
});

test('timing is ordered by instant and object IDs share one format', () => {
  const twins: [(result: Json) => void, boolean][] = [
    [(r) => (r.timing.endedAt = r.timing.startedAt), true],
    [
      (r) =>
        (r.timing = {
          startedAt: '2026-12-04T10:00:00.5Z',
          endedAt: '2026-12-04T10:00:00.4999999999Z',
        }),
      false,
    ],
    [
      (r) =>
        (r.timing = {
          startedAt: '2026-12-04T10:00:00.5Z',
          endedAt: '2026-12-04T10:00:00.499999999Z',
        }),
      false,
    ],
    [
      (r) =>
        (r.timing = {
          startedAt: '2026-12-04T10:00:00.5Z',
          endedAt: '2026-12-04T10:00:00.500000001Z',
        }),
      true,
    ],
    [
      (r) => (r.timing = { startedAt: '2026-12-04T10:00:01Z', endedAt: '2026-12-04T10:00:00.9Z' }),
      false,
    ],
    [(r) => (r.timing.endedAt = '2026-02-30T10:00:00Z'), false],
    [(r) => (r.tree = 'b'.repeat(64)), false],
    [
      (r) =>
        Object.assign(r, { candidate: 'a'.repeat(64), tree: 'b'.repeat(64), base: 'c'.repeat(64) }),
      true,
    ],
    [(r) => (r.counts.obligations = 9007199254740992), false],
  ];
  for (const [change, valid] of twins) {
    const refusal = checkout();
    change(refusal);
    for (const text of [variant('passed', change), json(refusal)]) {
      if (valid) assert.doesNotThrow(() => parseVerifyResult(text), String(change));
      else refused(text, 'invalid_document', String(change));
    }
  }
});

test('only the two unbound checkout refusals have version 2', () => {
  for (const reason of ['dirty_tree', 'dirty_tree_line_endings']) {
    const base = checkout(reason);
    const token = ['sk', 'invented'.repeat(5)].join('-');
    refused(json({ ...base, note: token }), 'secret_value');
    refused(json({ ...base, kind: 'other' }), 'invalid_document');
    for (const field of Object.keys(base)) {
      const copy: Json = { ...base };
      delete copy[field];
      refused(json(copy), 'invalid_document', field);
    }
    assert.deepEqual(parseVerifyResult(json(base)), base);
    assert.equal(
      parseVerifyResult(json({ ...base, mode: 'required', gateValid: false })).reason,
      reason,
    );
    for (const update of [
      { schemaVersion: 1 },
      { verdict: 'failed' },
      { plan: { ...base.plan, approval: 'c'.repeat(64) } },
      { plan: { ...base.plan, scaffold: 'e'.repeat(64) } },
      { reason: 'stale_plan' },
      { reason: 'other' },
      { verdict: 'passed' },
      { gateValid: true },
      { mode: 'required', gateValid: null },
      { extra: 0 },
      { plan: { ...example('blocked').plan, bound: true } },
      { counts: { ...example('blocked').counts, cases: 1 } },
      { counts: { ...example('blocked').counts, obligations: 1, blocked: 1 } },
    ])
      refused(json({ ...base, ...update }), 'invalid_document');
  }
  refused(json({ ...example('passed'), schemaVersion: 2 }), 'invalid_document');
});
