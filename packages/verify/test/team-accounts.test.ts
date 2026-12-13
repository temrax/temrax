// The protected base decides whether an approval can count, regardless of its declared mode.
import assert from 'node:assert/strict';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { fromVersion5, resolveConfig } from '@temrax/core/config';
import type { PlanApprovalV3 } from '@temrax/schema/verify';
import {
  admitPlan,
  approvalAccountAllowed,
  checkApproval,
  isConfirmation,
  serverApproval,
  storeApproval,
  storedConfirmations,
} from '../src/index.ts';
import { toyWorld, approvalOf } from './support/approved.ts';

test('team admission and confirmation lookup require an account, including in a mixed store', async (t) => {
  const configuration = { schemaVersion: 5, ...teamProject };
  const config = resolveConfig({ project: JSON.stringify(configuration) });
  const world = await toyWorld(t, { configuration });
  const { store, contract, plan, scaffold } = world;
  const old = approvalOf(scaffold);
  const subject = { base: world.base, head: world.head, tree: scaffold.binding.tree };
  const actor = { role: 'architect', profile: 'toy-architect', account: 'toy-owner' } as const;
  const approval: PlanApprovalV3 = {
    ...old,
    schemaVersion: 3,
    mode: 'team',
    approver: actor,
    subject: null,
    growth: { initial: old.scaffold, previous: null, decision: 'within', approver: null },
  };
  assert.ok(fromVersion5(config));
  const bot = { ...actor, account: 'toy-owner[bot]' };
  const injected = {
    ...config,
    mergeGovernance: { ...config.mergeGovernance, approvers: ['Toy-Owner', bot.account] },
  };
  const growth = { ...approval.growth, decision: 'approved', approver: actor } as const;
  assert.ok(approvalAccountAllowed({ ...approval, growth }, injected));
  assert.equal(approvalAccountAllowed({ ...approval, approver: bot }, injected), false);
  assert.equal(
    approvalAccountAllowed({ ...approval, growth: { ...growth, approver: bot } }, injected),
    false,
  );
  const bundle = { contract, basePlan: plan, scaffold };
  const lookup = () => storedConfirmations(store, subject, old.binding.contract, config);
  const legacy = await storeApproval(store, {
    ...bundle,
    approval: { ...old, schemaVersion: 2, mode: 'team', subject },
  });
  for (const digest of [world.admission().approval, legacy]) {
    const result = await admitPlan(world.admission({ approval: digest }));
    assert.ok(
      result.outcome === 'refused' && result.reason === 'unsupported_mode',
      JSON.stringify(result),
    );
  }
  const approved = await storeApproval(store, { ...bundle, approval });
  const admitted = await admitPlan(world.admission({ approval: approved }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  assert.deepEqual(await lookup(), []);
  const confirmation = { ...approval, subject };
  const digest = await storeApproval(store, { ...bundle, approval: confirmation });
  assert.deepEqual(await lookup(), [digest]);
  assert.ok(isConfirmation(confirmation, config));

  // Use the very same binding and decisions to isolate the protected operating mode.
  const single = resolveConfig();
  const context = {
    ...bundle,
    config: single,
    binding: scaffold.binding,
    evidenceLine: async () => true,
  };
  const singleConfirmation = { ...old, schemaVersion: 2, subject } as const;
  assert.ok((await checkApproval(old, context)).valid);
  assert.ok(isConfirmation(singleConfirmation, single));
  for (const record of [approval, confirmation]) {
    assert.deepEqual(await checkApproval(record, context), {
      valid: false,
      reason: 'unsupported_mode',
    });
  }
  assert.equal(isConfirmation(confirmation, single), false);
  // A caller without the base configuration cannot use either format at runtime.
  for (const record of [singleConfirmation, confirmation]) {
    assert.equal(isConfirmation(record, undefined as never), false);
    assert.deepEqual(await checkApproval(record, { ...context, config: undefined as never }), {
      valid: false,
      reason: 'unsupported_mode',
    });
  }
  const derived = serverApproval(confirmation, scaffold, {
    head: world.head,
    plannedAt: old.approvedAt,
    basis: { case: 'first', initial: null, previous: null },
  });
  assert.equal(derived.schemaVersion, 3);
  assert.deepEqual(derived.approver, actor);
});
