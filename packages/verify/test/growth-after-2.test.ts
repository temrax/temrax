// Case totals come from the run that produced the receipts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';

test('repeating the same plan reports the new case count without reading an earlier run', async (t) => {
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const unlisted = inventoryAnswer(world.world.plan, {
    alpha: 'not_listable',
    beta: 'not_listable',
  });
  const own = await world.approveCounted(unlisted);
  const first = await world.verify(unlisted, own.digest, passing({ alpha: 5, beta: 5 }));
  assert.equal(first.result.verdict, 'passed');
  // The same head and approval again, with many more cases in the reports.
  const grown = await world.verify(unlisted, own.digest, passing({ alpha: 50, beta: 5 }));
  assert.equal(grown.result.verdict, 'passed');
  assert.equal(first.result.counts.cases, 10);
  assert.equal(grown.result.counts.cases, 55);
  assert.ok(grown.green && grown.green !== first.green);
});
