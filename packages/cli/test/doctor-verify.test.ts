// The verify checks of `temrax doctor` (REQ-CORE-010) on an invented project: the configuration of
// a commit, the installed adapter's own answer through the supervisor, the runners' qualification of
// the whole suite and the reuse grants. Each check is `passed` only from an answer it read; a check
// that could not run says why. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import type { Execution } from '@temrax/supervisor/execution';
import { ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { runnersCheck } from '../src/doctor-verify.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { command, configuration } from './support/test-command.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';

const passing = "import test from 'node:test';\ntest('adds', () => {});\n";
const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
};

const report = (world: World) => JSON.parse(world.lines.at(-1)!) as DoctorReport;
const verifyChecks = (world: World): Check[] =>
  report(world).checks.filter((entry) => entry.id.startsWith('verify.'));
const adapterChecks = (world: World) =>
  verifyChecks(world)
    .filter(({ id }) => ['verify.adapter', 'verify.runners'].includes(id))
    .map(({ id, status, reason }) => [id, status, reason]);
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

test('an adapter answer the supervisor did not confirm blocks, and its folder is kept and named', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  const host = world.host;
  // The launcher probe passes through the real supervisor; every adapter start ends unconfirmed.
  let starts = 0;
  const execution = (slot: string): Execution =>
    basename(slot) === 'adapter'
      ? async () => {
          starts += 1;
          mkdirSync(join(slot, 'generation-1'), { recursive: true });
          return {
            started: true,
            code: null,
            stdout: '',
            stderr: '',
            aborted: false,
            expired: false,
            confirmedEnd: false,
          };
        }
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
  const jobRoot = join(placesOf(host.home).state, 'verify', 'jobs');
  const [name, ...others] = readdirSync(jobRoot).filter((entry) => entry !== 'owners');
  assert.deepEqual(others, []);
  const kept = join(jobRoot, name!, 'adapter');
  const named = () => report(world).operatorSteps.filter((step) => step.endsWith(kept)).length;
  assert.equal(named(), 1);
  // It holds the checkout now, for a second look as for a verification.
  assert.equal(starts, 1);
  assert.equal(await run(doctor(world), { ...host, execution }), EXIT.domainBlocked);
  assert.deepEqual(adapterChecks(world), [
    ['verify.adapter', 'blocked', 'end_unconfirmed'],
    ['verify.runners', 'not_run', 'end_unconfirmed'],
  ]);
  assert.equal(starts, 1);
  assert.ok(named() > 0);
});

test('doctor asks no adapter in a checkout that a verification owns, and owns it while it asks', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  const { host, repository } = world;
  let starts = 0;
  const refused = () => assert.fail('started beside doctor');
  const execution =
    (slot: string): Execution =>
    async (request) => {
      if (basename(slot) === 'adapter') {
        starts += 1;
        await assert.rejects(ownCheckout(host, repository, refused), { code: 'checkout_busy' });
      }
      return host.execution(slot)(request);
    };
  const ask = () => run(doctor(world), { ...host, execution });
  await ownCheckout(host, repository, async () => assert.equal(await ask(), EXIT.passed));
  assert.deepEqual(adapterChecks(world), [
    ['verify.adapter', 'not_run', 'checkout_busy'],
    ['verify.runners', 'not_run', 'checkout_busy'],
  ]);
  assert.equal(starts, 0);
  assert.equal(await ask(), EXIT.passed);
  assert.deepEqual(adapterChecks(world), [
    ['verify.adapter', 'passed', null],
    ['verify.runners', 'passed', null],
  ]);
  assert.ok(starts > 0);
  // It lets the checkout go when it has asked.
  assert.equal(await ownCheckout(host, repository, async () => 'started'), 'started');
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

test('the runners check passes only when the steps answer covers every planned test', async () => {
  const draft = (group: string, members: string[], runner = 'node') => ({
    group,
    step: {
      label: 'tests',
      class: 'test',
      testKind: 'unit',
      runner,
      members,
      command: { tool: 'node', args: ['--test'], cwd: '.' },
      inputs: [],
      outputs: [],
      resources: [],
      needs: [],
      fixed: false,
      risks: [],
      criteria: [],
    },
    qualification: { outcome: 'qualified', reason: null },
    listing: null,
    report: null,
  });
  const adapter = (steps: unknown[], tests = ['a.test.mjs', 'b.test.mjs']) =>
    ({
      affected: async () => ({
        outcome: 'answered',
        output: {
          tests: tests.map((path) => ({ path, testKind: 'unit' })),
          groups: [{ group: 'node', members: ['a.test.mjs', 'b.test.mjs'] }],
          unknown: [],
        },
      }),
      steps: async () => ({ outcome: 'answered', output: { steps } }),
    }) as unknown as StackAdapter;
  const outcome = async (steps: unknown[], tests?: string[]) => {
    const result = await runnersCheck(adapter(steps, tests), ['a.test.mjs', 'b.test.mjs']);
    return [result.status, result.reason, result.detail.uncovered ?? null];
  };
  assert.deepEqual(await outcome([draft('node', ['a.test.mjs', 'b.test.mjs'])]), [
    'passed',
    null,
    null,
  ]);
  // A subset of the group's members: the left-out test is never qualified by omission.
  assert.deepEqual(await outcome([draft('node', ['a.test.mjs'])]), [
    'blocked',
    'steps_incomplete',
    ['b.test.mjs'],
  ]);
  // An affected test no group holds.
  assert.deepEqual(
    await outcome([draft('node', ['a.test.mjs', 'b.test.mjs'])], ['a.test.mjs', 'c.test.mjs']),
    ['blocked', 'steps_incomplete', ['c.test.mjs']],
  );
  // A step for a group that was not asked for.
  const foreign = await runnersCheck(
    adapter([draft('node', ['a.test.mjs', 'b.test.mjs']), draft('other', ['a.test.mjs'])]),
    [],
  );
  assert.deepEqual([foreign.status, foreign.detail.foreignGroups], ['blocked', ['other']]);
  // One step named by two groups with conflicting qualifications, in both orders.
  const twoGroups = (first: object, second: object) =>
    ({
      affected: async () => ({
        outcome: 'answered',
        output: {
          tests: [{ path: 'a.test.mjs', testKind: 'unit' }],
          groups: [
            { group: 'node', members: ['a.test.mjs'] },
            { group: 'other', members: ['a.test.mjs'] },
          ],
          unknown: [],
        },
      }),
      steps: async () => ({
        outcome: 'answered',
        output: {
          steps: [
            { ...draft('node', ['a.test.mjs']), qualification: first },
            { ...draft('other', ['a.test.mjs']), qualification: second },
          ],
        },
      }),
    }) as unknown as StackAdapter;
  const qualified = { outcome: 'qualified', reason: null };
  const blocked = { outcome: 'blocked', reason: 'runner_unqualified' };
  for (const [first, second] of [
    [qualified, blocked],
    [blocked, qualified],
  ]) {
    const result = await runnersCheck(twoGroups(first!, second!), ['a.test.mjs']);
    assert.deepEqual([result.status, result.reason], ['blocked', 'steps_conflicting']);
  }
  const agreeing = await runnersCheck(twoGroups(qualified, qualified), ['a.test.mjs']);
  assert.deepEqual(
    [agreeing.status, agreeing.detail.runners],
    ['passed', [{ runner: 'node', qualified: 1, blocked: {} }]],
  );
});

test('check kinds the configured adapter cannot run are refused, never dropped', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 4, evidence: { stack: { adapter: 'python', checks: ['lint'] } } },
    candidateFiles: PROJECT,
  });
  assert.equal(await run(doctor(world), world.host), EXIT.domainBlocked);
  assert.deepEqual(
    verifyChecks(world).map((entry) => [entry.id, entry.status, entry.reason]),
    [
      ['verify.configuration', 'blocked', 'checks_unsupported'],
      ['verify.adapter', 'not_run', 'configuration_refused'],
      ['verify.runners', 'not_run', 'configuration_refused'],
      ['verify.reuse', 'not_run', 'no_grant'],
    ],
  );
});

test('doctor checks a project with its own test commands', async (t) => {
  const usable = configuration([command()]);
  const unknown = configuration([command({ format: 'other' })]);
  const none = { schemaVersion: 10, evidence: { stack: { adapter: 'command' } } };
  const row = async (config: unknown) => {
    const world = makeWorld(t, { config, candidateFiles: { 'notes.txt': 'invented' } });
    const exit = await run(doctor(world), world.host);
    return [exit, ...verifyChecks(world).map((entry) => entry.reason ?? entry.status)];
  };
  const refused = (reason: string) => [
    EXIT.domainBlocked,
    reason,
    'configuration_refused',
    'configuration_refused',
    'no_grant',
  ];
  assert.deepEqual(await row(usable), [EXIT.passed, 'passed', 'passed', 'passed', 'no_grant']);
  assert.deepEqual(await row(unknown), refused('format_unknown'));
  assert.deepEqual(await row(none), refused('commands_unsupported'));
});
