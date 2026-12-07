// Claim 7 (REQ-OBS-001, REQ-VERIFY-021) for a real verification: a `temrax verify` run of an
// invented project is equal in every observer state while its live result passes the observer
// unchanged. The states are split over three files, each with its own run without an observer as
// the reference: healthy and an unwritable destination here, a corrupt journal and a failing inbox
// in claim-7-verify-run-2.test.ts, invalid records in claim-7-verify-run-3.test.ts; the run is in
// support/claim-7-verify-run.ts. The recorded results replayed through the observer are
// claim-7-verify-replay.test.ts; the other parts of claim 7 are claim-7-router.test.ts and
// claim-7-default-predicate.test.ts; the observer states are in support/claim-7.ts.
import test from 'node:test';
import { liveRunsAreEqual } from './support/claim-7-verify-run.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7: a real verify run with a healthy observer or an unwritable destination equals the run without one, and its live result passes the observer unchanged',
  helperOptions(),
  async (t) => {
    await liveRunsAreEqual(t, ['healthy', 'destination-unwritable']);
  },
);
