// Counter-test: an oracle written independently of the implementation, from the requirements, the
// architecture records and the contract texts only (its ambiguity list is in the module, every
// later change in the adjustments fixture). Every row must agree with the configuration reader,
// the loader, the evidence settings, the verify record reader and the step identity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { parseVerifyRecord, stepIdentity } from '@temrax/schema/verify';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import written from './support/verify-contracts-oracle.mjs';
import adjustments from './fixtures/verify-contracts-oracle-adjustments.json' with { type: 'json' };

// Values in the form of a session identifier or a secret are built here, so the oracle holds none.
const canaries: [RegExp, (digit: string) => string][] = [
  [/<toy-uuid:([0-9a-f])>/gu, (digit) => [8, 4, 4, 4, 12].map((n) => digit.repeat(n)).join('-')],
  [/<toy-secret:token>/gu, () => ['sk', 'invented'.repeat(4)].join('-')],
  [/<toy-secret:credential-url>/gu, () => 'https://toyuser' + ':' + 'toypassword' + '@'],
];
function fill<T>(value: T): T {
  if (typeof value === 'string')
    return canaries.reduce(
      (text: string, [pattern, build]) =>
        text.replace(pattern, (_match, digit: string) => build(digit)),
      value as string,
    ) as T;
  if (Array.isArray(value)) return value.map(fill) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, fill(child)])) as T;
  return value;
}
const oracle: any = fill(written);
const recordChanges = new Map<string, string>(Object.entries(adjustments.records));
const evidenceChanges = new Map<string, string>(Object.entries(adjustments.layerEvidence));

function outcome(read: () => unknown): string {
  try {
    read();
    return 'accept';
  } catch (error) {
    if (error instanceof Error && 'code' in error) return String(error.code);
    throw error;
  }
}

test('the filled oracle holds no placeholder and every adjustment names a row', () => {
  const rows = [oracle.configs, oracle.layers, oracle.records, oracle.identities];
  assert.equal(JSON.stringify(rows).includes('<toy-'), false);
  const names = new Set([...oracle.records, ...oracle.layers].map((row: any) => row.name));
  for (const name of [...recordChanges.keys(), ...evidenceChanges.keys()])
    assert.ok(names.has(name), name);
});

test('oracle: configuration layers of every version, version 4 included', () => {
  assert.ok(oracle.configs.length >= 300);
  for (const row of oracle.configs)
    assert.equal(
      outcome(() => parseConfig(row.text)),
      row.expect,
      row.name,
    );
});

test('oracle: layer precedence and the evidence settings', () => {
  assert.ok(oracle.layers.length >= 60);
  for (const row of oracle.layers) {
    const layers = {
      ...(row.project === null ? {} : { project: row.project }),
      ...(row.override === null ? {} : { override: row.override }),
    };
    if (row.expect !== 'accept') {
      assert.throws(
        () => resolveConfig(layers),
        (error: any) => error.code === row.expect.code && error.layer === row.expect.layer,
        row.name,
      );
      continue;
    }
    const effective = resolveConfig(layers);
    const refusal = evidenceChanges.get(row.name);
    if (refusal !== undefined)
      assert.equal(
        outcome(() => evidenceSettings(effective)),
        refusal,
        row.name,
      );
    else if (row.evidence !== undefined)
      assert.deepEqual(evidenceSettings(effective), row.evidence, row.name);
  }
});

test('oracle: verify records of every kind', () => {
  assert.ok(oracle.records.length >= 1000);
  for (const row of oracle.records)
    assert.equal(
      outcome(() => parseVerifyRecord(row.text, row.kind)),
      recordChanges.get(row.name) ?? row.expect,
      row.name,
    );
});

test('oracle: step identities computed from the contract text', () => {
  assert.ok(oracle.identities.length >= 10);
  for (const row of oracle.identities) assert.equal(stepIdentity(row.step), row.id, row.name);
});
