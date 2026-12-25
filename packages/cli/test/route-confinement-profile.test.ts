// Qualification expiry, failed probes and non-strict profile rules for `temrax route`.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { readQualification } from '../src/qualification.ts';
import { age, config, qualificationsOf, setup } from './support/route-confinement.ts';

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
