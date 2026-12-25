// Delivery cache-state verification across repeated deliveries.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { greenDigests, setup } from './support/delivery.ts';

test('repeating delivery checks the final state of both command caches', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'cached-command');
  const deliver = () => deliverProject(hostFor([row]), target);
  const starts = () => readFileSync(join(world.world.root, 'observed'), 'utf8').trim().split('\n');
  const shared = join(world.work, 'target/shared');
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  const green = world.last().green;
  const first = starts();
  assert.equal(first.length, 2);
  const [a, b] = first.map((line) => line.split(' ')[0]!);
  assert.deepEqual([a, b].sort(), ['slow.json', 'unit.json']);
  assert.deepEqual(first, [a + ' saw empty', b + ' saw ' + a]);
  assert.equal(readFileSync(shared, 'utf8'), b);
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.deepEqual(starts(), first);
  assert.equal(world.last().green, green);
  assert.deepEqual(greenDigests(world.world.home), [green]);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  const advances = service.advances().length;
  const count = starts().length;
  writeFileSync(join(world.work, 'build/bad'), 'stop');
  assert.equal(await deliver(), EXIT.domainBlocked);
  assert.ok(starts().length > count);
  assert.equal(world.last().outcome, 'blocked');
  assert.equal(service.advances().length, advances);
});
