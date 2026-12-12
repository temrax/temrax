// Configuration version 6 in the loader: every section of version 5 means the same (operation,
// review, merge governance, evidence, execution, the team preset), and the release reaches the
// effective configuration from the project layer only. Its twin: version 4 keeps the defaults.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConfigRefusal,
  fromVersion5,
  fromVersion6,
  mergeGovernanceSettings,
  operationSettings,
  resolveConfig,
  reviewSettings,
} from '../src/config.ts';
import { evidenceSettings } from '../src/evidence.ts';
import { verifyExecutionSettings } from '../src/execution.ts';
import teamProject from './fixtures/team-project.json' with { type: 'json' };

const release = {
  provider: 'openai',
  operations: ['review'],
  sides: ['base', 'candidate'],
  attachments: false,
};
const sections = {
  operation: { mode: 'single-user' },
  review: { familyMode: 'single-family', rounds: 3 },
  mergeGovernance: { approvers: ['Owner-One'], gate: { effectLevel: 'required' } },
  evidence: { verify: { stateDir: 'example-verify' } },
};
const project = (version: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: version, ...sections, ...extra });

test('version 6 keeps every section of version 5; its release reaches the effective configuration', () => {
  const five = resolveConfig({ project: project(5) });
  const six = resolveConfig({
    project: project(6, { security: { providerData: [release] } }),
  });
  assert.ok(fromVersion5(six) && fromVersion6(six));
  for (const read of [operationSettings, reviewSettings, mergeGovernanceSettings, evidenceSettings])
    assert.deepEqual(read(six), read(five), read.name);
  assert.deepEqual(verifyExecutionSettings(six), verifyExecutionSettings(five));
  assert.deepEqual(fromVersion6(six) ? six.security.providerData : null, [release]);
  // Twin: version 4 has none of the version-5 sections and keeps their defaults.
  const four = resolveConfig({ project: JSON.stringify({ schemaVersion: 4 }) });
  assert.ok(!fromVersion5(four));
  assert.deepEqual(reviewSettings(four), reviewSettings(resolveConfig({})));
});

test('the team preset applies to version 6 as to version 5', () => {
  const team = (version: number) =>
    mergeGovernanceSettings(
      resolveConfig({
        project: JSON.stringify({ schemaVersion: version, ...teamProject }),
      }),
    );
  assert.deepEqual(team(6), team(5));
  assert.equal(team(6).gate.effectLevel, 'required');
});

test('the per-run override cannot set the release; the project layer can', () => {
  assert.throws(
    () =>
      resolveConfig({
        project: project(6),
        override: JSON.stringify({ schemaVersion: 6, security: { providerData: [release] } }),
      }),
    (error) => error instanceof ConfigRefusal && error.layer === 'override',
  );
  const twin = resolveConfig({ project: project(6, { security: { providerData: [release] } }) });
  assert.ok(fromVersion6(twin) && twin.security.providerData?.length === 1);
});
