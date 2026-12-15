import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import type { Check } from '../src/doctor.ts';
import { doctorOutcome } from '../src/doctor-environment.ts';
import { EXIT } from '../src/outcome.ts';

const passed = (id: string, detail = {}): Check => ({ id, status: 'passed', reason: null, detail });

test('a new client version is reported as observed when the capability passes', async () => {
  for (const version of ['codex-cli 2.0', 'codex-cli next']) {
    const check = passed('client.codex', { version });
    const result = await doctorOutcome([check], []);
    assert.equal(result.exit, EXIT.passed);
    assert.deepEqual(result.environmentProbes, [
      {
        id: check.id,
        context: 'routing',
        status: 'passed',
        reason: null,
        client: 'codex-cli',
        version,
      },
    ]);
  }
});

test('a failed context keeps its reason and later probes still report', async () => {
  const checks: Check[] = [
    { id: 'native.launcher', status: 'blocked', reason: 'probe_failed', detail: {} },
    { id: 'client.codex', status: 'not_run', reason: 'launcher_unqualified', detail: {} },
    passed('review.roles'),
  ];
  const config = resolveConfig({ project: '{"schemaVersion":7}' });
  const result = await doctorOutcome(checks, [config]);
  assert.equal(result.exit, EXIT.domainBlocked);
  assert.deepEqual(
    result.environmentProbes.map(({ context, status, reason }) => [context, status, reason]),
    [
      ['execution', 'failed', 'probe_failed'],
      ['routing', 'failed', 'launcher_unqualified'],
      ['review', 'passed', null],
      ['observation', 'passed', null],
      ['evidence', 'passed', null],
    ],
  );
});
