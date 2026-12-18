import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import v8 from '@temrax/schema/config-v8.schema.json' with { type: 'json' };
import v9 from '@temrax/schema/config-v9.schema.json' with { type: 'json' };

test('configuration 9 adds only the project budget policy', () => {
  const bytes = readFileSync(new URL('../config-v8.schema.json', import.meta.url), 'utf8');
  assert.equal(
    createHash('sha256').update(bytes.replaceAll('\r\n', '\n')).digest('hex'),
    '8efa0f9f3b663cdcd1bfd7201ac1c02c849cceb3e252757cc018f346aaad02dd',
  );
  const expected = structuredClone(v8);
  expected.title = 'Configuration layer, version 9';
  expected.properties.schemaVersion.const = 9;
  Object.assign(expected.$defs.router.properties, {
    budgetPolicy: { enum: ['stop', 'warn'] },
  });
  assert.deepEqual(v9, expected);
});

test('the project budget policy has two exact values from version 9', () => {
  for (const budgetPolicy of ['warn', 'stop']) {
    const doc = { schemaVersion: 9, router: { budgetPolicy } };
    assert.deepEqual(parseConfig(JSON.stringify(doc)), doc);
    assert.throws(() => parseConfig(JSON.stringify({ ...doc, schemaVersion: 8 })), {
      code: 'invalid_document',
    });
  }
  for (const budgetPolicy of ['off', 'WARN', true, null, 1]) {
    assert.throws(
      () => parseConfig(JSON.stringify({ schemaVersion: 9, router: { budgetPolicy } })),
      { code: 'invalid_document' },
    );
  }
});
