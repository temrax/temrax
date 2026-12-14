// Counts are evidence. A bad inventory still stops the run (REQ-VERIFY-016).
import assert from 'node:assert/strict';
import test from 'node:test';
import { countCases } from '../src/index.ts';
import {
  inventoryAnswer,
  passing,
  verificationWorld,
  type VerificationWorld,
} from './support/verification.ts';

const started = (world: VerificationWorld) => world.witnessed.length;

test('a missing case inventory blocks before anything starts; a listed one starts', async (t) => {
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  for (const missing of [
    inventoryAnswer(world.world.plan, { beta: 'failed' }),
    { outcome: 'refused', reason: 'tool_failed' } as const,
    { outcome: 'invalid', reason: 'transport_failed' } as const,
    // An answer for other steps than the plan's test steps.
    {
      outcome: 'answered',
      output: { steps: [...(answer.outcome === 'answered' ? answer.output.steps : [])].reverse() },
    } as const,
  ]) {
    const verification = await world.verify(missing, approval.digest, passing());
    assert.equal(verification.result.verdict, 'blocked');
    assert.equal(verification.result.reason, 'inventory_missing');
    assert.equal(verification.stopped, 'inventory');
    assert.equal(verification.green, null);
  }
  assert.equal(started(world), 0, 'nothing started');
  const twin = await world.verify(answer, approval.digest, passing());
  assert.equal(twin.result.verdict, 'passed');
  assert.ok(started(world) > 0);
});

test('a larger current inventory starts without approval for the increase', async (t) => {
  const world = await verificationWorld(t, { verify: { growthApproval: 0 } });
  const plan = world.world.plan;
  const basis = await world.approveCounted(inventoryAnswer(plan, { alpha: 1, beta: 1 }));
  const input = inventoryAnswer(plan, { alpha: 7, beta: 5 });
  const counted = countCases(plan, input);
  assert.equal(counted.outcome, 'counted');
  assert.equal(counted.inventory.total, 12);
  const approval = await world.approveCounted(input, {
    growth: { initial: basis.scaffoldDigest, previous: null, decision: 'within', approver: null },
  });
  const run = await world.verify(input, approval.digest, passing({ alpha: 7, beta: 5 }));
  assert.equal(run.result.verdict, 'passed');
  assert.ok(run.green);
  assert.equal(run.result.counts.cases, 12);
});
