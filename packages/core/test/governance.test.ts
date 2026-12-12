// Configuration version 5 through the layer seam: complete operation, review and merge governance
// sections, the team preset below the project, the team refusal in the effective result, and the
// new fields never from a per-run override (REQ-REVIEW-003, -009, -014; REQ-GATE-005; REQ-TEAM-001,
// -006). Versions 1 to 4 read as before and get the defaults from the accessors.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ConfigRefusal,
  contractRefDefault,
  mergeGovernanceDefaults,
  mergeGovernanceSettings,
  operationDefaults,
  operationSettings,
  resolveConfig,
  reviewDefaults,
  reviewSettings,
  teamPreset,
} from '@temrax/core/config';
import { evidenceDefaults, evidenceSettings } from '@temrax/core/evidence';
import { verifyExecutionSettings } from '@temrax/core/execution';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionTwo = read('../../schema/test/fixtures/config-v2/observation.json');
const versionThree = read('../../schema/test/fixtures/config-v3/execution.json');
const versionFour = read('../../schema/test/fixtures/config-v4/evidence.json');
const versionFive = read('../../schema/test/fixtures/config-v5/governance.json');
const json = JSON.stringify;
const five = (fields: Record<string, unknown>) => json({ schemaVersion: 5, ...fields });
function isRefusal(code: string, layer?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal &&
    error.code === code &&
    (layer === undefined || error.layer === layer);
}

test('a bare version-5 project gets every section complete, single-user and observing', () => {
  const effective = resolveConfig({ project: '{"schemaVersion":5}' });
  assert.equal(effective.schemaVersion, 5);
  assert.deepEqual(operationSettings(effective), operationDefaults);
  assert.deepEqual(reviewSettings(effective), reviewDefaults);
  assert.deepEqual(mergeGovernanceSettings(effective), mergeGovernanceDefaults);
  assert.deepEqual(evidenceSettings(effective), {
    ...evidenceDefaults,
    git: { ...evidenceDefaults.git, contractRef: contractRefDefault },
  });
});

test('load cases: versions 1 to 7 read, with governance from version 5', () => {
  for (const [project, version] of [
    [versionOne, 1],
    [versionTwo, 2],
    [versionThree, 3],
    [versionFour, 4],
    [versionFive, 5],
    ['{"schemaVersion":6}', 6],
    ['{"schemaVersion":7}', 7],
  ] as const) {
    const effective = resolveConfig({ project });
    assert.equal(effective.schemaVersion, version);
    for (const section of ['operation', 'review', 'mergeGovernance'])
      assert.equal(Object.hasOwn(effective, section), version >= 5, `${version} ${section}`);
    if (version < 5) {
      // The accessors give the defaults: single-user, no family policy, observing levels.
      assert.equal(operationSettings(effective), operationDefaults);
      assert.equal(reviewSettings(effective), reviewDefaults);
      assert.equal(mergeGovernanceSettings(effective), mergeGovernanceDefaults);
    }
    assert.equal(Object.hasOwn(evidenceSettings(effective).git, 'contractRef'), version >= 5);
  }
  // The project's own fields win over every default; arrays are replaced.
  const effective = resolveConfig({ project: versionFive });
  const layer = JSON.parse(versionFive);
  assert.deepEqual(reviewSettings(effective), layer.review);
  assert.deepEqual(mergeGovernanceSettings(effective), layer.mergeGovernance);
  assert.equal(evidenceSettings(effective).git.contractRef, 'refs/toy/contracts');
  assert.equal(verifyExecutionSettings(effective).slots.stateDir, 'toy-verify');
});

test('REQ-TEAM-001: the team preset sets the gate, the verdict and the plan to required', () => {
  assert.deepEqual(teamPreset, {
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
  });
  const team = resolveConfig({ project: five({ operation: { mode: 'team' } }) });
  assert.equal(operationSettings(team).mode, 'team');
  assert.equal(mergeGovernanceSettings(team).gate.effectLevel, 'required');
  assert.equal(mergeGovernanceSettings(team).verdict.effectLevel, 'required');
  assert.equal(evidenceSettings(team).verify.effectLevel, 'required');
  // The preset changes nothing else.
  assert.deepEqual(mergeGovernanceSettings(team).approvers, []);
  assert.deepEqual(reviewSettings(team), reviewDefaults);
  // Single-user keeps every level observing.
  const single = resolveConfig({ project: five({ operation: { mode: 'single-user' } }) });
  assert.equal(mergeGovernanceSettings(single).gate.effectLevel, 'observing');
  assert.equal(mergeGovernanceSettings(single).verdict.effectLevel, 'observing');
  assert.equal(evidenceSettings(single).verify.effectLevel, 'observing');
});

test('REQ-TEAM-006: a team project never runs with an observing gate, verdict or plan', () => {
  for (const levels of [
    { mergeGovernance: { gate: { effectLevel: 'observing' } } },
    { mergeGovernance: { verdict: { effectLevel: 'observing' } } },
    { evidence: { verify: { effectLevel: 'observing' } } },
  ]) {
    assert.throws(
      () => resolveConfig({ project: five({ operation: { mode: 'team' }, ...levels }) }),
      isRefusal('invalid_document', 'project'),
    );
    // The same levels in single-user mode are the defaults.
    assert.doesNotThrow(() =>
      resolveConfig({ project: five({ operation: { mode: 'single-user' }, ...levels }) }),
    );
  }
  assert.doesNotThrow(() =>
    resolveConfig({
      project: five({
        operation: { mode: 'team' },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }),
    }),
  );
});

test('claim 8: review, merge governance and operation come from the base, never from an override', () => {
  for (const override of [
    { schemaVersion: 5, review: { acceptNonStrict: true } },
    { schemaVersion: 5, review: { familyMode: 'single-family' } },
    { schemaVersion: 5, review: { required: [] } },
    { schemaVersion: 5, mergeGovernance: { approvers: ['toy-intruder'] } },
    { schemaVersion: 5, mergeGovernance: { gate: { effectLevel: 'observing' } } },
    { schemaVersion: 5, operation: { mode: 'single-user' } },
    { schemaVersion: 5, evidence: { git: { contractRef: 'refs/toy/other' } } },
    { schemaVersion: 5, review: {} },
  ])
    assert.throws(
      () => resolveConfig({ project: versionFive, override: json(override) }),
      isRefusal('protected_override', 'override'),
      json(override),
    );
  // A router override of any version still works beside a version-5 project.
  const effective = resolveConfig({
    project: versionFive,
    override: json({ schemaVersion: 1, router: { maxBudgetUsd: 1 } }),
  });
  assert.equal(effective.router.maxBudgetUsd, 1);
  assert.equal(reviewSettings(effective).acceptNonStrict, false);
  const confined = resolveConfig({
    project: versionFive,
    override: json({ schemaVersion: 5, router: { readConfinement: 'non-strict' } }),
  });
  assert.equal(confined.router.readConfinement, 'non-strict');
  // Only the project layer sets the single-family switch and non-strict acceptance.
  const explicit = resolveConfig({
    project: five({ review: { familyMode: 'single-family', acceptNonStrict: true } }),
  });
  assert.equal(reviewSettings(explicit).familyMode, 'single-family');
  assert.equal(reviewSettings(explicit).acceptNonStrict, true);
});

test('claim 8: the effective result checks the contract ref against the observation namespace', () => {
  // A project naming the namespace `contracts` meets the default contract ref only in the result.
  assert.throws(
    () => resolveConfig({ project: five({ observation: { namespace: 'contracts' } }) }),
    isRefusal('invalid_document', 'effective'),
  );
  assert.doesNotThrow(() =>
    resolveConfig({
      project: five({
        observation: { namespace: 'contracts' },
        evidence: { git: { contractRef: 'refs/toy/contracts' } },
      }),
    }),
  );
  // Version 4 has no contract ref, so the same namespace reads there.
  assert.doesNotThrow(() =>
    resolveConfig({ project: json({ schemaVersion: 4, observation: { namespace: 'contracts' } }) }),
  );
});
