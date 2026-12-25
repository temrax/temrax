import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const reason = 'No changed path matched this command.';

test('deliver explains omissions on a fresh run and when the original still holds', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'scoped');
  const deliver = async () => {
    const exit = await deliverProject(hostFor([row]), target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(line.skippedCommands, [{ name: 'node-2', reason }]);
    return line.green;
  };
  assert.equal(await deliver(), await deliver());
  assert.equal(readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length, 1);
});

test('scoped delivery does not reuse a green record after main moves', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'scoped');
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  const firstAdvances = service.advances().length;
  const starts = () =>
    readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length;
  const initialStarts = starts();
  row.base = world.commitOn(world.base, { 'docs-moved.md': 'upstream move\n' }, 'Move the base');
  git(world.work, ['checkout', '--quiet', row.branch]);
  const blockedExit = await deliverProject(hostFor([row]), target);
  const blockedLine = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(blockedExit, EXIT.domainBlocked, JSON.stringify(blockedLine));
  assert.ok(
    blockedLine.decision.reasons.some((entry: { code: string }) => entry.code === 'verify_stale'),
    JSON.stringify(blockedLine),
  );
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
});
