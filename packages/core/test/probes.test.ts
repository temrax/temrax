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
    probe('unqualified', '2.0', true),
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
  const reports = await runEnvironmentProbes(
    probes,
    [{ client: 'toy-client', version: '1.0' }],
    () => {
      trace.push('clock:' + time);
      return time++;
    },
  );
  return { trace, reports };
}

test('every observed client runs in order regardless of matrix membership', async () => {
  const { trace, reports } = await replay();
  assert.deepEqual(
    reports.map(({ id, status, reason, version, qualified, startedAt, endedAt }) => [
      id,
      status,
      reason,
      version,
      qualified,
      startedAt,
      endedAt,
    ]),
    [
      ['valid', 'passed', null, '1.0', true, 100, 101],
      ['unqualified', 'passed', null, '2.0', false, 102, 103],
      ['failed', 'blocked', 'probe_failed', '2.0', false, 104, 105],
      ['exception', 'blocked', 'probe_exception', '1.0', true, 106, 107],
      ['unobserved', 'blocked', 'version_observation_failed', null, null, 108, 109],
      ['later-valid', 'passed', null, '1.0', true, 110, 111],
    ],
  );
  assert.deepEqual(trace.slice(0, 8), [
    'clock:100',
    'observe:valid',
    'run:valid',
    'clock:101',
    'clock:102',
    'observe:unqualified',
    'run:unqualified',
    'clock:103',
  ]);
  assert.ok(!trace.includes('run:unobserved'));
  assert.ok(!JSON.stringify(reports).includes('machine-specific'));
});

test('fixed inputs replay byte-for-byte without filesystem, process, network or model calls', async () => {
  assert.equal(JSON.stringify(await replay()), JSON.stringify(await replay()));
});

test('capability qualification compares both client and version without normalization', async () => {
  let calls = 0;
  const probe: EnvironmentProbe = {
    id: 'check',
    context: 'routing',
    client: 'toy-client',
    observeVersion: async () => '1.0',
    run: async () => {
      calls++;
      return true;
    },
  };
  for (const capability of [
    { client: 'different', version: '1.0' },
    { client: 'toy-client', version: '1.0.0' },
  ]) {
    assert.equal((await runEnvironmentProbes([probe], [capability], () => 0))[0]?.qualified, false);
  }
  assert.equal(calls, 2);
});
