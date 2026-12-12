import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  ConfigRefusal,
  fromVersion5,
  fromVersion6,
  fromVersion7,
  loadConfig,
  resolveConfig,
  workSettings,
} from '@temrax/core/config';
import teamProject from './fixtures/team-project.json' with { type: 'json' };

const model = {
  id: 'profile',
  provider: 'toy',
  family: 'example',
  model: 'sample',
  effort: 'high',
};
const assignment = { role: 'build', profiles: ['profile'] };
const release = {
  provider: 'toy',
  operations: ['work'],
  sides: ['candidate'],
  attachments: false,
};
const project = {
  schemaVersion: 7,
  models: [model],
  router: { assignments: [assignment], timeoutMs: 4000 },
  security: { providerData: [release] },
  ...teamProject,
  work: { roles: ['build'], maxConcurrentTurns: 3 },
  observation: { measurementLine: true },
};
const json = JSON.stringify;

test('loadConfig preserves work, the release, the switch and inherited sections across a route override', async () => {
  const source = { kind: 'installation', directory: resolve('.') } as const;
  const config = await loadConfig(
    { source, override: json({ schemaVersion: 1, router: { route: 'subscription-only' } }) },
    {
      read: async (requested) => {
        assert.deepEqual(requested, source);
        return json(project);
      },
    },
  );
  assert.ok(fromVersion5(config) && fromVersion6(config) && fromVersion7(config));
  assert.deepEqual(config.security.providerData, [release]);
  assert.equal(config.router.route, 'subscription-only');
  assert.equal(config.router.timeoutMs, 4000);
  assert.deepEqual(workSettings(config), {
    roles: ['build'],
    timeoutMs: 3600000,
    maxConcurrentTurns: 3,
  });
  assert.equal(config.observation.measurementLine, true);
  assert.equal(config.mergeGovernance.gate.effectLevel, 'required');
  assert.equal(config.mergeGovernance.verdict.effectLevel, 'required');
  assert.equal(config.evidence.verify.effectLevel, 'required');
  assert.equal(config.evidence.git.contractRef, 'refs/temrax/contracts');
});

test('only the project sets work, its release and the measurement line', () => {
  for (const field of [
    { work: project.work, router: project.router },
    { work: { timeoutMs: 1 } },
    { observation: project.observation },
    { security: project.security },
  ]) {
    assert.throws(
      () =>
        resolveConfig({ project: json(project), override: json({ schemaVersion: 7, ...field }) }),
      (error) =>
        error instanceof ConfigRefusal &&
        error.code === 'protected_override' &&
        error.layer === 'override',
    );
  }
});

test('a role must have an assignment before and after merging the layers', () => {
  const withAssignments = json({ schemaVersion: 1, router: project.router });
  const withoutAssignments = json({ schemaVersion: 1, router: { assignments: [] } });
  for (const [router, override, layer] of [
    [{}, withAssignments, 'project'],
    [project.router, withoutAssignments, 'effective'],
  ] as const) {
    assert.throws(
      () => resolveConfig({ project: json({ ...project, router }), override }),
      (error) =>
        error instanceof ConfigRefusal &&
        error.code === 'invalid_reference' &&
        error.layer === layer,
    );
  }
  assert.deepEqual(
    workSettings(resolveConfig({ project: json(project), override: withAssignments })).roles,
    ['build'],
  );
});

test('no older project gains work settings or a measurement switch, even with a version 7 override', () => {
  for (const schemaVersion of [1, 2, 3, 4, 5, 6]) {
    const config = resolveConfig({
      project: json({ schemaVersion }),
      override: json({ schemaVersion: 7, router: { timeoutMs: 123 } }),
    });
    assert.equal(config.schemaVersion, schemaVersion);
    assert.equal(config.router.timeoutMs, 123);
    assert.ok(!('work' in config));
    assert.ok(!('observation' in config && 'measurementLine' in config.observation));
    assert.deepEqual(workSettings(config).roles, []);
  }
});

test('a version 6 project carried into version 7 gains only the two new defaults', () => {
  const previous = {
    router: project.router,
    models: project.models,
    ...teamProject,
    security: { providerData: [{ ...release, operations: ['review'] }] },
    observation: { namespace: 'example', paths: 'shorten' },
  };
  const six = resolveConfig({ project: json({ ...previous, schemaVersion: 6 }) });
  assert.ok(fromVersion6(six));
  const seven = resolveConfig({ project: json({ ...previous, schemaVersion: 7 }) });
  assert.deepEqual(seven, {
    ...six,
    schemaVersion: 7,
    work: { roles: [], timeoutMs: 3600000, maxConcurrentTurns: 1 },
    observation: { ...six.observation, measurementLine: false },
  });
});
