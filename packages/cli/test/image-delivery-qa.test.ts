// QA IMAGE demand binding during delivery: finished effective counting plans vs non-counting plans.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverProject } from '../src/deliver.ts';
import { storeQa } from '../src/qa.ts';
import { sha256 } from '../src/qa-order.ts';
import { roleResult } from '../../gate/test/support/world.ts';
import { setup } from './support/delivery.ts';
import { NAME, PULL } from './support/gate-world.ts';
import { fixture } from './support/image-delivery.ts';
import { baseConfig, hero, requests, tool } from './support/image-reports.ts';
import { orderHash, templateBody } from './support/qa-order.ts';
import { MODEL } from './support/world.ts';

test('Q3–Q6 & Gap 7: only a finished effective counting QA plan binds; owner_needed, blocked and stale plans do not bind', async (t) => {
  const f = await fixture(t, {}, true);
  const { id, picture, expectation } = hero;
  const demand = 'finished\nIMAGE ' + JSON.stringify({ id, picture, expectation });

  // Gap 7: non-counting plans (owner_needed, blocked, stale request digest) must NOT bind
  // their IMAGE demand; delivery passes imageDelivery and reaches the gate's own QA reason.
  await f.plan(demand, { state: 'owner_needed' });
  const ownerNeeded = await f.deliver(null).catch(() => f.last());
  assert.equal(ownerNeeded.reason, undefined);
  assert.equal(ownerNeeded.decision?.reasons?.[0]?.code, 'result_owner_needed');

  const f2 = await fixture(t, {}, true);
  await f2.plan(demand, { state: 'blocked' });
  const blockedPlan = await f2.deliver(null).catch(() => f2.last());
  assert.equal(blockedPlan.reason, undefined);
  assert.equal(blockedPlan.decision?.reasons?.[0]?.code, 'result_blocked');

  const f3 = await fixture(t, {}, true);
  await f3.plan(demand, { request: 'a'.repeat(64) });
  const stalePlan = await f3.deliver(null).catch(() => f3.last());
  assert.equal(stalePlan.reason, undefined);
  assert.equal(stalePlan.decision?.reasons?.[0]?.code, 'record_stale');

  const f4 = await fixture(t, {}, true);
  await f4.plan('finished');
  await f4.plan(demand);
  await f4.deliver('image_demand_missing');
  f4.change(requests());
  await f4.deliver('image_check_required');
  await f4.check('yes');
  await f4.plan('finished\nIMAGE {}');
  await f4.deliver('image_demand_invalid');
  await f4.plan('finished', { diff: sha256(demand) });
  await f4.deliver('image_demand_unreadable');
  await f4.plan(demand);
  await f4.deliver(null);

  // B10: a superseded Round 1 IMAGE demand replaced by a plain Round 2 finished plan merges cleanly without image checks.
  const f5 = await fixture(t, {}, true);
  await f5.plan(demand);
  await f5.plan('finished');
  await f5.deliver(null);
});

test('Pre-round Major 1: deliver binds imageDelivery and gateVerified to one order snapshot and rechecks moved role-result refs', async (t) => {
  const { id, picture, expectation } = hero;
  const demand = 'finished\nIMAGE ' + JSON.stringify({ id, picture, expectation });
  const writePlan = async (repo: { repository: string; git: string }, base: string) => {
    const original = roleResult({ repository: NAME, pullRequest: PULL, base, head: base });
    await storeQa(
      repo,
      {
        ...original,
        state: 'finished',
        profile: {
          ...original.profile,
          requested: 'claude-review',
          used: {
            id: 'claude-review',
            provider: 'anthropic',
            family: 'claude',
            model: MODEL,
            effort: 'high',
          },
        },
        binding: { ...original.binding, request: orderHash, diff: sha256(demand) },
      },
      demand,
    );
  };

  // 1A: Order TOCTOU — stale PR body on call 1, matching PR body on call 2 must NEVER merge.
  const orderRace = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, true)),
  });
  await writePlan(orderRace.target.repo, orderRace.world.base);
  const orderBaseHost = orderRace.hostFor([orderRace.row]);
  let orderCalls = 0;
  const orderHost = {
    ...orderBaseHost,
    github: () => ({
      run: (async (args, input, limit) => {
        if (args[3] === 'repos/' + NAME + '/pulls/7') {
          orderCalls++;
          const body = orderCalls === 1 ? 'Old PR body before edit' : templateBody;
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ title: 'V9.9 TITLE-MARK', body })),
          };
        }
        return orderBaseHost.github!(orderRace.target.gh).run(args, input, limit);
      }) as typeof orderRace.service.runner.run,
    }),
  };
  const orderExit = await deliverProject(orderHost, {
    ...orderRace.target,
    head: orderRace.row.head,
  });
  const orderResult = JSON.parse(orderRace.world.world.lines.at(-1)!);
  assert.equal(orderExit, 1, JSON.stringify(orderResult));
  assert.equal(orderCalls, 1, 'gateVerified must reuse imageDelivery order digest');
  assert.deepEqual(orderRace.service.advances(), []);
  assert.equal(orderResult.outcome, 'blocked');
  assert.equal(orderResult.decision?.reasons?.[0]?.code, 'record_stale');

  // 1B: Role-result ref TOCTOU — finished QA plan with IMAGE demand lands after imageDelivery
  // reads refs/temrax/role-result and before gateVerified judges -> blocked with image_demand_missing,
  // zero merge decision stored, zero GitHub writes.
  const refRace = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, true)),
  });
  const refBaseHost = refRace.hostFor([refRace.row]);
  let refOrderCalls = 0;
  let injected = false;
  const refHost = {
    ...refBaseHost,
    github: () => ({
      run: (async (args, input, limit) => {
        if (args[3] === 'repos/' + NAME + '/pulls/7') {
          refOrderCalls++;
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ title: 'V9.9 TITLE-MARK', body: templateBody })),
          };
        }
        if (refOrderCalls >= 1 && !injected) {
          injected = true;
          await writePlan(refRace.target.repo, refRace.world.base);
        }
        return refBaseHost.github!(refRace.target.gh).run(args, input, limit);
      }) as typeof refRace.service.runner.run,
    }),
  };
  const refExit = await deliverProject(refHost, {
    ...refRace.target,
    head: refRace.row.head,
  });
  const refResult = JSON.parse(refRace.world.world.lines.at(-1)!);
  assert.equal(injected, true);
  assert.equal(refExit, 1, JSON.stringify(refResult));
  assert.equal(refOrderCalls, 1, 'recheck on same base must reuse order digest');
  assert.deepEqual(refRace.service.advances(), []);
  assert.equal(refResult.outcome, 'blocked');
  assert.equal(refResult.reason, 'image_demand_missing');
  assert.equal(refResult.picture, picture);
  assert.equal(refResult.decision, undefined);

  // 1C: Valid counterpart — matching passing image check merges cleanly with only one order read.
  const valid = await fixture(t, requests(), true);
  await valid.plan(demand);
  await valid.deliver('image_check_required');
  await valid.check('yes');
  const merged = await valid.deliver(null);
  assert.equal(merged.outcome, 'merged');
  assert.equal(merged.imageChecks?.claims?.length, 1);
});
