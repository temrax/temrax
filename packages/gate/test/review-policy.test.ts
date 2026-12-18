import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeDelivery } from '../src/index.ts';
import {
  configOf,
  contractHead,
  contractInput,
  deliveryOf,
  firstReview,
  received,
  roleResult,
  verdict,
} from './support/world.ts';

const missing = (role: string) => [
  { code: 'assignment_missing', role, surface: null, record: null },
];

for (const operation of ['role', 'qa'] as const) {
  test(`a finished ${operation} result counts only without a review policy`, () => {
    const result = received(roleResult({ role: 'review', used: 'sol', operation }));
    const input = deliveryOf({
      contract: contractInput(contractHead({ risks: [] })),
      verdicts: [],
      results: [result],
    });
    for (const policy of ['other-family', 'any']) {
      const decision = judgeDelivery(input, configOf({ policies: { review: policy } }));
      assert.equal(decision.open, false, policy);
      assert.deepEqual(decision.reasons, missing('review'));
      assert.deepEqual(decision.counted, { verdicts: [], results: [], acceptances: [] });
    }
    const twin = judgeDelivery(input, configOf({ policies: {} }));
    assert.equal(twin.open, true);
    assert.deepEqual(twin.counted.results, [result.digest]);
  });
}

test('the second reviewer must give a verdict even after an eligible first review', () => {
  const result = received(roleResult({ role: 'second-review', used: 'astra', operation: 'role' }));
  const decision = judgeDelivery(
    deliveryOf({ verdicts: [firstReview], results: [result] }),
    configOf(),
  );
  assert.deepEqual(decision.reasons, missing('second-review'));
  assert.deepEqual(decision.counted.verdicts, [firstReview.digest]);
  assert.deepEqual(decision.counted.results, []);
});

test('the extra reviewer must differ from both first reviewers', () => {
  const config = configOf({
    assignments: { review: ['sol'], audit: ['astra'], 'second-review': ['astra', 'fable'] },
    policies: { review: 'other-family', audit: 'other-family', 'second-review': 'other-model' },
    required: [
      { role: 'review', paths: 'repository' },
      { role: 'audit', paths: 'repository' },
    ],
  });
  const first = [firstReview, received(verdict({ role: 'audit', used: 'astra' }))];
  const role = 'second-review';
  const result = received(roleResult({ role, operation: 'role', used: 'astra' }));
  const decision = judgeDelivery(deliveryOf({ verdicts: first, results: [result] }), config);
  assert.deepEqual(decision.reasons, missing(role));
  assert.deepEqual(decision.counted.results, []);
  assert.deepEqual(decision.counted.verdicts, first.map((entry) => entry.digest).sort());

  const repeated = received(verdict({ role, used: 'astra' }));
  const refused = judgeDelivery(deliveryOf({ verdicts: [...first, repeated] }), config);
  assert.deepEqual(refused.reasons, [
    { code: 'family_ineligible', role, surface: null, record: repeated.digest },
  ]);
  const distinct = received(verdict({ role, used: 'fable' }));
  assert.equal(judgeDelivery(deliveryOf({ verdicts: [...first, distinct] }), config).open, true);
});
