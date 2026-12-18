// Claim 1. Expected decisions are hand-written and do not call the review outcome helper.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { judgeDelivery } from '../src/index.ts';
import {
  configOf,
  contractHead,
  contractInput,
  deliveryOf,
  received,
  verdict,
} from './support/world.ts';

const defaults = configOf();
const custom = configOf({
  extra: {
    review: {
      required: [{ role: 'review', paths: 'repository' }],
      familyPolicy: [{ role: 'review', policy: 'other-family' }],
      fixLevels: ['blocker', 'minor'],
    },
  },
});
const contract = contractInput(contractHead({ risks: [] }));
const approve = 'VERDICT: APPROVE';
const request = 'VERDICT: REQUEST_CHANGES';
const stop = 'changes_requested';

for (const [name, base, line, blocker, major, minor, expected] of [
  ['a blocker outweighs approval', defaults, approve, 1, 0, 0, stop],
  ['a major outweighs approval', defaults, approve, 0, 1, 0, stop],
  ['a minor leaves approval effective', defaults, approve, 0, 0, 1, null],
  ['the base can include minors', custom, approve, 0, 0, 1, stop],
  ['the base can exclude majors', custom, approve, 0, 1, 0, null],
  ['an empty request for changes still blocks', defaults, request, 0, 0, 0, stop],
  ['a clean approval counts', defaults, approve, 0, 0, 0, null],
] as const) {
  test(`gate findings: ${name}`, () => {
    const record = { ...verdict({ line }), findings: { blocker, major, minor } };
    const review = received(parseGovernanceRecord(canonicalGovernanceText(record), 'verdict'));
    const decision = judgeDelivery(deliveryOf({ contract, verdicts: [review] }), base);
    assert.deepEqual(
      decision.reasons,
      expected === null
        ? []
        : [{ code: expected, role: 'review', surface: null, record: review.digest }],
    );
    assert.equal(decision.open, expected === null);
    assert.deepEqual(decision.counted.verdicts, expected === null ? [review.digest] : []);
  });
}
