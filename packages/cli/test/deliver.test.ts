import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject, project, pythonProgram } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { setup } from './support/delivery.ts';

test('one clean checkout supplies the exact update, without any pasted input', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.command, 'deliver');
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  // The expected pair comes from the two independently committed fixture trees.
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
});

test('ambiguous, foreign, draft or stale pulls stop before executing the project', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  assert.equal(await run(['deliver', '--green', '0'.repeat(64)], world.host), EXIT.refused);
  for (const rows of [
    [],
    [row, row],
    [{ ...row, draft: true }],
    [{ ...row, source: 'another/fork' }],
    [{ ...row, head: world.base }],
    [{ ...row, branch: 'other' }],
    [{ ...row, ref: 'other' }],
  ]) {
    await assert.rejects(
      deliverProject(
        { ...hostFor(rows), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code: 'pull_refused' },
    );
  }
  assert.deepEqual(service.advances(), []);
  git(world.work, ['config', '--add', 'remote.origin.url', 'git@github.com:example-org/one.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, ['config', '--replace-all', 'remote.origin.url', 'https://github.com/../one']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, [
    'config',
    '--replace-all',
    'remote.origin.url',
    'git@github.com:' + NAME + '.git',
  ]);
  assert.equal((await project(world.host, world.work, gitPath())).name, NAME);
  const untrusted = join(world.work, 'candidate-tool');
  writeFileSync(untrusted, 'untrusted');
  await assert.rejects(project(world.host, world.work, untrusted), { code: 'checkout_refused' });
});

for (const mode of ['red', 'observing', 'moved'] as const) {
  test('delivery refuses ' + mode + ' without a platform update', async (t) => {
    const { service, target, row, hostFor } = await setup(t, mode);
    const attempt = deliverProject(hostFor([row]), target);
    if (mode === 'red') assert.equal(await attempt, EXIT.domainBlocked);
    else
      await assert.rejects(attempt, {
        code: mode === 'observing' ? 'delivery_mode' : 'pull_changed',
      });
    assert.deepEqual(service.advances(), []);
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
