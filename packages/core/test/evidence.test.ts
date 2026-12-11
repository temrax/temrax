import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { evidenceDefaults, evidenceSettings } from '@temrax/core/evidence';
import { executionDefaults, executionSettings } from '@temrax/core/execution';
import { observationDefaults, observationSettings } from '@temrax/core/observation';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionTwo = read('../../schema/test/fixtures/config-v2/observation.json');
const versionThree = read('../../schema/test/fixtures/config-v3/execution.json');
const versionFour = read('../../schema/test/fixtures/config-v4/evidence.json');
const json = JSON.stringify;
function isRefusal(code: string, layer?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal &&
    error.code === code &&
    (layer === undefined || error.layer === layer);
}

test("T3: this repository's own configuration is version 5 or later since pin-8, with the verify values of pin-6", () => {
  const text = read('../../../temrax.config.json');
  // Version 5 or later: the file moves on (version 6 with the data release), the sections stay.
  const version = parseConfig(text).schemaVersion;
  assert.ok(version >= 5, `version ${version}`);
  const effective = resolveConfig({ project: text });
  assert.equal(effective.schemaVersion, version);
  // Verify observes, in a slot folder of its own and with the two check kinds this repository can
  // pass; the contract store is named explicitly (version 5 and later); every other value is the default.
  assert.deepEqual(evidenceSettings(effective), {
    ...evidenceDefaults,
    verify: { ...evidenceDefaults.verify, effectLevel: 'observing', stateDir: 'verify' },
    git: { ...evidenceDefaults.git, contractRef: 'refs/temrax/contracts' },
    stack: { adapter: 'node', checks: ['typecheck', 'format'] },
  });
  // The execution settings are the ones of version 3, unchanged.
  assert.deepEqual(executionSettings(effective), {
    slots: {
      ...executionDefaults.slots,
      load: 1,
      acquisitionDeadlineMs: 3600000,
      stateDir: 'pinned-review',
    },
    resources: [],
  });
});

test('T2: version 1 to 3 projects resolve exactly as before, without evidence', () => {
  for (const [project, keys] of [
    [versionOne, ['credentials', 'models', 'router', 'schemaVersion', 'security']],
    [versionTwo, ['credentials', 'models', 'observation', 'router', 'schemaVersion', 'security']],
    [
      versionThree,
      ['credentials', 'execution', 'models', 'observation', 'router', 'schemaVersion', 'security'],
    ],
  ] as const) {
    const effective = resolveConfig({ project });
    assert.deepEqual(Object.keys(effective).sort(), keys);
    assert.equal(evidenceSettings(effective), evidenceDefaults);
  }
  assert.equal(evidenceSettings(resolveConfig()), evidenceDefaults);
  // The version-3 example resolves to its own execution settings, unchanged by version 4.
  assert.deepEqual(
    executionSettings(resolveConfig({ project: versionThree })),
    JSON.parse(versionThree).execution,
  );
});

test('a version-4 project fills observation, execution and evidence defaults below its values', () => {
  const effective = resolveConfig({ project: '{"schemaVersion":4}' });
  assert.equal(effective.schemaVersion, 4);
  assert.deepEqual(evidenceSettings(effective), evidenceDefaults);
  assert.deepEqual(executionSettings(effective), executionDefaults);
  assert.deepEqual(observationSettings(effective), observationDefaults);
  const partial = resolveConfig({
    project: json({ schemaVersion: 4, evidence: { verify: { unknown: 'block' }, stack: {} } }),
  });
  assert.deepEqual(evidenceSettings(partial), {
    ...evidenceDefaults,
    verify: { ...evidenceDefaults.verify, unknown: 'block' },
  });
  const full = resolveConfig({ project: versionFour });
  assert.deepEqual(evidenceSettings(full), JSON.parse(versionFour).evidence);
  assert.deepEqual(executionSettings(full), JSON.parse(versionFour).execution);
  assert.deepEqual(observationSettings(full), JSON.parse(versionFour).observation);
  // The defaults handed out are never the caller's to change.
  assert.ok(Object.isFrozen(evidenceDefaults.git));
});

test('claim 8: overrides cannot touch evidence, and a version-1 override still works on version 4', () => {
  for (const override of [
    '{"schemaVersion":4,"evidence":{}}',
    '{"schemaVersion":4,"evidence":{"verify":{"unknown":"block"}}}',
    '{"schemaVersion":4,"execution":{}}',
  ])
    assert.throws(
      () => resolveConfig({ project: versionFour, override }),
      isRefusal('protected_override', 'override'),
      override,
    );
  for (const override of [
    '{"schemaVersion":1,"router":{"maxBudgetUsd":1}}',
    '{"schemaVersion":4,"router":{"maxBudgetUsd":1}}',
  ]) {
    const effective = resolveConfig({ project: versionFour, override });
    assert.equal(effective.schemaVersion, 4);
    assert.equal(effective.router.maxBudgetUsd, 1);
    assert.deepEqual(evidenceSettings(effective), JSON.parse(versionFour).evidence);
  }
  // A version-4 override on a version-1 project keeps version 1 and adds no section.
  const one = resolveConfig({ project: versionOne, override: '{"schemaVersion":4}' });
  assert.equal(one.schemaVersion, 1);
  assert.equal(Object.hasOwn(one, 'evidence'), false);
  assert.throws(
    () => resolveConfig({ project: versionFour, override: '{"schemaVersion":8}' }),
    isRefusal('unsupported_version', 'override'),
  );
  assert.throws(
    () => resolveConfig({ project: '{"schemaVersion":8}' }),
    isRefusal('unsupported_version', 'project'),
  );
});

test('claim 8: the effective result refuses refs that meet the observation namespace', () => {
  const refusals = [
    { observation: { namespace: 'approvals' } },
    { observation: { namespace: 'marker' } },
    { evidence: { git: { approvalRef: 'refs/temrax/observation/approvals' } } },
    { evidence: { git: { markerRef: 'refs/temrax' } } },
    { evidence: { git: { markerRef: 'refs/temrax/approvals' } } },
    { evidence: { git: { approvalRef: 'refs/temrax/marker/x' } } },
  ];
  for (const sections of refusals)
    assert.throws(
      () => resolveConfig({ project: json({ schemaVersion: 4, ...sections }) }),
      isRefusal('invalid_document', 'effective'),
      json(sections),
    );
  for (const sections of [
    { observation: { namespace: 'approvals-obs' } },
    { evidence: { git: { approvalRef: 'refs/toy/approvals' } } },
    { evidence: { git: { markerRef: 'refs/temrax/observation-marker' } } },
  ])
    assert.doesNotThrow(() => resolveConfig({ project: json({ schemaVersion: 4, ...sections }) }));
  // A version 2 or 3 project may still name any observation namespace: it reads as before, but
  // evidence refuses default refs that would lie in it.
  for (const version of [2, 3])
    for (const namespace of ['approvals', 'marker']) {
      const project = json({ schemaVersion: version, observation: { namespace } });
      const effective = resolveConfig({ project });
      assert.equal(effective.schemaVersion, version);
      assert.throws(() => evidenceSettings(effective), isRefusal('invalid_reference', 'effective'));
      const twin = resolveConfig({
        project: json({ schemaVersion: version, observation: { namespace: namespace + '-obs' } }),
      });
      assert.equal(evidenceSettings(twin), evidenceDefaults);
    }
});
