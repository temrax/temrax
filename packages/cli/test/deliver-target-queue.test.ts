import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a delivery lands on the default branch GitHub reports, whatever its name', async (t) => {
  const { world, service, target, row, remote, hostFor, onRead, onLanding } = await setup(
    t,
    'pass',
    'develop',
  );
  const { base, head } = world;
  const writes = () =>
    service.advances().map(({ variables: v }) => [v.ref, v.base, v.head] as const);
  // A pull request to another branch stops before anything runs, also when that branch is `main`.
  for (const ref of ['main', 'Develop', 'feature/other'])
    await assert.rejects(
      deliverProject(
        { ...hostFor([{ ...row, ref }]), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code: 'pull_refused', message: /to develop / },
    );
  assert.deepEqual(writes(), []);

  // Nor does anything run when GitHub names no branch, or one that Temrax cannot use.
  for (const [name, code] of [
    ['my main', 'branch_unsupported'],
    ['a'.repeat(256), 'branch_unsupported'],
    ['/leading', 'branch_unsupported'],
    ['trailing/', 'branch_unsupported'],
    ['a//b', 'branch_unsupported'],
    ['a..b', 'branch_unsupported'],
    ['café', 'branch_unsupported'],
    ['', 'github_unavailable'],
  ] as const) {
    remote.main = name;
    await assert.rejects(
      deliverProject(
        { ...hostFor([row]), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code },
    );
  }
  remote.main = 'develop';
  assert.deepEqual(writes(), []);

  // The default branch is another one after the tests and before the merge: GitHub renamed it and
  // the pull request follows, or the repository switched to a second branch at the same commit.
  const restore = () => Object.assign(remote, { main: 'develop' }) && (row.ref = 'develop');
  const renamed = () => (row.ref = remote.main = 'trunk');
  const switched = () => (remote.main = 'trunk');
  // The pull request itself is moved to another branch at that commit. The first read of the gate
  // does not compare it yet, the last one before the write does.
  for (const ref of ['main', 'Develop']) {
    onLanding(() => (row.ref = ref));
    assert.equal(await deliverProject(hostFor([{ ...row }]), target), EXIT.jobBlocked);
    assert.equal(world.last().merge.refused, 'wrong_target', JSON.stringify(world.last()));
    onLanding();
    restore();
  }
  for (const change of [renamed, switched]) {
    onRead(change);
    await assert.rejects(deliverProject(hostFor([{ ...row }]), target), {
      code: 'vcs_refused',
      message: /wrong_target\. The default branch of the repository changed/,
    });
    onRead();
    restore();
    onLanding(change);
    assert.equal(await deliverProject(hostFor([{ ...row }]), target), EXIT.jobBlocked);
    assert.equal(world.last().merge.refused, 'wrong_target', JSON.stringify(world.last()));
    onLanding();
    restore();
  }
  assert.deepEqual(writes(), []);

  // Post-delivery collection receives the bound default branch ref explicitly (`--main`).
  accountHome(t, world.host.home);
  let collectedArgs: readonly string[] | undefined;
  assert.equal(
    await deliverProject(
      { ...hostFor([row]), background: (argv) => (collectedArgs = argv) },
      target,
    ),
    EXIT.passed,
  );
  assert.equal(world.last().outcome, 'merged');
  assert.deepEqual(writes(), [['refs/heads/develop', base, head]]);
  assert.ok(collectedArgs, 'expected background collection to start');
  assert.equal(
    collectedArgs[collectedArgs.indexOf('--main') + 1],
    'refs/remotes/origin/develop',
    collectedArgs.join(' '),
  );
  // A new delivery after the rename binds the new name and keeps the result of the same content.
  const { green } = world.last();
  // While the pull request still goes to the former one, a new delivery refuses it.
  switched();
  await assert.rejects(deliverProject(hostFor([row]), target), { code: 'pull_refused' });
  renamed();
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assert.equal(world.last().green, green);
  assert.deepEqual(writes().slice(1), [['refs/heads/trunk', base, head]]);
});
