// Gegenprobe: an oracle written independently of the implementation (see the fixture's `about` and
// `adjustments`). Every row must agree with the public readers, the loader and the namespace.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { parseJournalEntry, parseObserverEvent } from '@temrax/schema/observer-event';
import { resolveConfig } from '@temrax/core/config';
import { observationNamespace, observationSettings } from '@temrax/core/observation';
import written from './fixtures/observation-oracle.json' with { type: 'json' };

// Secret-shaped canaries are built here, so the fixture holds none and reviews can read it.
const canaries: Record<string, string> = {
  '<toy-secret:token>': ['sk', 'invented'.repeat(4)].join('-'),
  '<toy-secret:key-header>': ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '),
  '<toy-secret:credential-url>': 'https://toyuser' + ':' + 'toypassword' + '@',
  '<toy-secret:bearer>': ['Bearer', 'invented'.repeat(5)].join(' '),
};
function fill<T>(value: T): T {
  if (typeof value === 'string')
    return Object.entries(canaries).reduce(
      (text: string, [key, canary]) => text.replaceAll(key, canary),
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

test('oracle: observer events and journal entries', () => {
  assert.ok(oracle.events.length >= 60);
  for (const row of oracle.events) {
    const read = row.reader === 'journal' ? parseJournalEntry : parseObserverEvent;
    assert.equal(
      outcome(() => read(row.text, { freeText: row.freeText })),
      row.expect,
      row.name,
    );
  }
});

test('oracle: configuration layers by version', () => {
  assert.ok(oracle.configs.length >= 25);
  for (const row of oracle.configs)
    assert.equal(
      outcome(() => parseConfig(row.text)),
      row.expect,
      row.name,
    );
});

test('oracle: layer precedence, effective version and observation settings', () => {
  assert.ok(oracle.layers.length >= 10);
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
    if (row.effectiveVersion !== null)
      assert.equal(effective.schemaVersion, row.effectiveVersion, row.name);
    if (row.hasObservation !== null)
      assert.equal(Object.hasOwn(effective, 'observation'), row.hasObservation, row.name);
    if (row.observation !== null)
      assert.deepEqual(observationSettings(effective), row.observation, row.name);
  }
});

test('oracle: namespace declarations', () => {
  assert.ok(oracle.namespaces.length >= 8);
  for (const row of oracle.namespaces) {
    assert.equal(
      outcome(() => observationNamespace({ namespace: row.namespace })),
      row.expect,
      row.name,
    );
    if (row.expect !== 'accept') continue;
    const declared: Record<string, string> = {
      ...observationNamespace({ namespace: row.namespace }),
    } as never;
    for (const field of ['refPrefix', 'fileRoot', 'variablePrefix'] as const)
      if (row[field] !== null && row[field] !== undefined)
        assert.equal(declared[field], row[field], row.name);
  }
});
