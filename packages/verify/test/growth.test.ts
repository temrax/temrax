// Case growth before the start (REQ-VERIFY-016): the threshold, the dimensions, a missing
// inventory and the basis an approval names. Each rule has a case pair; fixtures are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countCases,
  grewPast,
  growthBeforeStart,
  growthOf,
  inventoryCounts,
  planBinding,
  planScaffold,
  recordDigest,
  storeApproval,
  type GrowthHistory,
} from '../src/index.ts';
import { approvalOf } from './support/approved.ts';
import {
  inventoryAnswer,
  passing,
  verificationWorld,
  type VerificationWorld,
} from './support/verification.ts';
import { toyContract } from './support/world.ts';

const architect = { role: 'architect', profile: 'toy-architect' };
const started = (world: VerificationWorld) => world.witnessed.length;

test('the growth threshold: exactly at it is no growth, above it and from zero to positive is', () => {
  assert.equal(grewPast(5, 6, 20), false);
  assert.equal(grewPast(5, 7, 20), true);
  assert.equal(grewPast(10, 12, 20), false);
  assert.equal(grewPast(10, 13, 20), true);
  assert.equal(grewPast(0, 0, 20), false);
  assert.equal(grewPast(0, 1, 20), true);
  assert.equal(grewPast(0, 1, 100000), true);
  assert.equal(grewPast(7, 3, 0), false);
  assert.equal(grewPast(3, 3, 0), false);
  assert.equal(grewPast(3, 4, 0), true);
  // Exact for counts near 2^53: no rounding in the comparison.
  assert.equal(grewPast(2 ** 52, 2 ** 52 + 1, 0), true);
  assert.equal(grewPast(2 ** 52, 2 ** 52, 0), false);
});

test('growth is judged in total, per test kind and per group, each found on either side', () => {
  const basis = inventoryCounts({
    total: 10,
    kinds: [{ testKind: 'unit', cases: 10 }],
    groups: [
      { group: 'one', cases: 10 },
      { group: 'two', cases: 0 },
    ],
  });
  const within = inventoryCounts({
    total: 12,
    kinds: [{ testKind: 'unit', cases: 12 }],
    groups: [
      { group: 'one', cases: 12 },
      { group: 'two', cases: 0 },
    ],
  });
  assert.deepEqual(growthOf(basis, within, 20), []);
  const grown = inventoryCounts({
    total: 12,
    kinds: [
      { testKind: 'unit', cases: 11 },
      { testKind: 'e2e', cases: 1 },
    ],
    groups: [
      { group: 'one', cases: 11 },
      { group: 'two', cases: 1 },
    ],
  });
  assert.deepEqual(
    growthOf(basis, grown, 20).map((entry) => [entry.dimension, entry.name]),
    [
      ['kind', 'e2e'],
      ['group', 'two'],
    ],
  );
});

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

test('growth before the start: at the threshold the plan starts, above it nothing starts', async (t) => {
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const plan = world.world.plan;
  const basis = await world.approveCounted(inventoryAnswer(plan, { alpha: 5, beta: 5 }));
  const compared = (decision: 'within' | 'approved') =>
    decision === 'within'
      ? {
          growth: {
            initial: basis.scaffoldDigest,
            previous: basis.scaffoldDigest,
            decision,
            approver: null,
          },
        }
      : {
          growth: {
            initial: basis.scaffoldDigest,
            previous: basis.scaffoldDigest,
            decision,
            approver: architect,
          },
        };
  // 5 + 5 -> 6 + 6: every dimension exactly at 20 %.
  const at = inventoryAnswer(plan, { alpha: 6, beta: 6 });
  const atThreshold = await world.approveCounted(at, compared('within'));
  const held = await world.verify(at, atThreshold.digest, passing());
  assert.equal(held.result.verdict, 'passed');
  assert.deepEqual(held.growth, { outcome: 'passed', growth: [] });
  const before = started(world);
  // 5 -> 7 in the alpha group: above the threshold, though the total (12) is at it.
  const above = inventoryAnswer(plan, { alpha: 7, beta: 5 });
  const grown = await world.approveCounted(above, compared('within'));
  const refused = await world.verify(above, grown.digest, passing());
  assert.equal(refused.result.verdict, 'blocked');
  assert.equal(refused.result.reason, 'growth_unapproved');
  assert.equal(refused.stopped, 'growth');
  assert.equal(refused.green, null);
  assert.equal(started(world), before, 'nothing started');
  assert.deepEqual(
    refused.growth?.growth.map((entry) => [
      entry.dimension,
      entry.name,
      entry.basis,
      entry.current,
    ]),
    [['group', 'toy-alpha', 5, 7]],
  );
  // The same growth with an approver starts.
  const approved = await world.approveCounted(above, compared('approved'));
  const ran = await world.verify(above, approved.digest, passing());
  assert.equal(ran.result.verdict, 'passed');
});

test('growth from zero to positive needs an approver', async (t) => {
  const world = await verificationWorld(t);
  const plan = world.world.plan;
  const basis = await world.approveCounted(inventoryAnswer(plan, { beta: 0 }));
  const growth = {
    initial: basis.scaffoldDigest,
    previous: null,
    decision: 'within' as const,
    approver: null,
  };
  const answer = inventoryAnswer(plan, { beta: 1 });
  const zero = await world.approveCounted(answer, { growth });
  const refused = await world.verify(answer, zero.digest, passing());
  assert.equal(refused.result.reason, 'growth_unapproved');
  assert.equal(started(world), 0);
  const twin = await world.approveCounted(inventoryAnswer(plan, { beta: 0 }), {
    growth: { ...growth },
  });
  // Unchanged zero is no growth (the twin's own scaffold equals the basis, so it is the basis).
  const ran = await world.verify(inventoryAnswer(plan, { beta: 0 }), twin.digest, passing());
  assert.equal(ran.growth?.outcome, 'passed');
});

test('a basis the store does not hold is a missing inventory, one of another package unapproved', async (t) => {
  const world = await verificationWorld(t);
  const plan = world.world.plan;
  const answer = inventoryAnswer(plan);
  const missing = await world.approveCounted(answer, {
    growth: { initial: 'f'.repeat(64), previous: null, decision: 'within', approver: null },
  });
  const unknown = await world.verify(answer, missing.digest, passing());
  assert.equal(unknown.result.reason, 'inventory_missing');
  // A scaffold of another package, stored with its own records.
  const contract = toyContract({ package: 'TOY-2' });
  const binding = planBinding({
    head: world.world.head,
    tree: world.world.toy.run('rev-parse', 'HEAD^{tree}'),
    base: plan.base,
    contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const count = countCases(plan, answer);
  assert.equal(count.outcome, 'counted');
  const foreign = planScaffold({
    binding,
    basePlan: plan,
    inventory: count.outcome === 'counted' ? count.inventory : (undefined as never),
  });
  await storeApproval(world.world.store, {
    contract,
    basePlan: plan,
    scaffold: foreign,
    approval: approvalOf(foreign),
  });
  const named = await world.approveCounted(answer, {
    growth: { initial: recordDigest(foreign), previous: null, decision: 'within', approver: null },
  });
  const other = await world.verify(answer, named.digest, passing());
  assert.equal(other.result.reason, 'growth_unapproved');
  assert.equal(started(world), 0);
  // The twin: the basis is the plan's own initial scaffold.
  const own = await world.approveCounted(answer);
  assert.equal((await world.verify(answer, own.digest, passing())).result.verdict, 'passed');
});

test('the server history in place of the store: V stops before its first obligation on every growth G blocks', async (t) => {
  // Row M7.6b: on the server the basis comes from the queue run's history, chosen by package. Each
  // growth case runs V's verification with that history and puts G's decision beside it: the same
  // function on the same basis and scaffold, so V stops exactly where G blocks. The approval names
  // a basis the store does not hold: were the history not used, every case would be a missing
  // inventory.
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const plan = world.world.plan;
  const found = async (cases: Record<string, number>): Promise<GrowthHistory> => {
    const basis = await world.approveCounted(inventoryAnswer(plan, cases));
    return {
      basis: {
        outcome: 'found',
        scaffolds: [{ digest: basis.scaffoldDigest, scaffold: basis.scaffold }],
      },
      runs: [],
    };
  };
  const missing: GrowthHistory = { basis: { outcome: 'missing', digests: [] }, runs: [null] };
  const cases: readonly [string, () => Promise<GrowthHistory>, Record<string, number>, string][] = [
    ['zero to positive', () => found({ beta: 0 }), { beta: 1 }, 'growth_unapproved'],
    [
      'above the threshold',
      () => found({ alpha: 5, beta: 5 }),
      { alpha: 7, beta: 5 },
      'growth_unapproved',
    ],
    [
      'exactly at the threshold',
      () => found({ alpha: 5, beta: 5 }),
      { alpha: 6, beta: 6 },
      'passed',
    ],
    ['no growth', () => found({ alpha: 5, beta: 5 }), { alpha: 5, beta: 5 }, 'passed'],
    ['a missing basis (no donor, or expired)', async () => missing, {}, 'inventory_missing'],
  ];
  for (const [label, history, current, expected] of cases) {
    const basis = await history();
    const answer = inventoryAnswer(plan, current);
    for (const decision of ['within', 'approved'] as const) {
      const growth =
        decision === 'within'
          ? { initial: 'f'.repeat(64), previous: null, decision, approver: null }
          : { initial: 'f'.repeat(64), previous: null, decision, approver: architect };
      const approval = await world.approveCounted(answer, { growth });
      const before = started(world);
      const verification = await world.verify(
        answer,
        approval.digest,
        passing(),
        undefined,
        undefined,
        undefined,
        basis,
      );
      // G's decision on the same basis and the same server scaffold.
      const g = growthBeforeStart(
        approvalOf(approval.scaffold, { growth }),
        approval.scaffold,
        basis.basis,
        20,
      );
      const outcome = decision === 'approved' ? 'passed' : expected;
      assert.equal(
        g.outcome === 'passed' ? 'passed' : g.reason,
        outcome,
        `G, ${label}, ${decision}`,
      );
      if (outcome === 'passed') {
        assert.equal(verification.result.verdict, 'passed', `V, ${label}, ${decision}`);
        assert.ok(started(world) > before, `V started, ${label}, ${decision}`);
      } else {
        assert.equal(verification.result.verdict, 'blocked', `V, ${label}`);
        assert.equal(verification.result.reason, outcome, `V, ${label}`);
        assert.equal(verification.stopped, 'growth', `V, ${label}`);
        assert.equal(verification.green, null);
        assert.equal(started(world), before, `nothing started, ${label}`);
      }
    }
  }
});
