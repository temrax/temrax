// Claim 7 (REQ-OBS-001, REQ-VERIFY-021) for a real verification, third group of observer states:
// invalid inbox records, compared with the run without an observer in this file's own world. The
// other groups are claim-7-verify-run.test.ts and claim-7-verify-run-2.test.ts; the run is in
// support/claim-7-verify-run.ts.
import test from 'node:test';
import { liveRunsAreEqual } from './support/claim-7-verify-run.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7: a real verify run with invalid inbox records equals the run without an observer, and its live result passes the observer unchanged',
  helperOptions(),
  async (t) => {
    await liveRunsAreEqual(t, ['invalid-record']);
  },
);
