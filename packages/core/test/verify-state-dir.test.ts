// The slot state folder of verify runs (`evidence.verify.stateDir`, configuration version 4): read
// only from the resolved configuration, by the name rule of `execution.slots.stateDir`, with every
// other slot parameter of `execution.slots`. Absent, and in versions 1 to 3, verify runs share
// `execution.slots.stateDir`, so no existing configuration changes meaning. Every name is invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import {
  executionSettings,
  slotStateLocation,
  verifyExecutionSettings,
} from '@temrax/core/execution';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionTwo = read('../../schema/test/fixtures/config-v2/observation.json');
const versionThree = read('../../schema/test/fixtures/config-v3/execution.json');
const versionFour = read('../../schema/test/fixtures/config-v4/evidence.json');
const json = JSON.stringify;
const slots = { load: 1, acquisitionDeadlineMs: 5000, stateDir: 'toy-reviews' };

test('without the field verify runs share the execution folder, in every version', () => {
  for (const project of [
    undefined,
    versionOne,
    versionTwo,
    versionThree,
    '{"schemaVersion":4}',
    json({ schemaVersion: 3, execution: { slots } }),
    json({ schemaVersion: 4, execution: { slots } }),
    json({ schemaVersion: 4, execution: { slots }, evidence: { verify: { unknown: 'block' } } }),
  ]) {
    const config = resolveConfig(project === undefined ? {} : { project });
    // The same settings object: nothing of the execution section changes meaning.
    assert.equal(verifyExecutionSettings(config), executionSettings(config), project);
  }
});

test('with the field verify runs take only the folder; every other slot parameter stays', () => {
  const config = resolveConfig({
    project: json({
      schemaVersion: 4,
      execution: { slots, resources: [{ name: 'toy-none', provider: 'none' }] },
      evidence: { verify: { stateDir: 'toy-verify' } },
    }),
  });
  const shared = executionSettings(config);
  const own = verifyExecutionSettings(config);
  assert.deepEqual(own, { ...shared, slots: { ...shared.slots, stateDir: 'toy-verify' } });
  // The shared section itself is unchanged: other holders keep their folder.
  assert.equal(shared.slots.stateDir, 'toy-reviews');
  assert.ok(Object.isFrozen(own) && Object.isFrozen(own.slots));
  const root = join('toy-root', 'state');
  assert.notEqual(
    slotStateLocation(root, own.slots.stateDir),
    slotStateLocation(root, shared.slots.stateDir),
  );
  assert.equal(slotStateLocation(root, own.slots.stateDir), join(root, 'execution', 'toy-verify'));
  // The full example names both folders.
  const full = resolveConfig({ project: versionFour });
  assert.deepEqual(
    [verifyExecutionSettings(full).slots.stateDir, executionSettings(full).slots.stateDir],
    ['toy-verify', 'toy-pool'],
  );
  // The field may name the shared folder: then verify shares it, as without the field.
  const same = resolveConfig({
    project: json({
      schemaVersion: 4,
      execution: { slots },
      evidence: { verify: { stateDir: 'toy-reviews' } },
    }),
  });
  assert.deepEqual(verifyExecutionSettings(same), executionSettings(same));
});

test('claim 8: an invalid folder or an override refuses; the valid twin resolves', () => {
  const refusedAs = (code: string, layer: string) => (error: unknown) =>
    error instanceof ConfigRefusal && error.code === code && error.layer === layer;
  for (const stateDir of ['', '../toy', 'toy/verify', 'Toy', 'nul', 'C:/toy', 1, null]) {
    const project = json({ schemaVersion: 4, evidence: { verify: { stateDir } } });
    assert.throws(() => resolveConfig({ project }), refusedAs('invalid_document', 'project'));
  }
  // Versions 1 to 3 have no evidence section to carry the field.
  for (const version of [1, 2, 3]) {
    const project = json({ schemaVersion: version, evidence: { verify: { stateDir: 'toy' } } });
    assert.throws(() => resolveConfig({ project }), refusedAs('invalid_document', 'project'));
  }
  // An unknown version that carries the field is refused as unknown.
  assert.throws(
    () =>
      resolveConfig({
        project: json({ schemaVersion: 11, evidence: { verify: { stateDir: 'toy' } } }),
      }),
    refusedAs('unsupported_version', 'project'),
  );
  // An override cannot move verify's folder.
  assert.throws(
    () =>
      resolveConfig({
        project: '{"schemaVersion":4}',
        override: json({ schemaVersion: 4, evidence: { verify: { stateDir: 'toy' } } }),
      }),
    refusedAs('protected_override', 'override'),
  );
  const valid = resolveConfig({
    project: json({ schemaVersion: 4, evidence: { verify: { stateDir: 'toy' } } }),
  });
  assert.equal(verifyExecutionSettings(valid).slots.stateDir, 'toy');
});
