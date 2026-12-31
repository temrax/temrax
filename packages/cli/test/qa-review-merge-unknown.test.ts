import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { runQaMergeStatusCase } from './support/qa-review-merge.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const [status, reason] of [
  ['stale-direct', 'record_stale'],
  ['unknown', 'validity_unknown'],
] as const)
  test(
    'review status, review prompt, gate and delivery agree on ' + status + ' QA after merging main',
    compiledToyOptions(),
    (t) => runQaMergeStatusCase(t, status, reason),
  );
