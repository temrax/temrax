import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPredicate, mergedWithRouterApprovalPredicate } from '../src/index.ts';
import { reviewRound } from './support/events.ts';

test('a router-only approval counts only under the interim rule without contrary bindings', () => {
  const delivery = '7';
  const mergedAt = '2026-01-02T10:00:00Z';
  const merge = {
    delivery,
    mergedAt,
    pullRequest: 7,
    base: '1'.repeat(40),
    commit: '2'.repeat(40),
    tree: '3'.repeat(40),
  };
  const facts = { delivery, merges: [merge] };
  const review = reviewRound(2, delivery, mergedAt, merge.base, '4'.repeat(40));
  const router = [review[0]!];
  const interim = mergedWithRouterApprovalPredicate;
  assert.equal(interim.judge(facts, router).checked, true);
  assert.equal(defaultPredicate.judge(facts, router).checked, false);
  assert.deepEqual(interim.judge(facts, review).reasons, ['pinned_approval_missing']);
  assert.equal(
    interim.judge(facts, [reviewRound(1, delivery, mergedAt, merge.base, merge.commit)[0]!])
      .checked,
    false,
  );
  assert.equal(
    interim.judge(facts, [reviewRound(2, '8', mergedAt, merge.base, merge.commit)[0]!]).checked,
    false,
  );
});
