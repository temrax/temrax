import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateCure } from '../src/cures.ts';
import { commit, stock } from './support/criteria.ts';
import { project, report, step } from './support/delivery-reviews.ts';
import { API_MODEL } from './support/review-platform.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const noReview =
  'Not verified: this project requires a review, and none is recorded. Nothing was merged.';

test('a missing or stale review names the file, and only the current approval counts', async (t) => {
  const p = await project(t);
  commit(p.work, stock, report);
  const missing = await p.delivery.deliver();
  assert.ok(missing.answer.hint?.startsWith(noReview), JSON.stringify(missing.answer));
  assert.ok(missing.answer.hint?.includes(step), JSON.stringify(missing.answer));
  assert.equal(await p.review(false), 'written');
  commit(p.work, 'Criterion units-after: two items must still be in stock => 2');
  const stale = await p.delivery.deliver();
  assert.ok(stale.answer.hint?.includes(step), JSON.stringify(stale.answer));
  assert.ok(!stale.answer.hint.includes(noReview));
  assert.equal(stale.answer.decision.reasons[0].code, 'record_stale');
  assert.equal(await p.review(true), 'written');
  assert.equal(await p.review(true), 'current');
  const { answer, exit } = await p.delivery.deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.deepEqual(p.recorded(), { request: true });
  assert.deepEqual(answer.decision.models, [API_MODEL]);
  assert.equal(answer.proof.state, 'verified');
  assert.deepEqual(p.calls, [API_MODEL, API_MODEL]);
  assert.equal(p.delivery.calls.requests, 0);
});

test('without a named criterion the proof cannot tell whether the reviewer saw the words', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Criterion none: only a dependency update', report);
  assert.equal(await p.review(true), 'written');
  const { answer, exit } = await p.delivery.deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.match(answer.message, /no result was named \(only a dependency update\)/u);
  assert.doesNotMatch(answer.message, /The review did not see the user's own words/u);
  assert.deepEqual(p.recorded(), { request: false });
  assert.deepEqual(p.calls, [API_MODEL]);
});

test('only a missing review can say none is recorded', () => {
  const role = 'review';
  const required = { assignments: [{ role }] };
  const duties = { reviewers: [role], planners: [] };
  const missing = { required, reasons: [{ code: 'assignment_missing', role }] };
  const old =
    'This change needs a current review of the role "review". Run temrax review run, then temrax deliver again.';
  assert.equal(gateCure(missing, duties), old);
  assert.equal(
    gateCure(missing, duties, true),
    noReview +
      ' This change needs a current review of the role "review". ' +
      step +
      ', then temrax deliver again.',
  );
  const partial = {
    ...missing,
    required: { assignments: [{ role: 'first' }, { role }] },
    models: [API_MODEL],
  };
  const next = gateCure(partial, { ...duties, reviewers: ['first', role] }, true);
  assert.ok(next?.includes(step));
  assert.ok(!next?.includes(noReview));
  const plan = gateCure(missing, { reviewers: [], planners: [role] }, true);
  assert.ok(!plan?.includes(noReview));
});
