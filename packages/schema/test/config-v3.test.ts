import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigRefusal, executionDefaults, parseConfig } from '@temrax/schema/config';
import schemaV2 from '@temrax/schema/config-v2.schema.json' with { type: 'json' };
import schemaV3 from '@temrax/schema/config-v3.schema.json' with { type: 'json' };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionTwo = read('./fixtures/config-v2/observation.json');
const versionThree = read('./fixtures/config-v3/execution.json');
const json = JSON.stringify;
function refused(text: string, code: string): void {
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text.slice(0, 200),
  );
}
const slots = (fields: Record<string, unknown>) =>
  json({ schemaVersion: 3, execution: { slots: fields } });
const resources = (list: unknown[]) => json({ schemaVersion: 3, execution: { resources: list } });
const postgres = {
  name: 'toy-db',
  provider: 'postgres-docker',
  container: 'toy-postgres',
  port: 55432,
  image: 'toy-postgres:17',
};

test('T2: the version-2 schema stays byte-identical and its example reads unchanged', () => {
  const bytes = read('../config-v2.schema.json').replaceAll('\r\n', '\n');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '6ab2a6a026d08b1b7ecb73f113c516c8c7d1a8e168f1f77df5928f9d5f0fa7f4',
  );
  assert.deepEqual(parseConfig(versionTwo), JSON.parse(versionTwo));
});

test('version 3 is version 2 plus the execution section and nothing else', () => {
  const opened = structuredClone(schemaV3) as any;
  const frozen = structuredClone(schemaV2) as any;
  assert.equal(opened.properties.schemaVersion.const, 3);
  assert.equal(frozen.$defs.execution, false);
  assert.equal(opened.$defs.execution.additionalProperties, false);
  for (const document of [opened, frozen]) {
    delete document.title;
    delete document.properties.schemaVersion;
    delete document.$defs.execution;
  }
  for (const name of [
    'milliseconds',
    'slotCount',
    'stateDir',
    'slots',
    'noneResource',
    'postgresDockerResource',
    'resource',
  ])
    delete opened.$defs[name];
  assert.deepEqual(opened, frozen);
});

test('claim 8: version 3 reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(parseConfig(versionThree), JSON.parse(versionThree));
  refused(versionThree.replace('"schemaVersion": 3', '"schemaVersion": 10'), 'unsupported_version');
  refused(versionThree.replace('"schemaVersion": 3', '"schemaVersion": 3.5'), 'invalid_document');
  refused(
    versionThree.replace('"schemaVersion": 3', '"schemaVersion": 3.00000000000000001'),
    'invalid_document',
  );
  assert.equal(
    parseConfig(versionThree.replace('"schemaVersion": 3', '"schemaVersion": 30e-1')).schemaVersion,
    3,
  );
  assert.equal(parseConfig('{"schemaVersion":3}').schemaVersion, 3);
  assert.equal(parseConfig('{"schemaVersion":3,"execution":{}}').schemaVersion, 3);
});

test('T2: the execution section stays refused in versions 1 and 2 and opens only in version 3', () => {
  for (const version of [1, 2]) {
    refused(json({ schemaVersion: version, execution: {} }), 'invalid_document');
    refused(
      json({ schemaVersion: version, execution: { slots: { load: 2 } } }),
      'invalid_document',
    );
  }
  assert.deepEqual(parseConfig(slots({ load: 2 })), {
    schemaVersion: 3,
    execution: { slots: { load: 2 } },
  });
  // The other reserved sections stay refused in version 3; observation stays open.
  for (const context of ['evidence', 'review', 'mergeGovernance', 'evaluation', 'pricing'])
    refused(json({ schemaVersion: 3, [context]: {} }), 'invalid_document');
  assert.doesNotThrow(() => parseConfig('{"schemaVersion":3,"observation":{"freeText":true}}'));
  refused('{"schemaVersion":3,"execution":{"unknown":1}}', 'invalid_document');
  refused('{"schemaVersion":3,"execution":[]}', 'invalid_document');
  refused('{"schemaVersion":3,"execution":null}', 'invalid_document');
});

test('claim 8: each slot parameter accepts its values and refuses an invalid twin', () => {
  const times = ['acquisitionDeadlineMs', 'runtimeLimitMs', 'reportIntervalMs', 'cancelWaitMs'];
  const cases: [string, string, boolean][] = [
    ['load', '1', true],
    ['load', '256', true],
    ['load', '0', false],
    ['load', '257', false],
    ['load', '2.5', false],
    ['load', '-1', false],
    ['load', '"2"', false],
    ['load', 'null', false],
    ['load', '2.0', true],
    ['lanes', '1', true],
    ['lanes', '0', false],
    ['lanes', '1.00000000000000001', false],
    ['exclusive', 'true', true],
    ['exclusive', 'false', true],
    ['exclusive', '"true"', false],
    ['exclusive', '1', false],
    ...times.flatMap((field): [string, string, boolean][] => [
      [field, '1', true],
      [field, '2147483647', true],
      [field, '0', false],
      [field, '2147483648', false],
      [field, '1.5', false],
      [field, '-1e-9999', false],
      [field, '"60000"', false],
    ]),
    ['stateDir', '"default"', true],
    ['stateDir', '"toy-pool-2"', true],
    ['stateDir', json('a'.repeat(32)), true],
    ['stateDir', json('a'.repeat(33)), false],
    ['stateDir', '""', false],
    ['stateDir', '"."', false],
    ['stateDir', '".."', false],
    ['stateDir', '"../slots"', false],
    ['stateDir', '"slots/git"', false],
    ['stateDir', '"slots\\\\git"', false],
    ['stateDir', '"C:"', false],
    ['stateDir', '"/state"', false],
    ['stateDir', '"Default"', false],
    ['stateDir', '"a--b"', false],
    ['stateDir', '"a-"', false],
    ['stateDir', '"1a"', false],
    ['stateDir', '"a_b"', false],
    ['stateDir', '"con"', false],
    ['stateDir', '"nul"', false],
    ['stateDir', '"aux"', false],
    ['stateDir', '"prn"', false],
    ['stateDir', '"com1"', false],
    ['stateDir', '"lpt9"', false],
    ['stateDir', '"console"', true],
    ['stateDir', '"nul-pool"', true],
    ['unknown', '1', false],
    ['__proto__', '{}', false],
  ];
  for (const [field, token, valid] of cases) {
    const text = '{"schemaVersion":3,"execution":{"slots":{' + json(field) + ':' + token + '}}}';
    if (valid) assert.doesNotThrow(() => parseConfig(text), text);
    else refused(text, 'invalid_document');
  }
  refused('{"schemaVersion":3,"execution":{"slots":{"load":2,"load":3}}}', 'invalid_document');
  refused('{"schemaVersion":3,"execution":{"slots":[]}}', 'invalid_document');
});

test('claim 8: lanes may not exceed the load slots a layer states', () => {
  assert.doesNotThrow(() => parseConfig(slots({ load: 3, lanes: 3 })));
  assert.doesNotThrow(() => parseConfig(slots({ load: 3, lanes: 1 })));
  refused(slots({ load: 3, lanes: 4 }), 'invalid_document');
  // A layer that states only one of them is checked again in the effective result.
  assert.doesNotThrow(() => parseConfig(slots({ lanes: 4 })));
});

test('claim 8: resources accept none and postgres-docker and refuse everything else', () => {
  assert.doesNotThrow(() => parseConfig(resources([{ name: 'toy-none', provider: 'none' }])));
  assert.doesNotThrow(() => parseConfig(resources([postgres])));
  assert.doesNotThrow(() => parseConfig(resources([])));
  for (const resource of [
    { name: 'toy-none', provider: 'compose' },
    { name: 'toy-none', provider: 'None' },
    { name: 'toy-none' },
    { provider: 'none' },
    { name: 'Toy', provider: 'none' },
    { name: 'toy-none', provider: 'none', container: 'toy' },
    { ...postgres, provider: 'none' },
    { ...postgres, extra: true },
    { ...postgres, container: undefined },
    { ...postgres, port: undefined },
    { ...postgres, image: undefined },
    { ...postgres, port: 0 },
    { ...postgres, port: 65536 },
    { ...postgres, port: '5432' },
    { ...postgres, container: '-toy' },
    { ...postgres, container: 'toy postgres' },
    { ...postgres, container: 'a'.repeat(129) },
    { ...postgres, container: 'a' },
    { ...postgres, image: '--privileged' },
    { ...postgres, image: '-e' },
    { ...postgres, image: 'Toy-postgres' },
    { ...postgres, image: 'toy postgres' },
    { ...postgres, image: '' },
    { ...postgres, image: 'a'.repeat(256) },
  ])
    refused(resources([resource]), 'invalid_document');
  for (const container of ['ab', 'a'.repeat(128), 'Toy_postgres.1-a'])
    assert.doesNotThrow(() => parseConfig(resources([{ ...postgres, container }])), container);
  for (const image of [
    'postgres',
    'postgres:17',
    'toy-registry.example.invalid:5000/team/toy-postgres:17-alpine',
    'toy-postgres@sha256:' + 'ab'.repeat(32),
  ])
    assert.doesNotThrow(() => parseConfig(resources([{ ...postgres, image }])), image);
  refused(
    resources([
      { name: 'toy', provider: 'none' },
      { ...postgres, name: 'toy' },
    ]),
    'invalid_document',
  );
  refused(json({ schemaVersion: 3, execution: { resources: {} } }), 'invalid_document');
  const many = Array.from({ length: 257 }, (_, index) => ({ name: 't' + index, provider: 'none' }));
  refused(resources(many), 'invalid_document');
  assert.doesNotThrow(() => parseConfig(resources(many.slice(0, 256))));
});

test('version 3 keeps every version-2 rule: observation prefix, secrets, duplicates', () => {
  const layer = JSON.parse(versionThree);
  assert.doesNotThrow(() => parseConfig(json(layer)));
  layer.credentials.names[0].name = 'TEMRAX_OBS_TOY';
  layer.models[0].credentialName = 'TEMRAX_OBS_TOY';
  refused(json(layer), 'invalid_document');
  const toyToken = ['sk', 'invented'.repeat(5)].join('-');
  const secret = JSON.parse(versionThree);
  secret.execution.resources[0].container = toyToken;
  refused(json(secret), 'secret_value');
  secret.execution.resources[0].container = 'TOY_SECRET_ABCDEFGH';
  refused(json(secret), 'secret_value');
  refused('{"schemaVersion":3,"schemaVersion":3}', 'invalid_document');
  refused('{"schemaVersion":3,"observation":{"destination":"http"}}', 'invalid_document');
});

test('the execution defaults are complete, frozen and valid in version 3', () => {
  assert.deepEqual(executionDefaults, {
    slots: {
      load: 2,
      lanes: 1,
      exclusive: true,
      acquisitionDeadlineMs: 14400000,
      runtimeLimitMs: 3600000,
      reportIntervalMs: 60000,
      cancelWaitMs: 120000,
      stateDir: 'default',
    },
    resources: [],
  });
  assert.ok(Object.isFrozen(executionDefaults));
  assert.ok(Object.isFrozen(executionDefaults.slots));
  assert.ok(Object.isFrozen(executionDefaults.resources));
  assert.doesNotThrow(() => parseConfig(json({ schemaVersion: 3, execution: executionDefaults })));
});
