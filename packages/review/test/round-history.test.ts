// Reference counts from the order. Only the proposed entry changes between twins.
import assert from 'node:assert/strict';
import test from 'node:test';
import { roundBudget, type RoundWork } from '../src/index.ts';

const original: RoundWork = {
  repository: 'example/project',
  role: 'code-review',
  operation: 'review',
  pullRequest: 4,
  order: 'order',
  judged: [
    { path: 'a', base: 'old', candidate: 'new' },
    { path: 'hidden/', base: null, candidate: 'one' },
  ],
};
const first = { ...original, digest: 'first' };
test('one unit for either judged side or a withheld item, zero for other inputs', () => {
  const [a, hidden] = original.judged;
  const refreshed = { ...original, head: 'new', profile: 'new', dependencies: ['other'] };
  for (const [unit, delta] of [
    [refreshed, []],
    [{ ...original, judged: [hidden!, a!] }, []],
    [{ ...original, judged: [{ ...a!, base: 'other' }, hidden!] }, ['a']],
    [{ ...original, judged: [a!, { ...hidden!, candidate: 'two' }] }, ['hidden/']],
    [{ ...original, judged: [a!] }, ['hidden/']],
    [{ ...original, judged: [] }, ['a', 'hidden/']],
  ] as const) {
    const budget = roundBudget(unit, [first]);
    assert.deepEqual(budget.delta, delta);
    assert.equal(budget.units, delta.length === 0 ? 1 : 2);
  }
});

test('returning to the same path after several replacements retains intervening charges', () => {
  const second = { ...first, digest: 'second', pullRequest: 5, judged: first.judged.slice(1) };
  const third = {
    ...second,
    digest: 'third',
    pullRequest: 6,
    judged: [{ path: 'hidden/', base: null, candidate: 'two' }],
  };
  const history = [first, { ...second, operation: 'role' as const, digest: 'role' }, second, third];
  const back = roundBudget({ ...original, pullRequest: 7 }, history);
  assert.equal(back.units, 4);
  assert.deepEqual(back.history, ['first', 'second', 'third']);
});
