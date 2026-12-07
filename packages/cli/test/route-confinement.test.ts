// `temrax route` with the Codex CLI under both read confinements, end to end on the native launcher:
// a real Git repository, the real supervisor and an invented Codex CLI. Which confinement and
// deny list reach the client, when the probe runs, how long a pass is remembered, and that a
// failed probe forgets it. No network, no listening port; every file below the test's own folder.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { parseQualification, readQualification, writeQualification } from '../src/qualification.ts';
import { codexStub } from './support/codex-stub.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import type { World } from './support/world.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const DAY = 86_400_000;

const config = (router: Record<string, unknown> = {}) => ({
  schemaVersion: 4,
  router: {
    route: 'subscription-only',
    assignments: [{ role: 'reviewer', profiles: ['codex-review'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
    ...router,
  },
  models: [
    {
      id: 'codex-review',
      provider: 'openai',
      family: 'gpt',
      model: 'example-gpt-large',
      effort: 'xhigh',
    },
  ],
  credentials: { names: [] },
});

function setup(t: test.TestContext, router: Record<string, unknown> = {}) {
  const world = makeWorld(t, { config: config(router) });
  const stub = codexStub(join(world.root, 'codex'), { answer: 'VERDICT: APPROVE' });
  const codexHome = join(world.root, 'codex-home');
  let job = 0;
  const route = async (extra: string[] = []) => {
    job += 1;
    const record = join(world.root, `probe-${job}.json`);
    const exit = await run(
      [
        'route',
        '--repository',
        world.repository,
        '--base',
        world.base,
        '--candidate',
        world.candidate,
        '--role',
        'reviewer',
        '--prompt-file',
        world.file(`prompt-${job}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${job}.json`),
        '--probe-record',
        record,
        '--git',
        gitPath(),
        '--codex',
        stub.executable,
        '--codex-home',
        codexHome,
        ...extra,
      ],
      world.host,
    );
    return {
      exit,
      record: JSON.parse(readFileSync(record, 'utf8')) as {
        readConfinement: string;
        probes: { qualification: string | null; passed: boolean }[];
      },
    };
  };
  return { world, stub, codexHome, route };
}

const qualificationsOf = (world: World) => placesOf(world.home).qualifications;
const stored = (world: World) =>
  readdirSync(qualificationsOf(world)).filter((name) => name.endsWith('.json'));

// The one remembered record of the world, rewritten as if it had been written `daysAgo` days ago.
async function age(world: World, daysAgo: number): Promise<string> {
  const [name] = stored(world);
  const record = parseQualification(readFileSync(join(qualificationsOf(world), name!), 'utf8'))!;
  return writeQualification(qualificationsOf(world), record.parts, Date.now() - daysAgo * DAY);
}

test(
  'strict by default: the first job probes and remembers, the second starts without a probe',
  compiledToyOptions(),
  async (t) => {
    const { world, stub, route } = setup(t);
    const first = await route();
    assert.equal(first.exit, EXIT.passed);
    assert.equal(first.record.readConfinement, 'strict');
    assert.deepEqual(
      first.record.probes.map((entry) => [entry.qualification, entry.passed]),
      [['qualified', true]],
    );
    assert.equal(stub.exec().length, 2);
    assert.ok(stub.exec()[0]!.args.some((arg) => arg.startsWith('permissions.temrax_review=')));
    assert.equal(stored(world).length, 1);
    const second = await route();
    assert.equal(second.exit, EXIT.passed);
    assert.deepEqual(
      second.record.probes.map((entry) => entry.qualification),
      ['remembered'],
    );
    assert.equal(stub.exec().length, 3);
  },
);

test(
  'a pass older than the configured maximum age is probed again; within it, it is remembered',
  compiledToyOptions(),
  async (t) => {
    const short = setup(t, { qualificationMaxAgeDays: 1 });
    await short.route();
    await age(short.world, 2);
    const again = await short.route();
    assert.deepEqual(
      again.record.probes.map((entry) => entry.qualification),
      ['qualified'],
    );
    assert.equal(short.stub.exec().length, 4);
    const long = setup(t);
    await long.route();
    await age(long.world, 2);
    const remembered = await long.route();
    assert.deepEqual(
      remembered.record.probes.map((entry) => entry.qualification),
      ['remembered'],
    );
    assert.equal(long.stub.exec().length, 3);
  },
);

test(
  'a failed probe blocks the job and forgets the pass of its key',
  compiledToyOptions(),
  async (t) => {
    const { world, stub, route } = setup(t);
    await route();
    const key = await age(world, 30);
    stub.behave({ answer: 'VERDICT: APPROVE', leaky: true });
    const failed = await route();
    assert.equal(failed.exit, EXIT.jobBlocked);
    assert.deepEqual(
      failed.record.probes.map((entry) => [entry.qualification, entry.passed]),
      [['failed', false]],
    );
    assert.equal(
      (await readQualification(qualificationsOf(world), key, Date.now(), 7)).state,
      'missing',
    );
  },
);

test(
  'non-strict from the configuration or the option: no probe, the read-only profile with the credential files denied',
  compiledToyOptions(),
  async (t) => {
    for (const [router, extra] of [
      [{ readConfinement: 'non-strict' }, []],
      [{}, ['--read-confinement', 'non-strict']],
    ] as const) {
      const { world, stub, codexHome, route } = setup(t, router);
      const job = await route([...extra]);
      assert.equal(job.exit, EXIT.passed);
      assert.equal(job.record.readConfinement, 'non-strict');
      assert.deepEqual(job.record.probes, []);
      assert.equal(stub.exec().length, 1);
      const profile = stub.exec()[0]!.args.find((arg) => arg.startsWith('permissions.'))!;
      assert.match(
        profile,
        /^permissions\.temrax_read_only=\{network=\{enabled=false\},filesystem=\{":root"="read",/u,
      );
      for (const denied of [placesOf(world.home).keyFile, join(codexHome, 'auth.json')])
        assert.ok(profile.includes(`${JSON.stringify(denied)}="deny"`), denied);
      assert.equal(readdirSync(placesOf(world.home).state).includes('qualifications'), false);
    }
  },
);

test(
  'strict from the option overrides a non-strict configuration',
  compiledToyOptions(),
  async (t) => {
    const { stub, route } = setup(t, { readConfinement: 'non-strict' });
    const job = await route(['--read-confinement', 'strict']);
    assert.equal(job.record.readConfinement, 'strict');
    assert.equal(stub.exec().length, 2);
  },
);
