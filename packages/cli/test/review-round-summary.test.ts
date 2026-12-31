import assert from 'node:assert/strict';
import test from 'node:test';
import { roundUsage, type RoundWork } from '@temrax/review';
import { roundSummary } from '../src/review.ts';

test('only the pull request that first used a round gets credit for it in the hint', () => {
  const work = (pullRequest: number, candidate: string): RoundWork => ({
    repository: 'example/project',
    role: 'code-review',
    operation: 'review',
    pullRequest,
    order: 'order',
    judged: [{ path: 'a', base: 'old', candidate }],
  });
  const history = [
    { ...work(11, 'landed'), digest: 'a', landed: true },
    { ...work(12, 'first'), digest: 'b' },
    { ...work(13, 'first'), digest: 'c' },
    { ...work(13, 'second'), digest: 'd' },
  ];
  for (const [length, hint] of [
    [1, '0 review rounds used, 2 left.'],
    [3, '1 review round used, 1 left (1 in pull request #12 for the same change).'],
    [
      4,
      '2 review rounds used, 0 left (1 in pull request #12 and 1 in pull request #13 for the same change).',
    ],
  ] as const) {
    const { used, linkedRounds } = roundUsage(work(14, 'next'), history.slice(0, length));
    assert.deepEqual(roundSummary(used, 2, false, undefined, linkedRounds), {
      roundsUsed: used,
      roundsLeft: 2 - used,
      hint,
    });
  }
});

test('only a change request with one round left adds the last-round instruction', () => {
  const hint = 'Correct the findings.';
  assert.deepEqual(roundSummary(1, 3, true, hint), {
    roundsUsed: 1,
    roundsLeft: 2,
    hint: 'Correct the findings. 1 review round used, 2 left.',
  });
  assert.deepEqual(roundSummary(2, 3, true, hint), {
    roundsUsed: 2,
    roundsLeft: 1,
    hint: 'Correct the findings. 2 review rounds used, 1 left. Collect and prove all corrections before the one remaining round, because only the user can allow more rounds after that.',
  });
  assert.deepEqual(roundSummary(2, 3, false), {
    roundsUsed: 2,
    roundsLeft: 1,
    hint: '2 review rounds used, 1 left.',
  });
  assert.deepEqual(roundSummary(3, 3, true, 'Stop now.'), {
    roundsUsed: 3,
    roundsLeft: 0,
    hint: 'Stop now. 3 review rounds used, 0 left.',
  });
});

test('an authorized extra review cannot leave a negative number of rounds', () => {
  assert.deepEqual(roundSummary(4, 3, false), {
    roundsUsed: 4,
    roundsLeft: 0,
    hint: '4 review rounds used, 0 left.',
  });
});
