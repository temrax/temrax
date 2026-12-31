import assert from 'node:assert/strict';
import test from 'node:test';
import { roundSummary } from '../src/review.ts';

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
