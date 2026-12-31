// Worktrees of one clone share their green delivery runs.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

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
