import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject, pythonProgram } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { type CliRefusal, EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';

test('a base without a setup is sent to init and not to another fetch', async (t) => {
  const { world, target, row, remote, hostFor } = await setup(t);
  git(world.work, ['switch', '--quiet', '--create', 'bare', world.base]);
  git(world.work, ['rm', '--quiet', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Before the setup']);
  const base = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  const stop = (at: string, message: RegExp) => {
    remote.tip = at;
    return assert.rejects(deliverProject(hostFor([{ ...row, base: at }]), target), {
      code: 'base_changed',
      message,
    });
  };
  await stop(base, /has no temrax\.config\.json\. Run temrax init, /u);
  // One that cannot be used is corrected there. One that is not here yet is fetched.
  git(world.work, ['switch', '--quiet', 'bare']);
  writeFileSync(join(world.work, 'temrax.config.json'), '{"schemaVersion":7,"unknown":1}');
  git(world.work, ['add', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Not a setup']);
  const unusable = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  await stop(unusable, /cannot use the temrax\.config\.json of the base commit \([a-z_]+\)/u);
  await stop('a'.repeat(40), /^Fetch the current base/u);
});

for (const mode of ['red', 'observing', 'moved'] as const) {
  test('delivery refuses ' + mode + ' without a platform update', async (t) => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    accountHome(t, world.host.home);
    let collections = 0;
    const background = () => collections++;
    const attempt = deliverProject({ ...hostFor([row]), background }, target);
    if (mode === 'red') assert.equal(await attempt, EXIT.domainBlocked);
    else
      await assert.rejects(attempt, {
        code: mode === 'observing' ? 'delivery_mode' : 'pull_changed',
      });
    assert.deepEqual(service.advances(), []);
    // The work for a change that is not green yet is kept as well. A refusal keeps nothing.
    assert.equal(collections, mode === 'red' ? 1 : 0);
  });
}

test('delivery refuses missing and checkout Python before testing or updating', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'python');
  const file = join(world.work, 'python');
  writeFileSync(file, 'untrusted', { mode: 0o700 });
  for (const environment of [
    {},
    { TEMRAX_PYTHON: 'python' },
    { TEMRAX_PYTHON: file },
    { VIRTUAL_ENV: world.work },
  ]) {
    await assert.rejects(
      deliverProject(
        {
          ...hostFor([row]),
          environment: {
            ...world.host.environment,
            TEMRAX_PYTHON: undefined,
            VIRTUAL_ENV: undefined,
            ...environment,
          },
          execution: () => assert.fail('untrusted execution'),
        },
        target,
      ),
      { code: 'missing_python' },
    );
  }
  assert.deepEqual(service.advances(), []);
});

test('an activated Python environment keeps its own interpreter path', async (t) => {
  const { world } = await setup(t, 'python');
  const venv = join(world.world.root, 'external');
  const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const program = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(program, 'fixture', { mode: 0o700 });
  const host = { ...world.host, environment: { VIRTUAL_ENV: venv } };
  assert.equal(pythonProgram(host, world.work), program);
  if (process.platform !== 'win32') {
    const link = join(bin, 'linked');
    symlinkSync(program, link);
    assert.throws(
      () => pythonProgram({ ...host, environment: { TEMRAX_PYTHON: link } }, world.work),
      { code: 'missing_python' },
    );
  }
  assert.equal(
    pythonProgram(
      { ...host, environment: { VIRTUAL_ENV: venv, TEMRAX_PYTHON: process.execPath } },
      world.work,
    ),
    process.execPath,
  );
});
