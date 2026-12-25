import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { holding } from './support/test-command.ts';

test('one clean checkout supplies the exact update, without any pasted input', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.command, 'deliver');
  assert.equal(line.outcome, 'merged');
  for (const name of ['stage', 'hint', 'failures']) assert.ok(!Object.hasOwn(line, name), name);
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  // The expected pair comes from the two independently committed fixture trees.
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
});

test('a project with its own test command is set up, verified and merged', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command');
  // Its base switches the collection off.
  accountHome(t, world.host.home);
  let collections = 0;
  const background = () => collections++;
  const exit = await deliverProject({ ...hostFor([row]), background }, target);
  assert.equal(collections, 0);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
  // The unchanged head keeps its result: each of the two commands has run once.
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n');
  assert.equal(starts().length, 2);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).green, line.green);
  assert.equal(starts().length, 2);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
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
      {
        code: 'pull_refused',
        message: rows[0]?.head === world.base ? /another commit/u : /make exactly one .* ready/u,
      },
    );
  }
  // A branch without a commit of its own has nothing to deliver.
  const empty = { ...target, head: world.base };
  await assert.rejects(deliverProject(hostFor([{ ...row, head: world.base }]), empty), {
    code: 'pull_refused',
    message: /make exactly one .* ready/u,
  });
  // Only a pull request that fits in everything else is said to show another commit.
  const other = { ...row, head: world.base };
  for (const [changed, text] of [
    [other, /shows another commit .* Push your commit\. .* wait a few seconds/u],
    [{ ...other, draft: true }, /make exactly one .* ready/u],
  ] as const)
    await assert.rejects(deliverProject(hostFor([changed]), target), {
      code: 'pull_refused',
      message: text,
    });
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
  // A setting that can start a program is named, so the user knows what to remove.
  git(world.work, ['config', 'core.sshCommand', 'example-ssh']);
  await assert.rejects(project(world.host, world.work, gitPath()), {
    code: 'checkout_refused',
    message: cures.gitSettings(['core.sshcommand']),
  });
  git(world.work, ['config', '--unset', 'core.sshCommand']);
  // A sign-in in such a key reaches nobody, neither here nor from a run.
  const signIn = ['name-mark', 'word-mark'];
  const canary = signIn.join(':');
  const key = `url.https://${canary}@example.invalid/.insteadOf`;
  git(world.work, ['config', key, 'https://example.invalid/']);
  const shown = cures.gitSettings(['url.https://***@example.invalid/.insteadof']);
  await assert.rejects(project(world.host, world.work, gitPath()), { message: shown });
  const verify = ['verify', 'run', '--repository', world.work, '--base', world.base];
  assert.equal(await run([...verify, '--git', gitPath()], world.host), EXIT.refused);
  const { lines, output } = world.world;
  assert.deepEqual(
    [world.last().refusal, world.last().message],
    ['unsafe_git_configuration', shown],
  );
  for (const part of signIn) {
    assert.ok(!JSON.stringify([lines, output]).includes(part), part);
    assert.deepEqual(holding(world.world.home, part), [], part);
  }
  git(world.work, ['config', '--unset', key]);
  const untrusted = join(world.work, 'candidate-tool');
  writeFileSync(untrusted, 'untrusted');
  await assert.rejects(project(world.host, world.work, untrusted), { code: 'checkout_refused' });
});
