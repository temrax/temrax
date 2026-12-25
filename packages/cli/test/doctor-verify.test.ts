// The verify checks of `temrax doctor` (REQ-CORE-010) on an invented project: configuration,
// review role probe and launcher checks. Adapter, runner and command checks are in
// doctor-verify-checks.test.ts.
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';

const passing = "import test from 'node:test';\ntest('adds', () => {});\n";
const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
};

const report = (world: World) => JSON.parse(world.lines.at(-1)!) as DoctorReport;
const verifyChecks = (world: World): Check[] =>
  report(world).checks.filter((entry) => entry.id.startsWith('verify.'));
const doctor = (world: World, ...extra: string[]) => [
  'doctor',
  '--git',
  gitPath(),
  '--verify-repository',
  world.repository,
  ...extra,
];

test('doctor reports the verify state of a repository from what it read', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  assert.equal(await run(doctor(world), world.host), EXIT.passed);
  const [configuration, adapter, runners, reuse, ...rest] = verifyChecks(world);
  assert.deepEqual(rest, []);
  assert.deepEqual(configuration, {
    id: 'verify.configuration',
    status: 'passed',
    reason: null,
    detail: {
      commit: world.candidate,
      version: 4,
      evidence: 'configured',
      adapter: 'node',
      checks: [],
      effectLevel: 'observing',
      unknown: 'broad',
      store: 'local',
      approvalRef: 'refs/temrax/approvals',
      slotStateDir: 'default',
    },
  });
  assert.equal(adapter!.status, 'passed');
  assert.deepEqual([adapter!.detail.adapter, adapter!.detail.adapterVersion], ['node', 1]);
  assert.ok(
    (adapter!.detail.runners as { runner: string }[]).some((entry) => entry.runner === 'node'),
  );
  assert.deepEqual(runners, {
    id: 'verify.runners',
    status: 'passed',
    reason: null,
    detail: { unknown: 0, runners: [{ runner: 'node', qualified: 1, blocked: {} }] },
  });
  assert.deepEqual(reuse, {
    id: 'verify.reuse',
    status: 'not_run',
    reason: 'no_grant',
    detail: { grants: 0, reuse: 'tier_unqualified' },
  });
  // A configuration before version 5 has no review section to check.
  assert.deepEqual(
    report(world).checks.find((entry) => entry.id === 'review.roles.base'),
    {
      id: 'review.roles.base',
      status: 'not_run',
      reason: 'review_unconfigured',
      detail: { version: 4 },
    },
  );
});

test('REQ-REVIEW-011 probe: doctor names a role list of the base configuration the family policy always skips', async (t) => {
  const world = makeWorld(t, {
    config: {
      schemaVersion: 5,
      router: { assignments: [{ role: 'review-of-claude', profiles: ['toy-gpt'] }] },
      models: [
        { id: 'toy-gpt', provider: 'openai', family: 'gpt', model: 'toy-model', effort: 'high' },
      ],
    },
    candidateFiles: PROJECT,
  });
  assert.equal(await run(doctor(world), world.host), EXIT.domainBlocked);
  assert.deepEqual(
    report(world).checks.find((entry) => entry.id === 'review.roles.base'),
    {
      id: 'review.roles.base',
      status: 'blocked',
      reason: 'role_entries_skipped',
      detail: { roles: [{ role: 'review-of-claude', policy: null, skipped: ['toy-gpt'] }] },
    },
  );
  assert.ok(report(world).operatorSteps.some((step) => step.includes('review-of-claude')));
});

test('the configuration of the named base is read, not the checkout head', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 3 },
    candidateFiles: {
      ...PROJECT,
      'temrax.config.json': JSON.stringify({
        schemaVersion: 4,
        evidence: { stack: { checks: ['lint'] } },
      }),
    },
  });
  assert.equal(await run(doctor(world, '--verify-base', world.base), world.host), EXIT.passed);
  const [configuration] = verifyChecks(world);
  assert.deepEqual(
    [configuration!.detail.commit, configuration!.detail.version, configuration!.detail.evidence],
    [world.base, 3, 'defaults'],
  );
  assert.deepEqual(configuration!.detail.checks, []);
});

test('a refused configuration blocks; the adapter checks say they did not run', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 4, evidence: { stack: { adapter: 'Node' } } },
    candidateFiles: PROJECT,
  });
  assert.equal(
    await run(doctor(world, '--verify-base', world.base), world.host),
    EXIT.domainBlocked,
  );
  assert.deepEqual(
    verifyChecks(world).map((entry) => [entry.id, entry.status, entry.reason]),
    [
      ['verify.configuration', 'blocked', 'configuration_refused'],
      ['verify.adapter', 'not_run', 'configuration_refused'],
      ['verify.runners', 'not_run', 'configuration_refused'],
      ['verify.reuse', 'not_run', 'no_grant'],
    ],
  );
});

test('without a qualified launcher no adapter runs, and nothing is reported ready', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  const slots: string[] = [];
  const failing: Execution = async () => {
    return {
      started: true,
      code: 0,
      stdout: '',
      stderr: '',
      aborted: false,
      expired: false,
      confirmedEnd: false,
    };
  };
  assert.equal(
    await run(doctor(world), {
      ...world.host,
      execution: (slot) => {
        slots.push(slot);
        return failing;
      },
    }),
    EXIT.domainBlocked,
  );
  assert.deepEqual(
    verifyChecks(world).map((entry) => [entry.id, entry.status, entry.reason]),
    [
      ['verify.configuration', 'passed', null],
      ['verify.adapter', 'not_run', 'launcher_unqualified'],
      ['verify.runners', 'not_run', 'launcher_unqualified'],
      ['verify.reuse', 'not_run', 'no_grant'],
    ],
  );
  // No adapter was started.
  assert.ok(slots.length > 0);
  assert.ok(slots.every((slot) => basename(slot) !== 'adapter'));
});
