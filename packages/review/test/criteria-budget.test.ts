import assert from 'node:assert/strict';
import test from 'node:test';
import { roundBudget, type RoundWork } from '../src/budget.ts';

const work: RoundWork = {
  repository: 'org/project',
  role: 'code-review',
  operation: 'review',
  order: '1'.repeat(64),
  pullRequest: 1,
  judged: [{ path: 'a.ts', base: '2'.repeat(64), candidate: '3'.repeat(64) }],
  criteria: '4'.repeat(64),
  request: '5'.repeat(64),
};
const past = { ...work, digest: '6'.repeat(64) };
test('replacement links stay fixed and a changed request or criterion consumes one unit', () => {
  const same = { ...work, pullRequest: 2 };
  const kept = roundBudget(same, [past]);
  assert.equal(kept.units, 1);
  assert.deepEqual(kept.history, [past.digest]);
  for (const change of [
    { criteria: '7'.repeat(64) },
    { request: '8'.repeat(64) },
    { criteria: null },
    { request: null },
    { criteria: '7'.repeat(64), request: '8'.repeat(64) },
  ]) {
    const changed = roundBudget({ ...same, ...change }, [past]);
    assert.deepEqual(changed.links, kept.links);
    assert.deepEqual(changed.history, kept.history);
    assert.equal(changed.units, 2);
  }
});
