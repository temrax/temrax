// `temrax route` with the Codex CLI under both read confinements, end to end on the native launcher:
// a real Git repository, the real supervisor and an invented Codex CLI. Which confinement and
// deny list reach the client, when the probe runs, how long a pass is remembered, that a failed
// probe forgets it, and that every deny path a client receives exists as it starts. No network, no
// listening port; every file below the test's own folder.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { parseQualification, readQualification, writeQualification } from '../src/qualification.ts';
import { codexStub } from './support/codex-stub.ts';
import { gitPath, makeWorld, RELEASE } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import type { World } from './support/world.ts';
import type { Host } from '../src/host.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const DAY = 86_400_000;

const config = (router: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  schemaVersion: 6,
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
  security: { providerData: RELEASE },
  ...top,
});

function setup(
  t: test.TestContext,
  router: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  const world = makeWorld(t, { config: config(router, top) });
  const stub = codexStub(join(world.root, 'codex'), { answer: 'VERDICT: APPROVE' });
  const codexHome = join(world.root, 'codex-home');
  let job = 0;
  const invoke = async (extra: string[], host: Host) => {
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
      host,
    );
    return { exit, record };
  };
  const route = async (extra: string[] = [], host: Host = world.host) => {
    const { exit, record } = await invoke(extra, host);
    return {
      exit,
      record: parseRouterJobRecord(readFileSync(record, 'utf8')),
    };
  };
  return {
    world,
    stub,
    codexHome,
    route,
    invokeRefusal: async (extra: string[]) => (await invoke(extra, world.host)).exit,
  };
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

// The job's probe folder `b`: a folder named `b` in a folder `probe-…` below the checkouts.
const probeFolder = (world: World, path: string) =>
  basename(path) === 'b' &&
  basename(dirname(path)).startsWith('probe-') &&
  dirname(dirname(path)) === placesOf(world.home).checkouts;

test(
  'every deny path a Codex attempt receives exists as it starts, on a remembered qualification too; a missing key file is left out and recorded by its role',
  compiledToyOptions(),
  async (t) => {
    const { world, stub, route } = setup(t);
    const keyFile = placesOf(world.home).keyFile;
    // The world has no key file: the probe, the first review and a review on the remembered pass.
    const first = await route();
    const second = await route();
    assert.deepEqual(
      [first, second].map((job) => job.record.probes.map((entry) => entry.qualification)),
      [['qualified'], ['remembered']],
    );
    const calls = stub.exec();
    assert.equal(calls.length, 3);
    for (const call of calls) {
      // The client is handed rules on existing paths only, the job's probe folder among them: the
      // probe keeps its denied canary folder, and a review that starts without a probe has it too.
      assert.ok(call.denied.length > 0);
      for (const entry of call.denied) assert.equal(entry.exists, true, entry.path);
      assert.equal(call.denied.filter((entry) => probeFolder(world, entry.path)).length, 1);
      assert.ok(call.denied.some((entry) => entry.path === world.repository));
      assert.ok(!call.denied.some((entry) => entry.path === keyFile));
    }
    const leftOut = { leftOut: ['key-file'], missing: [] };
    assert.deepEqual(first.record.deny, leftOut);
    assert.deepEqual(second.record.deny, leftOut);
    // The twin: with a key file the rule on it reaches the client and nothing is left out.
    writeFileSync(keyFile, '');
    const third = await route();
    assert.deepEqual(third.record.deny, { leftOut: [], missing: [] });
    const [review] = stub.exec().slice(3);
    assert.ok(review!.denied.some((entry) => entry.path === keyFile && entry.exists));
  },
);

// The cause of the job's result file.
const causeOf = (world: World, job: number) =>
  (JSON.parse(readFileSync(join(world.root, `result-${job}.json`), 'utf8')) as { cause?: string })
    .cause;

test(
  'a key file that is a link to a missing target refuses the job before any client starts; it is never left out',
  compiledToyOptions(),
  async (t) => {
    // A key file with no entry at all is left out: the first test of this file.
    const { world, stub, route } = setup(t);
    const keyFile = placesOf(world.home).keyFile;
    const target = join(world.root, 'gone', 'keys.env');
    try {
      symlinkSync(target, keyFile, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      symlinkSync(target, keyFile, 'junction');
    }
    const job = await route();
    assert.equal(job.exit, EXIT.jobBlocked);
    assert.equal(causeOf(world, 1), 'deny_path_missing');
    assert.deepEqual(job.record.deny, { leftOut: [], missing: ['key-file'] });
    assert.deepEqual(job.record.probes, []);
    assert.equal(stub.exec().length, 0);
  },
);

test(
  'a precheck look-up that never answers ends the job at its deadline with cause deny_check_deadline',
  compiledToyOptions(),
  async (t) => {
    const { world, stub, route } = setup(t, { timeoutMs: 10_000 });
    const silent = () => new Promise<boolean>(() => undefined);
    const begun = Date.now();
    const job = await route([], { ...world.host, denyLookups: { entry: silent, target: silent } });
    assert.equal(job.exit, EXIT.jobBlocked);
    assert.equal(causeOf(world, 1), 'deny_check_deadline');
    assert.deepEqual(job.record.probes, []);
    assert.equal(stub.exec().length, 0);
    assert.ok(Date.now() - begun < 60_000);
  },
);

test(
  'a configured deny path that does not exist refuses the job before any client starts; its twin that exists is denied',
  compiledToyOptions(),
  async (t) => {
    // A path below the system's temporary folder that no one creates.
    const absent = join(tmpdir(), `temrax-route-confinement-absent-${randomUUID()}`);
    const security = (denyPaths: string[]) => ({
      security: {
        exclude: [],
        secretPatterns: [],
        readProfile: { denyPaths, allowedTools: [] },
        providerData: RELEASE,
      },
    });
    const refused = setup(t, {}, security([absent]));
    const job = await refused.route();
    assert.equal(job.exit, EXIT.jobBlocked);
    assert.deepEqual(job.record.deny, { leftOut: ['key-file'], missing: ['configured'] });
    assert.deepEqual(job.record.probes, []);
    assert.equal(refused.stub.exec().length, 0);
    const result = JSON.parse(readFileSync(join(refused.world.root, 'result-1.json'), 'utf8')) as {
      status: string;
      cause: string;
    };
    assert.deepEqual([result.status, result.cause], ['blocked', 'deny_path_missing']);
    const present = join(refused.world.root, 'configured-deny');
    mkdirSync(present);
    const twin = setup(t, {}, security([present]));
    const passed = await twin.route();
    assert.equal(passed.exit, EXIT.passed);
    assert.deepEqual(passed.record.deny, { leftOut: ['key-file'], missing: [] });
    for (const call of twin.stub.exec())
      assert.ok(call.denied.some((entry) => entry.path === present && entry.exists));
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
  'non-strict permitted by the base, with and without the option: no probe, the read-only profile with the credential files denied',
  compiledToyOptions(),
  async (t) => {
    for (const [router, extra] of [
      [{ readConfinement: 'non-strict' }, []],
      [{ readConfinement: 'non-strict' }, ['--read-confinement', 'non-strict']],
    ] as const) {
      const { world, stub, codexHome, route } = setup(t, router);
      // The Codex login exists, the key file does not: only the login is denied.
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, 'auth.json'), '{}\n');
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
      assert.ok(profile.includes(`${JSON.stringify(join(codexHome, 'auth.json'))}="deny"`));
      assert.ok(!profile.includes(JSON.stringify(placesOf(world.home).keyFile)));
      // The world has no key file and neither of the user's own logins: all three are left out.
      assert.deepEqual(job.record.deny, {
        leftOut: ['key-file', 'credential', 'credential'],
        missing: [],
      });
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

test(
  'non-strict requires the base before launch even with installation settings',
  compiledToyOptions(),
  async (t) => {
    for (const [base, installation, override, allowed] of [
      [{}, false, true, false],
      [{ readConfinement: 'strict' }, false, true, false],
      [{}, true, false, false],
      [{}, true, true, false],
      [{ readConfinement: 'non-strict' }, true, false, true],
    ] as const) {
      const { world, stub, route, invokeRefusal } = setup(t, base);
      const extra: string[] = [];
      if (installation) {
        const dir = join(world.root, 'installation');
        mkdirSync(dir);
        writeFileSync(
          join(dir, 'temrax.config.json'),
          JSON.stringify(config({ readConfinement: 'non-strict' })),
        );
        extra.push('--config-dir', dir);
      }
      if (override) extra.push('--read-confinement', 'non-strict');
      if (allowed) {
        const job = await route(extra);
        assert.equal(job.exit, EXIT.passed);
        assert.equal(job.record.readConfinement, 'non-strict');
        assert.equal(stub.exec().length, 1);
      } else {
        assert.equal(await invokeRefusal(extra), EXIT.refused);
        assert.equal(existsSync(join(world.root, 'result-1.json')), false);
        assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'config_refused');
        assert.equal(stub.exec().length, 0);
        assert.equal(existsSync(qualificationsOf(world)), false);
      }
    }
  },
);
