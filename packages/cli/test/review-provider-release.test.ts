// `temrax review run` under a release that narrows the reviewer's view (REQ-SEC-003): the
// assignment, the job and the verdict hold one view, the one under the reviewer's release, so the
// verdict is written; a rerun on the same pair checks the verdict under that release, finds it
// effective and runs no job. Narrowing releases that withhold no required item: an exclusion of its
// own that withholds an unchanged file, and one that matches no file (it changes the rules alone).
// The twin is the full release. A release that withholds a side the review requires (the base side
// of the changed file) blocks the job before any call (`view_incomplete`). This test starts the
// supervised job, so it runs in CI and not on a host that forbids helper starts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { reviewCalls, reviewOnly, setup, stored } from './support/review.ts';
import { RELEASE } from './support/world.ts';

const releaseOf = (anthropic: Record<string, unknown>) =>
  RELEASE.map((entry) => (entry.provider === 'anthropic' ? { ...entry, ...anthropic } : entry));

const WRITTEN = [
  [
    'an exclusion of its own that withholds an unchanged file',
    releaseOf({ exclude: ['temrax.config.json'] }),
  ],
  ['an exclusion of its own that matches no file', releaseOf({ exclude: ['nothing-here/**'] })],
  ['twin: the full release', RELEASE],
] as const;

const configWith = (providerData: unknown) => ({
  ...reviewOnly('required'),
  security: { providerData },
});

test(
  'review run under a narrowing release writes its verdict, and a rerun on the same pair finds it effective; the twin is the full release',
  compiledToyOptions(),
  async (t) => {
    for (const [name, providerData] of WRITTEN) {
      const pull = await setup(t, 'VERDICT: APPROVE', { config: configWith(providerData) });
      const exit = await run(pull.args('run'), pull.world.host);
      const line = pull.lastLine();
      assert.equal(exit, EXIT.passed, `${name}: ${JSON.stringify(line)}`);
      assert.equal(line.status, 'written', `${name}: ${JSON.stringify(line)}`);
      assert.equal(line.outcome, 'approve', name);
      assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1, name);
      assert.equal(reviewCalls(pull.stub).length, 1, name);

      // The same pair again: the verdict holds under its reviewer's release; no job runs.
      const rerun = await run(pull.args('run'), pull.world.host);
      const again = pull.lastLine();
      assert.equal(rerun, EXIT.passed, `${name}: ${JSON.stringify(again)}`);
      assert.equal(again.status, 'current', `${name}: ${JSON.stringify(again)}`);
      assert.equal(reviewCalls(pull.stub).length, 1, name);
      assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1, name);
    }
  },
);

test(
  'review run under a candidate-only release: the base side of the changed file is required, so the job is blocked before any call',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: APPROVE', {
      config: configWith(releaseOf({ sides: ['candidate'] })),
    });
    const exit = await run(pull.args('run'), pull.world.host);
    const line = pull.lastLine();
    assert.equal(exit, EXIT.jobBlocked, JSON.stringify(line));
    assert.deepEqual([line.status, line.cause], ['job_blocked', 'view_incomplete']);
    assert.equal(reviewCalls(pull.stub).length, 0);
    assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 0);
  },
);
