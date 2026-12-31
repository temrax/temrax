import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('scoped delivery does not reuse a green record after main moves', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'scoped');
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  const initialGreen = JSON.parse(world.world.lines.at(-1)!).green;
  assert.match(initialGreen, /^[0-9a-f]{64}$/u);
  const firstAdvances = service.advances().length;
  const starts = () =>
    readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length;
  const initialStarts = starts();
  row.base = world.commitOn(world.base, { 'docs-moved.md': 'upstream move\n' }, 'Move the base');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(deliverProject(hostFor([row]), target), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'base_changed');
    assert.match(error.message, /changes that affect verification.*git merge origin\/main/u);
    return true;
  });
  assert.equal(service.advances().length, firstAdvances);
  assert.equal(starts(), initialStarts);
  git(world.work, ['merge', '--no-edit', row.base]);
  row.head = git(world.work, ['rev-parse', 'HEAD']);
  const afterMerge = hostFor([row]);
  const afterExit = await deliverProject(
    afterMerge,
    await project(afterMerge, world.work, gitPath()),
  );
  assert.equal(afterExit, EXIT.passed, world.world.lines.at(-1));
  const afterGreen = JSON.parse(world.world.lines.at(-1)!).green;
  assert.match(afterGreen, /^[0-9a-f]{64}$/u);
  assert.notEqual(afterGreen, initialGreen);
  assert.equal(starts(), initialStarts + 1);
});
