import assert from 'node:assert/strict';
import { test } from 'node:test';
import team from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup, withProtectedImport, withDirectCaller } from './support/qa-world.ts';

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
  ['qa-only-direct', 'record_stale'],
  ['stale', 'record_stale'],
  ['stale-direct', 'record_stale'],
  ['unknown', 'validity_unknown'],
] as const)
  test(
    'review status, review prompt, gate and delivery agree on ' + status + ' QA after merging main',
    compiledToyOptions(),
    async (t) => {
      const w =
        status === 'stale-direct'
          ? await withProtectedImport(t)
          : status === 'effective-direct' || status === 'qa-only-direct'
            ? await withDirectCaller(t, status === 'effective-direct' ? 'reviewed' : 'qa-only')
            : await setup(t);
      w.local('switch', '-qc', 'upstream', w.row.base);
      w.commit('src/direct.ts', 'export const direct = 1;\n');
      w.row.base = w.commit('src/multi.ts', 'one\ntwo\nthree\nfour\nfive\n');
      w.local('switch', '-q', 'feature');
      w.local('merge', '--no-edit', 'upstream');
      w.row.head = w.commit('src/multi.ts', 'one\ntwo\nthree\nfour\nFIVE\n');
      await w.finish();
      w.row.draft = false;
      w.commit('src/new.ts', "import './direct.ts';");
      w.local('switch', '-qC', 'upstream', w.row.base);
      w.row.base =
        status === 'stale'
          ? w.commit('src/multi.ts', 'ONE\ntwo\nthree\nfour\nfive\n')
          : w.commit(status.endsWith('-direct') ? 'src/direct.ts' : 'src/other.ts', 'new');
      w.local('switch', '-q', 'feature');
      w.local('merge', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
      if (status === 'unknown') {
        const [plan] = await w.records();
        const missing = 'f'.repeat(40);
        const binding = {
          ...plan!.binding,
          base: missing,
          head: missing,
          assignment: { role: 'qa', round: 2 },
        };
        await w.store.add({ ...plan!, binding });
      }
      const expectedStatus = status === 'qa-only-direct' ? 'stale' : status.replace('-direct', '');
      const review = await w.invoke('review', 'status', ...w.common, '--role', 'code-review');
      assert.deepEqual(
        review.line.qa,
        [{ role: 'qa', status: expectedStatus }],
        JSON.stringify(review.line),
      );
      // Satisfy the caller's required review before isolating the QA reasons at the gate.
      const reviewCaller = () => w.review('Check the implementation.');
      const prior = status === 'effective-direct' ? await reviewCaller() : undefined;
      await w.judge(...(reason ? [reason] : []));
      const prompt = prior ?? (await reviewCaller());
      if (expectedStatus === 'effective') {
        assert.ok(prompt.includes('PLAN-MARK'), prompt);
        assert.ok(!prompt.includes('No current QA plan.'), prompt);
      } else {
        assert.ok(prompt.includes('No current QA plan.'), prompt);
        assert.ok(!prompt.includes('PLAN-MARK'), prompt);
      }
      const delivery = await w.invoke('deliver');
      if (reason) {
        assert.notEqual(delivery.exit, 0);
        assert.ok(JSON.stringify(delivery.line).includes(reason), JSON.stringify(delivery.line));
        if (expectedStatus === 'stale') {
          assert.match(JSON.stringify(delivery.line), /temrax qa/u, JSON.stringify(delivery.line));
          assert.match(
            JSON.stringify(delivery.line),
            /merge the default branch/iu,
            JSON.stringify(delivery.line),
          );
        }
        assert.deepEqual(w.service.advances(), []);
      } else {
        assert.equal(delivery.exit, 0, JSON.stringify(delivery.line));
        assert.equal(w.service.advances().length, 1);
      }
      assert.equal(w.calls().length, 1);
    },
  );
