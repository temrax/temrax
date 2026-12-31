// QA IMAGE demand binding during delivery: finished effective counting plans vs non-counting plans.
import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../src/qa-order.ts';
import { fixture } from './support/image-delivery.ts';
import { hero, requests } from './support/image-reports.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
