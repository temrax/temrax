// Clones that carry old approvals along and worktrees of one clone share their runs.
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

test('a clone that brings the old approvals along goes on with the old runs, and with their failures', async (t) => {
  const { world, hostFor, row } = await setup(t);
  const { work, base } = world;
  const fail = join(world.world.root, 'fail');
  // It counts outside the checkout, so that nothing but the runs decides about a new one.
  const count = join(world.world.root, 'starts');
  const starts = () => readFileSync(count, 'utf8').length;
  const source = `import { appendFileSync, existsSync } from 'node:fs';
import test from 'node:test';
appendFileSync(${JSON.stringify(count)}, 'S');
test('does as it is told', () => {
  if (existsSync(${JSON.stringify(fail)})) throw new Error('told to fail');
});
`;
  writeFileSync(join(work, 'test', 'told.test.mjs'), source);
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '--message', 'Told']);
  row.head = git(work, ['rev-parse', 'HEAD']).trim();
  const host = hostFor([row]);
  const deliver = async () => {
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
    return world.last().green;
  };
  const cloneAnew = () => {
    const copy = join(world.world.root, 'copy');
    const ref = 'refs/temrax/approvals';
    git(work, ['clone', '--no-local', '--quiet', work, copy]);
    git(copy, ['fetch', '--quiet', work, `${ref}:${ref}`]);
    rmSync(work, { recursive: true, force: true });
    renameSync(copy, work);
    git(work, ['remote', 'set-url', 'origin', `https://github.com/${NAME}.git`]);
  };
  const first = await deliver();
  assert.deepEqual([world.last().outcome, starts()], ['merged', 1]);
  cloneAnew();
  assert.equal(await deliver(), first);
  assert.deepEqual([world.last().outcome, starts()], ['merged', 1]);
  // The old clone finds the same files red after that.
  writeFileSync(fail, '');
  const verify = ['verify', 'run', '--repository', work, '--base', base, '--git', gitPath()];
  assert.equal(await run(verify, world.host), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'red_evidence');
  rmSync(fail);
  const before = starts();
  cloneAnew();
  assert.notEqual(await deliver(), first);
  assert.deepEqual([world.last().outcome, starts()], ['merged', before + 1]);
});

test('a green run of one worktree is taken over in another one of the same clone', async (t) => {
  const { world, hostFor, row } = await setup(t);
  const host = hostFor([row]);
  const deliver = async (folder: string) => {
    assert.equal(
      await deliverProject(host, await project(host, folder, gitPath())),
      EXIT.passed,
      JSON.stringify(world.last()),
    );
    return world.last().green;
  };
  const [one, other] = ['one', 'other'].map((name) => join(world.world.root, name));
  const add = (folder: string) =>
    git(world.work, ['worktree', 'add', '--quiet', '--force', folder, 'feature/first']);
  add(one!);
  const green = await deliver(one!);
  git(world.work, ['worktree', 'remove', '--force', one!]);
  add(other!);
  assert.equal(await deliver(other!), green);
});
