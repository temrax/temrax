import assert from 'node:assert/strict';
import { test } from 'node:test';
import team from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup } from './support/qa-world.ts';
import { runQaMergeStatusCase } from './support/qa-review-merge.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test(
  'team status withholds a plan that was effective without attestation in single-user mode',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    await w.finish();
    w.row.draft = false;
    const status = async () => {
      const reply = await w.invoke('review', 'status', ...w.common, '--role', 'code-review');
      assert.equal(reply.exit, 0, JSON.stringify(reply.line));
      return reply.line.qa;
    };
    assert.deepEqual(await status(), [{ role: 'qa', status: 'effective' }]);
    w.local('switch', '-qc', 'upstream', w.row.base);
    const config = {
      ...w.config,
      ...team,
      mergeGovernance: { ...w.config.mergeGovernance, ...team.mergeGovernance },
    };
    w.row.base = w.commit('temrax.config.json', JSON.stringify(config));
    w.local('switch', '-q', 'feature');
    w.local('merge', '--no-edit', '-X', 'theirs', 'upstream');
    w.row.head = w.local('rev-parse', 'HEAD');
    assert.deepEqual(await status(), [{ role: 'qa', status: 'binding_mismatch' }]);
  },
);

for (const [status, reason] of [
  ['effective', null],
  ['effective-direct', null],
] as const)
  test(
    'review status, review prompt, gate and delivery agree on ' + status + ' QA after merging main',
    compiledToyOptions(),
    (t) => runQaMergeStatusCase(t, status, reason),
  );
