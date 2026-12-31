// `temrax gate` end to end on a real green record (REQ-GATE-001, -009; support/gate-green.ts): a
// stale base is refused by the adapter and merges nothing; an observing gate would merge and merges
// nothing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { greenWorld, verifyGreen, acceptScreens, withGreen } from './support/gate-green.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('stale base: main moved after the decision basis, the adapter refuses and nothing merges', async (t) => {
  const world = await greenWorld(t, 'required');
  const green = await verifyGreen(world);
  await acceptScreens(world);
  // Another delivery lands first.
  const other = world.commitOn(
    world.base,
    { 'src/other.ts': 'export const other = 1;\n' },
    'Other',
  );
  git(world.work, ['push', '--quiet', world.bare, `${other}:refs/heads/main`]);
  assert.equal(await world.run(withGreen(world, green)), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'merge_refused');
  assert.equal(line.decision.decision, 'merge');
  assert.deepEqual(line.merge, { refused: 'stale_base' });
  assert.equal(world.main(), other);
  assert.equal((await world.vcs.read(7)).state, 'ready');
});

test('an observing gate with a green, accepted delivery would merge and merges nothing', async (t) => {
  const world = await greenWorld(t, 'observing');
  const green = await verifyGreen(world);
  await acceptScreens(world);
  assert.equal(await world.run(withGreen(world, green)), EXIT.passed);
  const line = world.last();
  assert.equal(line.outcome, 'observed');
  assert.equal(line.decision.decision, 'would-merge');
  assert.deepEqual(line.decision.disclosures, ['observing-no-merge-guarantee']);
  assert.equal(line.merge, null);
  assert.equal(world.main(), world.base);
});
