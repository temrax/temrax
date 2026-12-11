// `temrax doctor --probe-profiles` with a configuration in `--config-dir` applies the project's data
// release (REQ-SEC-003) before a probe: a provider the release does not name for `review`, or a
// configuration without a release, gets no probe, only the version check doctor always makes. The
// twin releases the provider and its probe runs. The model client is a stub; the key is invented.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { StubCall } from './support/stub-cli.ts';
import { CONFIG, KEY_NAME, makeWorld, MODEL, RELEASE } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

const KEY_VALUE = ['invented', 'doctor', 'release', 'key', '0011'].join('-');

const kind = (call: StubCall) =>
  call.args.includes('--version')
    ? 'version'
    : call.args.includes('auth') && call.args.includes('status')
      ? 'auth'
      : call.args.includes('--print')
        ? 'run'
        : 'other';

const openaiOnly = RELEASE.filter((entry) => entry.provider === 'openai');
const anthropicQaOnly = RELEASE.map((entry) =>
  entry.provider === 'anthropic' ? { ...entry, operations: ['qa'] } : entry,
);
const { security: _security, ...withoutRelease } = CONFIG;

const CASES = [
  ['no release', { ...withoutRelease, schemaVersion: 5 }, 'blocked', 'provider_data_missing'],
  [
    'anthropic not named',
    { ...CONFIG, security: { providerData: openaiOnly } },
    'blocked',
    'provider_data_unreleased',
  ],
  [
    'anthropic released for qa only',
    { ...CONFIG, security: { providerData: anthropicQaOnly } },
    'blocked',
    'provider_data_unreleased',
  ],
  ['twin: anthropic released for review', CONFIG, 'passed', null],
] as const;

test(
  'doctor probes only a provider the release of --config-dir names for review; the twin probes',
  compiledToyOptions(),
  async (t) => {
    for (const [name, config, status, reason] of CASES) {
      const world = makeWorld(t, { config });
      const stub = claudeStub(join(world.root, 'claude'), { billing: 'api', answer: 'unused' });
      const host = {
        ...world.host,
        environment: { ...world.host.environment, [KEY_NAME]: KEY_VALUE },
      };
      await run(
        [
          'doctor',
          '--claude',
          stub.executable,
          '--claude-model',
          MODEL,
          '--claude-effort',
          'high',
          '--config-dir',
          world.repository,
          '--probe-profiles',
          '--claude-billing',
          'api',
        ],
        host,
      );
      const report = JSON.parse(world.lines.at(-1)!) as DoctorReport;
      const check = report.checks.find((entry) => entry.id === 'profile.claude.native');
      assert.deepEqual([check?.status, check?.reason], [status, reason], name);
      assert.deepEqual(
        stub.calls().map(kind),
        status === 'passed' ? ['version', 'auth', 'run'] : ['version'],
        name,
      );
    }
  },
);
