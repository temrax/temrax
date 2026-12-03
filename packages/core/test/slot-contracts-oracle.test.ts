// Gegenprobe: an oracle written independently of the implementation, from the requirements, the
// architecture records and the contract texts only (see the fixture's `about`, `ambiguities` and
// `adjustments`). Every row must agree with the public readers, the loader and the location.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { parseSlotState } from '@temrax/schema/slot-state';
import { resolveConfig } from '@temrax/core/config';
import { executionSettings, slotStateLocation } from '@temrax/core/execution';
import written from './fixtures/slot-contracts-oracle.json' with { type: 'json' };

// Values in the form of a session identifier or a secret are built here, so the fixture holds none.
const hex = '0123456789abcdef';
const canaries: [RegExp, (digit: string) => string][] = [
  [/<toy-uuid:([0-9a-f])>/gu, (digit) => [8, 4, 4, 4, 12].map((n) => digit.repeat(n)).join('-')],
  [
    /<toy-uuid-upper:([0-9A-F])>/gu,
    (digit) => [8, 4, 4, 4, 12].map((n) => digit.repeat(n)).join('-'),
  ],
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
const oracle = fill(written);

function outcome(read: () => unknown): string {
  try {
    read();
    return 'accept';
  } catch (error) {
    if (error instanceof Error && 'code' in error) return String(error.code);
    throw error;
  }
}

test('the filled oracle holds the forms the placeholders stand for', () => {
  const text = JSON.stringify(oracle);
  assert.equal(text.includes('<toy-'), false);
  assert.match(text, new RegExp(`[${hex}]{8}-[${hex}]{4}-`, 'u'));
});

test('oracle: configuration layers of every version', () => {
  assert.ok(oracle.configs.length >= 80);
  for (const row of oracle.configs)
    assert.equal(
      outcome(() => parseConfig(row.text)),
      row.expect,
      row.name,
    );
});

test('oracle: layer precedence, effective version and execution settings', () => {
  assert.ok(oracle.layers.length >= 20);
  for (const row of oracle.layers) {
    const layers = {
      ...(row.project === null ? {} : { project: row.project }),
      ...(row.override === null ? {} : { override: row.override }),
    };
    if (row.expect !== 'accept') {
      assert.throws(
        () => resolveConfig(layers),
        (error: any) =>
          error.code === row.expect &&
          (row.expectLayer === null || error.layer === row.expectLayer),
        row.name,
      );
      continue;
    }
    const effective = resolveConfig(layers);
    assert.equal(effective.schemaVersion, row.effectiveVersion, row.name);
    assert.equal(Object.hasOwn(effective, 'execution'), row.hasExecution, row.name);
    if (row.execution !== null)
      assert.deepEqual(executionSettings(effective), row.execution, row.name);
  }
});

test('oracle: slot-state records', () => {
  assert.ok(oracle.states.length >= 80);
  for (const row of oracle.states)
    assert.equal(
      outcome(() => parseSlotState(row.text)),
      row.expect,
      row.name,
    );
});

test('oracle: slot state locations', () => {
  assert.ok(oracle.locations.length >= 15);
  const root = join('toy-home', '.temrax', 'state');
  for (const row of oracle.locations) {
    assert.equal(
      outcome(() => slotStateLocation(root, row.stateDir)),
      row.expect,
      row.name,
    );
    if (row.expect === 'accept')
      assert.equal(slotStateLocation(root, row.stateDir), join(root, 'execution', row.stateDir));
  }
});
