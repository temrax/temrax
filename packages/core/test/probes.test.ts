import assert from 'node:assert/strict';
import test from 'node:test';
import { runEnvironmentProbes } from '../src/index.ts';
import type { EnvironmentProbe } from '../src/index.ts';

async function replay() {
  const trace: string[] = [];
  let time = 100;
  const probe = (id: string, version: string, result: boolean) => ({
    id,
    context: 'routing',
    client: 'toy-client',
    observeVersion: async () => {
      trace.push('observe:' + id);
      return version;
    },
    run: async () => {
      trace.push('run:' + id);
      return result;
    },
  });
  const probes: EnvironmentProbe[] = [
    probe('valid', '1.0', true),
    probe('new-version', '2.0', true),
    probe('failed', '2.0', false),
    {
      ...probe('exception', '1.0', true),
      run: async () => {
        throw new Error('machine-specific detail');
      },
    },
    {
      ...probe('unobserved', '1.0', true),
      observeVersion: async () => {
        throw new Error('machine-specific detail');
      },
    },
    probe('later-valid', '1.0', true),
  ];
  const reports = await runEnvironmentProbes(probes, () => {
    trace.push('clock:' + time);
    return time++;
  });
  return { trace, reports };
}

test('the outcome follows the probe and the report retains the observed version', async () => {
  const { trace, reports } = await replay();
  assert.deepEqual(
    reports.map(({ id, status, reason, version, startedAt, endedAt }) => [
      id,
      status,
      reason,
      version,
      startedAt,
      endedAt,
    ]),
    [
      ['valid', 'passed', null, '1.0', 100, 101],
      ['new-version', 'passed', null, '2.0', 102, 103],
      ['failed', 'blocked', 'probe_failed', '2.0', 104, 105],
      ['exception', 'blocked', 'probe_exception', '1.0', 106, 107],
      ['unobserved', 'blocked', 'version_observation_failed', null, 108, 109],
      ['later-valid', 'passed', null, '1.0', 110, 111],
    ],
  );
  assert.deepEqual(trace.slice(0, 8), [
    'clock:100',
    'observe:valid',
    'run:valid',
    'clock:101',
    'clock:102',
    'observe:new-version',
    'run:new-version',
    'clock:103',
  ]);
  assert.ok(!trace.includes('run:unobserved'));
  assert.ok(!JSON.stringify(reports).includes('machine-specific'));
});

test('fixed inputs replay byte-for-byte without filesystem, process, network or model calls', async () => {
  assert.equal(JSON.stringify(await replay()), JSON.stringify(await replay()));
});
