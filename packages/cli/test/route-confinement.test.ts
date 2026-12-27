// `temrax route` with the Codex CLI under strict read confinement, end to end on the native
// launcher: probe remembrance and deny-path verification. No network, no listening port; every
// file below the test's own folder.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { causeOf, probeFolder, setup, stored } from './support/route-confinement.ts';
import { RELEASE } from './support/world.ts';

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
    // The reading test and the review each start with an empty folder of their own for temporary files.
    for (const { temporary, found } of stub.exec()) {
      assert.match(temporary[0]!, /-temp$/u);
      assert.deepEqual([new Set(temporary).size, found], [1, []]);
      assert.equal(existsSync(temporary[0]!), false, 'removed with the view');
    }
    assert.notEqual(...(stub.exec().map(({ temporary }) => temporary[0]) as [string, string]));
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
