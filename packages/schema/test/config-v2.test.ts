import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigRefusal, parseConfig } from '@temrax/schema/config';
import schemaV1 from '@temrax/schema/config-v1.schema.json' with { type: 'json' };
import schemaV2 from '@temrax/schema/config-v2.schema.json' with { type: 'json' };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('./fixtures/config-v1/router.json');
const versionTwo = read('./fixtures/config-v2/observation.json');
const json = JSON.stringify;
function refused(text: string, code: string): void {
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text.slice(0, 160),
  );
}

test('T3: the version-1 schema stays byte-identical and its example reads unchanged', () => {
  const bytes = read('../config-v1.schema.json').replaceAll('\r\n', '\n');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'a0bc03f792278e0896991822605f2c1c1258a230f16a7e2f707ef49c59989349',
  );
  assert.deepEqual(parseConfig(versionOne), JSON.parse(versionOne));
});

test('version 2 is version 1 plus the observation section and nothing else', () => {
  const opened = structuredClone(schemaV2) as any;
  const frozen = structuredClone(schemaV1) as any;
  assert.equal(opened.properties.schemaVersion.const, 2);
  assert.equal(frozen.properties.schemaVersion.const, 1);
  assert.equal(frozen.$defs.observation, false);
  assert.equal(opened.$defs.observation.additionalProperties, false);
  for (const document of [opened, frozen]) {
    delete document.title;
    delete document.properties.schemaVersion;
    delete document.$defs.observation;
  }
  delete opened.$defs.namespace;
  assert.deepEqual(opened, frozen);
});

test('claim 8: version 2 reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(parseConfig(versionTwo), JSON.parse(versionTwo));
  refused(versionTwo.replace('"schemaVersion": 2', '"schemaVersion": 10'), 'unsupported_version');
  refused(versionTwo.replace('"schemaVersion": 2', '"schemaVersion": 2.5'), 'invalid_document');
  refused(
    versionTwo.replace('"schemaVersion": 2', '"schemaVersion": 2.00000000000000001'),
    'invalid_document',
  );
  assert.equal(
    parseConfig(versionTwo.replace('"schemaVersion": 2', '"schemaVersion": 20e-1')).schemaVersion,
    2,
  );
  assert.equal(parseConfig('{"schemaVersion":2}').schemaVersion, 2);
});

test('T3: the observation section stays refused in version 1 and opens only in version 2', () => {
  const section = { destination: 'file' };
  refused(json({ schemaVersion: 1, observation: section }), 'invalid_document');
  refused(json({ schemaVersion: 1, observation: {} }), 'invalid_document');
  assert.deepEqual(parseConfig(json({ schemaVersion: 2, observation: section })), {
    schemaVersion: 2,
    observation: section,
  });
  assert.deepEqual(parseConfig(json({ schemaVersion: 2, observation: {} })).schemaVersion, 2);
  // Every other reserved section stays refused in version 2.
  for (const context of [
    'evidence',
    'review',
    'mergeGovernance',
    'execution',
    'evaluation',
    'pricing',
  ])
    refused(json({ schemaVersion: 2, [context]: {} }), 'invalid_document');
});

test('claim 8: each observation field accepts its values and refuses an invalid twin', () => {
  const cases: [string, unknown, boolean][] = [
    ['destination', 'file', true],
    ['destination', 'git-ref', true],
    ['destination', 'http', false],
    ['destination', null, false],
    ['namespace', 'observation', true],
    ['namespace', 'team-a1', true],
    ['namespace', 'a'.repeat(32), true],
    ['namespace', 'a'.repeat(33), false],
    ['namespace', 'Observation', false],
    ['namespace', 'a--b', false],
    ['namespace', 'a-', false],
    ['namespace', '1a', false],
    ['namespace', '../a', false],
    ['namespace', 'a/b', false],
    ['namespace', 'a_b', false],
    ['namespace', '', false],
    ['freeText', false, true],
    ['freeText', true, true],
    ['freeText', 'true', false],
    ['freeText', 1, false],
    ['paths', 'shorten', true],
    ['paths', 'pseudonymize', true],
    ['paths', 'keep', false],
    ['predicate', 'default', true],
    ['predicate', 'Default', false],
    ['predicate', 'toy predicate', false],
    ['unknown', true, false],
    ['__proto__', {}, false],
  ];
  for (const [field, value, valid] of cases) {
    const text = '{"schemaVersion":2,"observation":{' + json(field) + ':' + json(value) + '}}';
    if (valid) assert.doesNotThrow(() => parseConfig(text), text);
    else refused(text, 'invalid_document');
  }
  refused(
    '{"schemaVersion":2,"observation":{"freeText":true,"freeText":false}}',
    'invalid_document',
  );
  refused('{"schemaVersion":2,"observation":[]}', 'invalid_document');
  refused('{"schemaVersion":2,"observation":null}', 'invalid_document');
});

test('version 2 reserves the observation variable prefix; version 1 keeps its meaning', () => {
  const credential = (name: string) => ({
    credentials: { names: [{ provider: 'toy', name }] },
  });
  for (const version of [1, 2])
    assert.doesNotThrow(() =>
      parseConfig(json({ schemaVersion: version, ...credential('TEMRAX_OBSERVER_TOY') })),
    );
  assert.doesNotThrow(() =>
    parseConfig(json({ schemaVersion: 1, ...credential('TEMRAX_OBS_TOY') })),
  );
  refused(json({ schemaVersion: 2, ...credential('TEMRAX_OBS_TOY') }), 'invalid_document');
  const model = JSON.parse(versionTwo);
  model.models[0].credentialName = 'TEMRAX_OBS_TOY';
  refused(json(model), 'invalid_document');
});

test('version 2 keeps every version-1 check: secrets, duplicates, closed objects', () => {
  const toyToken = ['sk', 'invented'.repeat(5)].join('-');
  const layer = JSON.parse(versionTwo);
  layer.observation.predicate = 'toy';
  assert.doesNotThrow(() => parseConfig(json(layer)));
  refused(json({ ...layer, extra: toyToken }), 'secret_value');
  layer.security.secretPatterns = ['TOY_VALUE_[A-Z]{4}'];
  layer.models[0].model = 'TOY_VALUE_ABCD';
  refused(json(layer), 'secret_value');
  refused('{"schemaVersion":2,"schemaVersion":2}', 'invalid_document');
  refused('{"schemaVersion":2,"router":{"unknown":true}}', 'invalid_document');
  refused(
    '{"schemaVersion":2,"delivery":{"stages":[{"component":"toy","stage":"built","date":"2026-02-30","evidence":"toy","decision":"toy"}]}}',
    'invalid_document',
  );
});
