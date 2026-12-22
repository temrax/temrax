import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import v7 from '@temrax/schema/config-v7.schema.json' with { type: 'json' };
import v8 from '@temrax/schema/config-v8.schema.json' with { type: 'json' };

test('configuration 8 adds only QA requirements with the same paths as review', () => {
  const bytes = readFileSync(new URL('../config-v7.schema.json', import.meta.url), 'utf8');
  assert.equal(
    createHash('sha256').update(bytes.replaceAll('\r\n', '\n')).digest('hex'),
    '66de589fbf672b6fe607405dc51fb2950a571cd008ab3ab74bc59d7d40e31483',
  );
  const expected = structuredClone(v7);
  expected.title = 'Configuration layer, version 8';
  expected.properties.schemaVersion.const = 8;
  Object.assign(expected.properties, {
    qa: {
      type: 'object',
      required: ['required'],
      additionalProperties: false,
      properties: { required: v7.$defs.review.properties.required },
    },
  });
  assert.deepEqual(v8, expected);
});

test('QA requirements are optional, closed and available from version 8', () => {
  const entry = { role: 'qa', paths: ['src/'] };
  for (const paths of [['src/'], 'repository']) {
    const doc = { schemaVersion: 8, qa: { required: [{ role: 'qa', paths }] } };
    assert.deepEqual(parseConfig(JSON.stringify(doc)), doc);
  }
  const qa = { required: [entry] };
  for (const invalid of [
    { ...qa, extra: 1 },
    { requried: [entry] },
    { required: [{ ...entry, extra: 1 }] },
    { required: [{ role: 'qa' }] },
    { required: [{ paths: 'repository' }] },
  ]) {
    assert.throws(() => parseConfig(JSON.stringify({ schemaVersion: 8, qa: invalid })), {
      code: 'invalid_document',
    });
  }
  assert.throws(() => parseConfig(JSON.stringify({ schemaVersion: 7, qa })), {
    code: 'invalid_document',
  });
  assert.throws(() => parseConfig('{"schemaVersion":11}'), { code: 'unsupported_version' });
});
