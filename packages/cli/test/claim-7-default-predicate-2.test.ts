// Claim 7 (REQ-OBS-001, REQ-CORE-011) under the default predicate, second group: a run refused for
// an unknown approval, no result, and a live result cut short never count for the delivery. The
// first group is claim-7-default-predicate.test.ts; the deliveries are in
// support/claim-7-default-predicate.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUIRED, delivery, verified } from './support/claim-7-default-predicate.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7 under the default predicate: a refused run, a missing result and a result cut short never check the delivery',
  helperOptions(),
  async (t) => {
    // Bound, refused: a run under an approval the store does not hold is blocked and recorded.
    assert.deepEqual(await delivery(t, REQUIRED, verified('e'.repeat(64))), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // No result, and a live result cut short: missing, and a gap that never counts.
    assert.deepEqual(await delivery(t, REQUIRED, async () => []), {
      state: 'not_checked',
      reasons: ['verification_missing'],
      bound: false,
      awaiting: 0,
      gaps: [],
    });
    assert.deepEqual(
      await delivery(t, REQUIRED, async (project, world) => {
        const [bytes] = await verified()(project, world);
        return [bytes!.subarray(0, 200)];
      }),
      {
        state: 'not_checked',
        reasons: ['verification_missing'],
        bound: false,
        awaiting: 0,
        gaps: [['source/invalid_record', 1]],
      },
    );
  },
);
