// REQ-TEAM-001, -002 and -006. Expected values from the operating modes decision and the table in
// docs/design/operating-presets.md. The router's personal-host oracle covers actual dispatch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';

const stage = (value: string, component = 'queue-gate') => ({
  component,
  stage: value,
  date: '2026-01-01',
  evidence: 'check',
  decision: 'decision',
});
const required = stage('required');
const team = {
  operation: { mode: 'team' },
  delivery: { stages: [required] },
  mergeGovernance: { approvers: ['example-owner'] },
};
const read = (fields: object, override?: object) =>
  resolveConfig({
    project: JSON.stringify({ schemaVersion: 7, ...fields }),
    override: override && JSON.stringify({ schemaVersion: 7, ...override }),
  });

test('the two modes resolve every switch without a project supplying the defaults', () => {
  for (const [fields, mode, level, stages, destination, approvers] of [
    [{}, 'single-user', 'observing', undefined, 'file', []],
    [team, 'team', 'required', [required], 'git-ref', ['example-owner']],
  ] as const) {
    const config = read(fields);
    assert.equal(config.schemaVersion, 7);
    assert.equal(config.operation.mode, mode);
    assert.equal(config.evidence.verify.effectLevel, level);
    assert.equal(config.mergeGovernance.verdict.effectLevel, level);
    assert.equal(config.mergeGovernance.gate.effectLevel, level);
    assert.deepEqual(config.delivery?.stages, stages);
    assert.deepEqual(config.mergeGovernance.approvers, approvers);
    const { load, lanes, exclusive } = config.execution.slots;
    assert.deepEqual([load, lanes, exclusive], [2, 1, true]);
    assert.equal(config.observation.destination, destination);
    assert.deepEqual(config.credentials.names, []);
    assert.equal(config.router.route, 'api-first');
  }
});

const local = stage('required', 'gate');
const observing = stage('observing');
const governance = team.mergeGovernance;
const rows = [
  ['no stage plan', { delivery: undefined }, 'team_queue_gate_required', 'effective'],
  ['only a required local gate', { delivery: { stages: [local] } }, 'team_queue_gate_required'],
  ['observing server', { delivery: { stages: [observing] } }, 'team_queue_gate_required'],
  [
    'suspended after required',
    { delivery: { stages: [required, stage('suspended'), local] } },
    'team_queue_gate_required',
  ],
  ['no accounts', { mergeGovernance: {} }, 'team_approvers_required', 'effective'],
  ['empty accounts', { mergeGovernance: { approvers: [] } }, 'team_approvers_required'],
  [
    'observing gate',
    { mergeGovernance: { ...governance, gate: { effectLevel: 'observing' } } },
    'invalid_document',
  ],
  [
    'observing verdict',
    { mergeGovernance: { ...governance, verdict: { effectLevel: 'observing' } } },
    'invalid_document',
  ],
  ['observing plan', { evidence: { verify: { effectLevel: 'observing' } } }, 'invalid_document'],
  ['too many lanes', { execution: { slots: { load: 2, lanes: 3 } } }, 'invalid_document'],
  ['file register', { operation: { mode: 'team', register: 'file' } }, 'invalid_document'],
] as const;

for (const [name, changes, code, layer = 'project'] of rows)
  test(`team refuses ${name}`, () => {
    assert.throws(
      () => read({ ...team, ...changes }),
      (error) => error instanceof ConfigRefusal && error.code === code && error.layer === layer,
    );
  });

test('protected project choices survive a personal route override', () => {
  const credentials = { names: [{ provider: 'toy', name: 'TEMRAX_TOY_TOKEN' }] };
  const project = {
    ...team,
    delivery: { stages: [observing, required, stage('observing', 'gate')] },
    execution: { slots: { load: 3, lanes: 3 } },
    observation: { destination: 'file' },
    credentials,
  };
  const config = read(project, { router: { route: 'subscription-only' } });
  assert.equal(config.schemaVersion, 7);
  assert.deepEqual(config.delivery, project.delivery);
  assert.equal(config.execution.slots.lanes, 3);
  assert.equal(config.observation.destination, 'file');
  assert.deepEqual(config.credentials, credentials);
  assert.equal(config.router.route, 'subscription-only');
  for (const override of [
    { operation: { mode: 'single-user' } },
    { delivery: { stages: [observing] } },
    { mergeGovernance: { approvers: ['other'] } },
    { observation: project.observation },
    { credentials },
  ])
    assert.throws(() => read(team, override), {
      code: 'protected_override',
      layer: 'override',
    });
});
