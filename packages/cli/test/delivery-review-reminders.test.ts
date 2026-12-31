import assert from 'node:assert/strict';
import { test } from 'node:test';
import { criteriaStop } from '../src/cures.ts';
import { commit, stock } from './support/criteria.ts';
import { project, report, step } from './support/delivery-reviews.ts';
import { API_MODEL } from './support/review-platform.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('an existing reminder includes the review before the last step and does not repeat', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Work', report);
  const first = await p.delivery.deliver();
  assert.equal(first.answer.reason, 'criteria_missing');
  assert.equal(first.answer.next.at(-2), step + '.');
  assert.equal(first.answer.next.at(-3), 'Commit and push.');
  assert.match(first.answer.next.at(-1), /^Run "temrax deliver" again\./u);
  const second = await p.delivery.deliver();
  assert.ok(second.answer.hint?.includes(step), JSON.stringify(second.answer));
  assert.equal(second.answer.decision.reasons[0].code, 'assignment_missing');
});

test('following the reminder reviews the pushed criteria once and then delivers', async (t) => {
  const p = await project(t, false, true);
  commit(p.work, 'Work', report);
  const { answer } = await p.delivery.deliver();
  assert.equal(answer.reason, 'criteria_missing');
  assert.deepEqual(answer.next.slice(-3), [
    'Commit and push.',
    step + '.',
    'Run "temrax deliver" again. Temrax compares both values as text: 107.7 is not 107.70.',
  ]);
  commit(p.work, stock);
  assert.equal(await p.review(true), 'written');
  const result = await p.delivery.deliver();
  assert.equal(result.exit, 0, JSON.stringify(result.answer));
  assert.equal(result.answer.proof.state, 'verified');
  assert.deepEqual(p.calls, [API_MODEL]);
  assert.equal(p.delivery.calls.requests, 0);
});

test('a history-only stop does not ask for another review after the fetch', () => {
  const cut = {
    incomplete: true,
    missing: false,
    unreadable: [],
    tests: [],
    files: [],
    later: false,
  };
  const steps = (missing: boolean, review: boolean) =>
    criteriaStop({ ...cut, missing }, { adapter: 'node' }, false, review).next;
  assert.deepEqual(steps(false, true), [
    'Run "git fetch --unshallow", then "temrax deliver" again.',
  ]);
  assert.ok(steps(true, true).includes(step + '.'));
  assert.ok(!steps(true, false).some((line) => line.includes('--request-file')));
});
