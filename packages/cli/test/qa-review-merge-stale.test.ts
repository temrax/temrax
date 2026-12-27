import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { runQaMergeStatusCase } from './support/qa-review-merge.ts';

for (const [status, reason] of [
  ['qa-only-direct', 'record_stale'],
  ['stale', 'record_stale'],
] as const)
  test(
    'review status, review prompt, gate and delivery agree on ' + status + ' QA after merging main',
    compiledToyOptions(),
    (t) => runQaMergeStatusCase(t, status, reason),
  );
