// `temrax review run` under a release that narrows the reviewer's view (REQ-SEC-003): the
// assignment, the job and the verdict hold one view, the one under the reviewer's release, so the
// verdict is written; a rerun on the same pair checks the verdict under that release, finds it
// effective and runs no job. Narrowing releases: the candidate side only, and an exclusion of its own
// that matches no file. The twin is the full release. This test starts the supervised job, so it runs
// in CI and not on a host that forbids helper starts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { reviewCalls, reviewOnly, setup, stored } from './support/review.ts';
import { RELEASE } from './support/world.ts';

const releaseOf = (anthropic: Record<string, unknown>) =>
  RELEASE.map((entry) => (entry.provider === 'anthropic' ? { ...entry, ...anthropic } : entry));

const CASES = [
  ['the candidate side only', releaseOf({ sides: ['candidate'] })],
  ['an exclusion of its own that matches no file', releaseOf({ exclude: ['nothing-here/**'] })],
  ['twin: the full release', RELEASE],
] as const;

test(
  'review run under a narrowing release writes its verdict, and a rerun on the same pair finds it effective; the twin is the full release',
  compiledToyOptions(),
  async (t) => {
    for (const [name, providerData] of CASES) {
      const config = { ...reviewOnly('required'), security: { providerData } };
      const pull = await setup(t, 'VERDICT: APPROVE', { config });
      assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed, name);
      const line = pull.lastLine();
      assert.equal(line.status, 'written', `${name}: ${JSON.stringify(line)}`);
      assert.equal(line.outcome, 'approve', name);
      assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1, name);
      assert.equal(reviewCalls(pull.stub).length, 1, name);

      // The same pair again: the verdict holds under its reviewer's release; no job runs.
      assert.equal(await run(pull.args('run'), pull.world.host), EXIT.passed, name);
      const again = pull.lastLine();
      assert.equal(again.status, 'current', `${name}: ${JSON.stringify(again)}`);
      assert.equal(reviewCalls(pull.stub).length, 1, name);
      assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1, name);
    }
  },
);
