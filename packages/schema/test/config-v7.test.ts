import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ConfigRefusal,
  fromVersion2,
  fromVersion3,
  fromVersion4,
  fromVersion5,
  fromVersion6,
  fromVersion7,
  fromVersion8,
  fromVersion9,
  fromVersion10,
  parseConfig,
} from '@temrax/schema/config';
import schemaV6 from '@temrax/schema/config-v6.schema.json' with { type: 'json' };
import schemaV7 from '@temrax/schema/config-v7.schema.json' with { type: 'json' };

const release = {
  provider: 'example',
  operations: ['review', 'qa', 'role', 'work'],
  sides: ['base'],
  attachments: false,
};
const assignment = { role: 'implement', profiles: ['primary'] };
const document = {
  schemaVersion: 7,
  router: { assignments: [assignment] },
  work: { roles: ['implement'], timeoutMs: 5000, maxConcurrentTurns: 2 },
  observation: { measurementLine: true },
  security: { providerData: [release] },
};
const json = JSON.stringify;
function refused(text: string, code = 'invalid_document'): void {
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text.slice(0, 160),
  );
}

test('version 6 stays frozen and version 7 changes only work, releases and the measurement line', () => {
  const bytes = readFileSync(new URL('../config-v6.schema.json', import.meta.url), 'utf8');
  assert.equal(
    createHash('sha256').update(bytes.replaceAll('\r\n', '\n')).digest('hex'),
    '7866e2f950d1cccc4de7075ea596f8a7520563381f417be6782b4d3319060845',
  );
  const expected = structuredClone(schemaV6);
  expected.title = 'Configuration layer, version 7';
  expected.properties.schemaVersion.const = 7;
  Object.assign(expected.properties, { work: { $ref: '#/$defs/work' } });
  Object.assign(expected.$defs, { work: schemaV7.$defs.work });
  Object.assign(expected.$defs.observation.properties, { measurementLine: { type: 'boolean' } });
  const operations = expected.$defs.providerRelease.properties.operations;
  operations.items.enum.push('work');
  operations.maxItems = 4;
  assert.deepEqual(schemaV7, expected);
  assert.equal(schemaV7.$defs.work.additionalProperties, false);
});

test('claim 8: a complete layer reads, each new field alone is refused in version 6', () => {
  assert.deepEqual(parseConfig(json(document)), document);
  refused(json({ ...document, schemaVersion: 11 }), 'unsupported_version');
  refused(json({ schemaVersion: 6, work: {} }));
  refused(json({ schemaVersion: 6, observation: { measurementLine: false } }));
  refused(
    json({ schemaVersion: 6, security: { providerData: [{ ...release, operations: ['work'] }] } }),
  );
  for (const measurementLine of ['on', 1, null, {}])
    refused(json({ ...document, observation: { measurementLine } }));
  for (const operations of [['work', 'work'], ['write'], []])
    refused(json({ ...document, security: { providerData: [{ ...release, operations }] } }));
  refused(json({ ...document, security: { providerData: [release, release] } }));
  refused(json({ ...document, work: { ...document.work, extra: 0 } }));
  refused(json({ ...document, work: { roles: ['primary'] } }), 'invalid_reference');
  refused(json({ ...document, router: {} }), 'invalid_reference');
});

test('claim 8: exact version and work limits survive decimal notation without rounding', () => {
  const text = (version: string, limit: string) =>
    `{"schemaVersion":${version},"work":{"timeoutMs":${limit},"maxConcurrentTurns":${limit}}}`;
  assert.deepEqual(parseConfig(text('70e-1', '256.0')), {
    schemaVersion: 7,
    work: { timeoutMs: 256, maxConcurrentTurns: 256 },
  });
  refused(text('7.00000000000000001', '1'));
  refused(text('7', '1.00000000000000001'));
  refused(text('7', '256.00000000000000001'));
  refused('{"schemaVersion":7,"work":{"roles":[],"roles":[]}}');
});

test('work accepts all 256 assignment keys exactly once', () => {
  const roles = Array.from({ length: 256 }, (_, i) => 'role-' + i);
  const layer = {
    schemaVersion: 7,
    router: { assignments: roles.map((role) => ({ ...assignment, role })) },
    work: { roles },
  };
  assert.deepEqual(parseConfig(json(layer)), layer);
  refused(json({ ...layer, work: { roles: [...roles, 'other'] } }));
  refused(json({ ...layer, work: { roles: ['role-0', 'role-0'] } }));
});

test('feature guards include later versions even before their schemas exist', () => {
  for (const [index, guard] of [
    fromVersion2,
    fromVersion3,
    fromVersion4,
    fromVersion5,
    fromVersion6,
    fromVersion7,
    fromVersion8,
    fromVersion9,
    fromVersion10,
  ].entries()) {
    const first = index + 2;
    for (const schemaVersion of [first - 1, first, 7, 8, 9, 10, 11]) {
      assert.equal(guard({ schemaVersion }), schemaVersion >= first, guard.name);
    }
  }
});
