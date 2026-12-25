// `temrax gate` end to end on a real green record (REQ-GATE-001, -009; support/gate-green.ts):
// green merges exactly the head. A green delivery that merges nothing is in
// gate-green-unmerged.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ownCheckout } from '../src/checkout-owner.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { DIGEST, greenWorld, verifyGreen, acceptScreens, withGreen } from './support/gate-green.ts';

test('a single-user run without a contract or approval supplies every receipt to the gate', async (t) => {
  const world = await greenWorld(t, 'required');
  const args = [
    'verify',
    'run',
    '--repository',
    world.checkout,
    '--base',
    world.base,
    '--git',
    gitPath(),
  ];
  assert.equal(await world.run(args), EXIT.passed, JSON.stringify(world.last()));
  const { green, counts } = world.last();
  assert.match(green, DIGEST);
  assert.ok(counts.obligations > 0);
  assert.equal(counts.fresh, counts.obligations);
  assert.equal(counts.passed, counts.obligations);
  const gate = withGreen(world, green);
  gate.splice(gate.indexOf('--contract'), 2);
  // While a verification owns the checkout, the gate neither judges in it nor merges.
  const beside = await ownCheckout(world.host, world.checkout, async () => ({
    exit: await world.run(gate),
    refusal: world.last().refusal,
  }));
  assert.deepEqual(beside, { exit: EXIT.refused, refusal: 'checkout_busy' });
  assert.equal(world.main(), world.base);
  assert.equal(await world.run(gate), EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.main(), world.head);
});

test('green: a verified, accepted delivery merges exactly its head through the gate', async (t) => {
  const world = await greenWorld(t, 'required');
  const green = await verifyGreen(world);
  // Twin first: without the acceptance the gate blocks and nothing merges.
  assert.equal(await world.run(withGreen(world, green)), EXIT.domainBlocked);
  const blocked = world.last();
  assert.deepEqual(
    blocked.decision.reasons.map((reason: { code: string }) => reason.code),
    ['acceptance_missing'],
  );
  assert.equal(world.main(), world.base);
  await acceptScreens(world);
  assert.equal(await world.run(withGreen(world, green)), EXIT.passed, JSON.stringify(world.last()));
  const merged = world.last();
  assert.equal(merged.outcome, 'merged');
  assert.equal(merged.decision.decision, 'merge');
  assert.deepEqual(merged.decision.reasons, []);
  assert.deepEqual(merged.merge, { outcome: 'merged', state: 'merged' });
  assert.equal(world.main(), world.head);
  assert.equal(merged.tree, git(world.bare, ['rev-parse', `${world.head}^{tree}`]));
});
