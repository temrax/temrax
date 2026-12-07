// Claim 7 (REQ-OBS-001, REQ-ROUTER-001) on the real seam between router and observer, second group
// of jobs: a job blocked by a failed profile probe and a job refused before any model call, each
// compared with two runs of its own without an observer, in this file's own world; then the check
// that the comparison is not blind and that a candidate committing a namespace file has another
// view. The first group and the namespace snapshot are in claim-7-router.test.ts; the jobs are in
// support/claim-7-router.ts.
import test from 'node:test';
import {
  PROBE_FAILED,
  REFUSED,
  comparisonIsNotBlind,
  jobsAreEqual,
  routerWorld,
} from './support/claim-7-router.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7: router results are equal with an absent, a healthy and a broken observer, for a job blocked by its probe and one refused before any model call; the comparison is not blind',
  compiledToyOptions(),
  async (t) => {
    const router = routerWorld(t);
    await jobsAreEqual(router, [PROBE_FAILED, REFUSED]);
    await comparisonIsNotBlind(router);
  },
);
