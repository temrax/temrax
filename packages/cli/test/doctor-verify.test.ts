// The verify checks of `temrax doctor` (REQ-CORE-010) on an invented project: the configuration of
// a commit, the installed adapter's own answer through the supervisor, the runners' qualification of
// the whole suite and the reuse grants. Each check is `passed` only from an answer it read; a check
// that could not run says why. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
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
  assert.ok(slots.every((slot) => !slot.includes('verify-adapter')));
});

test('an adapter answer the supervisor did not confirm blocks, and its folder is kept', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  const host = world.host;
  // The launcher probe passes through the real supervisor; every adapter start ends unconfirmed.
  const execution = (slot: string): Execution =>
    slot.includes('verify-adapter')
      ? async () => ({
          started: true,
          code: null,
          stdout: '',
          stderr: '',
          aborted: false,
          expired: false,
          confirmedEnd: false,
        })
      : host.execution(slot);
  assert.equal(await run(doctor(world), { ...host, execution }), EXIT.domainBlocked);
  const checks = verifyChecks(world);
  assert.deepEqual(
    checks.map((entry) => [entry.id, entry.status, entry.reason]),
    [
      ['verify.configuration', 'passed', null],
      ['verify.adapter', 'blocked', 'adapter_no_answer'],
      ['verify.runners', 'not_run', 'adapter_refused'],
      ['verify.reuse', 'not_run', 'no_grant'],
    ],
  );
  assert.ok(report(world).operatorSteps.some((step) => step.includes('are kept')));
});

test('a project the adapter cannot plan whole is not reported ready', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 4 },
    candidateFiles: { 'package.json': JSON.stringify({ scripts: {} }) },
  });
  assert.equal(await run(doctor(world), world.host), EXIT.domainBlocked);
  const runners = verifyChecks(world).find((entry) => entry.id === 'verify.runners')!;
  // The adapter answered `describe` but cannot plan the tree: blocked with the stage it refused at.
  assert.deepEqual([runners.status, runners.reason], ['blocked', 'adapter_refused']);
  assert.ok(['affected', 'steps'].includes(runners.detail.stage as string));
});

test('claim 8 at the doctor command line: the verify options are read exactly', async (t) => {
  const world = makeWorld(t);
  const refused: [string[], string][] = [
    [['doctor', '--verify-base', world.base], 'missing_option'],
    [['doctor', '--verify-repository', 'relative/folder'], 'invalid_option'],
    [[...doctor(world, '--verify-base', world.base.slice(0, 10))], 'invalid_option'],
    [[...doctor(world, '--verify-base', 'HEAD')], 'invalid_option'],
    [[...doctor(world, '--verify-repository', world.repository)], 'invalid_option'],
  ];
  for (const [line, code] of refused) {
    assert.equal(await run(line, world.host), EXIT.refused, line.join(' '));
    assert.equal(JSON.parse(world.lines.at(-1)!).refusal, code, line.join(' '));
  }
  // Without the option, doctor has no verify check.
  assert.equal(await run(['doctor'], world.host), EXIT.passed);
  assert.deepEqual(verifyChecks(world), []);
});
