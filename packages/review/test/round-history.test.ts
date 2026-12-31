// Reference counts from the order. Only the proposed entry changes between twins.
import assert from 'node:assert/strict';
import test from 'node:test';
import { roundBudget, roundUsage, type RoundWork } from '../src/index.ts';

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

test('status counts completed units before the proposed review, including unchanged replacements', () => {
  const replacement = { ...original, pullRequest: 5 };
  const edited = { ...replacement, judged: original.judged.slice(1) };
  const second = { ...edited, digest: 'second' };
  assert.equal(roundUsage(original, []).used, 0);
  assert.equal(roundUsage(replacement, [first]).used, 1);
  assert.equal(roundUsage(edited, [first]).used, 1);
  assert.equal(roundUsage(edited, [first, second]).used, 2);
  assert.equal(roundUsage(replacement, [{ ...first, landed: true }]).used, 0);
});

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

test('a round reopened by another corrected file costs one unit, now and later', () => {
  const corrected = [{ path: 'note', base: null, candidate: 'fixed' }];
  const now = roundBudget({ ...original, corrected }, [first]);
  assert.deepEqual([now.units, now.delta], [2, ['note']]);
  const second = { ...first, digest: 'second', reopened: true };
  assert.equal(roundBudget(original, [first, second]).units, 2);
  assert.equal(roundBudget({ ...original, corrected }, [first, second]).units, 3);
  // A judged edit in the same step is still one unit.
  const edited = [{ path: 'a', base: 'old', candidate: 'newer' }, original.judged[1]!];
  const both = roundBudget({ ...original, judged: edited, corrected }, [first]);
  assert.deepEqual([both.units, both.delta], [2, ['a', 'note']]);
  assert.equal(
    roundBudget({ ...original, judged: edited }, [first, { ...second, judged: edited }]).units,
    2,
  );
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
