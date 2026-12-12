import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import type { Check } from '../src/doctor.ts';
import { doctorOutcome } from '../src/doctor-environment.ts';
import { EXIT } from '../src/outcome.ts';
import type { QualificationListing } from '../src/qualification.ts';

const native = { launcher: 'native' } as const;
const passed = (id: string, detail = {}): Check => ({ id, status: 'passed', reason: null, detail });
const listing: QualificationListing = {
  key: 'a'.repeat(64),
  state: 'valid',
  qualifiedAt: '2026-01-01T00:00:00.000Z',
  parts: {
    client: 'codex-cli',
    launcher: 'native',
    distribution: null,
    backend: 'linux',
    version: 'codex-cli 1.0',
    installationSha256: 'b'.repeat(64),
    model: 'example-model',
    effort: 'high',
    builder: 'c'.repeat(64),
  },
};

test('a version outside the local matrix is information and has the same exit as a match', async () => {
  for (const [version, qualified] of [
    ['codex-cli 2.0', false],
    ['codex-cli 1.0', true],
  ] as const) {
    const check = passed('client.codex', { version });
    const result = await doctorOutcome([check], [], native, [listing]);
    assert.equal(result.exit, EXIT.passed);
    assert.deepEqual(result.environmentProbes, [
      {
        id: check.id,
        context: 'routing',
        status: 'passed',
        reason: null,
        client: 'codex-cli',
        version,
        qualified,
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
  const result = await doctorOutcome(checks, [config], native, []);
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
