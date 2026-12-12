// Independent decisions for a delivery with two reviews, QA and an owner surface.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fromVersion5 } from '@temrax/core/config';
import { governanceRecordDigest } from '@temrax/schema/governance';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { judgeDelivery } from '../src/index.ts';
import {
  accepted,
  configOf,
  deliveryOf,
  firstReview,
  received,
  roleResult,
  secondReview,
  verdict,
} from './support/world.ts';

const config = configOf({ extra: teamProject });
const attestation = { schemaVersion: 2, team: { account: 'example-developer' } } as const;
const first = received({ ...firstReview.record, ...attestation });
const second = received({ ...secondReview.record, ...attestation });
const qa = received({ ...roleResult(), ...attestation });
const typed = accepted({ account: 'toy-owner' });
const record = {
  ...typed.record,
  schemaVersion: 2,
  provenance: 'interactive-vcs-account',
} as const;
const platform = { record, digest: governanceRecordDigest(record) };
const delivery = deliveryOf({
  changed: ['tests/e2e.ts', 'ui/screen.ts'],
  verdicts: [first, second],
  results: [qa],
  acceptances: [platform],
});

test('a team gate requires the deciding round and each required result to carry an account', () => {
  const good = judgeDelivery(delivery, config);
  assert.equal(good.open, true, JSON.stringify(good.reasons));
  const latest = received(verdict({ round: 2 }));
  const result = received(roleResult());
  for (const [change, digest] of [
    [{ verdicts: [first, second, latest] }, latest.digest],
    [{ results: [result] }, result.digest],
    [{ acceptances: [typed] }, typed.digest],
  ] as const) {
    const judgement = judgeDelivery({ ...delivery, ...change }, config);
    assert.equal(judgement.open, false);
    assert.ok(judgement.reasons.some((reason) => reason.record === digest));
    assert.ok(!judgement.counted.verdicts.includes(latest.digest));
  }
  assert.equal(judgeDelivery(delivery, configOf({ approvers: ['toy-owner'] })).open, true);
});

test('a v3 bot verdict and role result count beside a v2 person only with exact logins', () => {
  const judge = (account: string, schemaVersion: 2 | 3) => {
    const actor = { schemaVersion, team: { account } };
    const review = received({ ...firstReview.record, ...actor });
    const result = received({ ...roleResult(), ...actor });
    const decision = judgeDelivery(
      { ...delivery, verdicts: [review, second], results: [result] },
      config,
    );
    return { decision, review, result };
  };
  for (const account of ['builder[bot]', 'Builder']) {
    const { decision, review, result } = judge(account, 3);
    assert.equal(decision.open, true, JSON.stringify(decision.reasons));
    assert.ok(decision.counted.verdicts.includes(review.digest));
    assert.deepEqual(decision.counted.results, [result.digest]);
  }
  for (const { decision, review, result } of [judge('builder[Bot]', 3), judge('builder[bot]', 2)]) {
    assert.equal(decision.open, false);
    for (const entry of [review, result])
      assert.ok(
        decision.reasons.some(
          (reason) => reason.code === 'binding_mismatch' && reason.record === entry.digest,
        ),
      );
  }
});

test('a bot cannot accept an owner surface even in an injected approver list', () => {
  assert.ok(fromVersion5(config));
  const account = 'toy-owner[bot]';
  const injected = {
    ...config,
    mergeGovernance: { ...config.mergeGovernance, approvers: ['Toy-Owner', account] },
  };
  assert.equal(judgeDelivery(delivery, injected).open, true);
  const bot = { ...record, approver: { account } };
  const digest = governanceRecordDigest(bot);
  const decision = judgeDelivery({ ...delivery, acceptances: [{ record: bot, digest }] }, injected);
  assert.equal(decision.open, false);
  assert.deepEqual(decision.counted.acceptances, []);
  assert.ok(
    decision.reasons.some(
      (reason) => reason.code === 'acceptance_unlisted' && reason.record === digest,
    ),
  );
});
