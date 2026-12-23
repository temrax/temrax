import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject, pythonProgram } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';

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

test('a linked external PEP 405 Python environment is accepted while checkout-linked ones are refused', async (t) => {
  const { world } = await setup(t, 'python');
  const baseDir = join(world.world.root, 'base-python');
  mkdirSync(baseDir, { recursive: true });
  const baseBin = join(baseDir, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(baseBin, 'base-interpreter', { mode: 0o700 });
  const venv = join(world.world.root, 'linked-venv');
  const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const link = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(baseBin, link, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }
  writeFileSync(join(venv, 'pyvenv.cfg'), `home = ${baseDir}\n`);
  const host = { ...world.host, environment: { VIRTUAL_ENV: venv } };
  assert.equal(pythonProgram(host, world.work), link);

  // An in-checkout .venv symlink pointing to the same external base interpreter is refused.
  const localVenv = join(world.work, '.venv');
  const localBin = join(localVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(localBin, { recursive: true });
  const localLink = join(localBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, localLink, 'file');
  writeFileSync(join(localVenv, 'pyvenv.cfg'), `home = ${baseDir}\n`);
  assert.throws(
    () => pythonProgram({ ...host, environment: { VIRTUAL_ENV: localVenv } }, world.work),
    { code: 'missing_python' },
  );

  // An external venv whose pyvenv.cfg home points into the checkout is refused.
  const poisonedVenv = join(world.world.root, 'poisoned-venv');
  const poisonedBin = join(poisonedVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(poisonedBin, { recursive: true });
  const poisonedLink = join(poisonedBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, poisonedLink, 'file');
  writeFileSync(join(poisonedVenv, 'pyvenv.cfg'), `home = ${world.work}\n`);
  assert.throws(
    () => pythonProgram({ ...host, environment: { VIRTUAL_ENV: poisonedVenv } }, world.work),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'missing_python' &&
      !/venv --copies|regular interpreter file/iu.test(error.message) &&
      !error.message.includes(poisonedVenv) &&
      !error.message.includes(world.work),
  );
});
