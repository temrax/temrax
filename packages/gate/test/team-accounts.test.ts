// Independent decisions for a delivery with two reviews, QA and an owner surface.
import assert from 'node:assert/strict';
import test from 'node:test';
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
