import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { dependency } from './support/review-content.ts';
import {
  neighbourPath,
  setupCaller,
  providerJobs,
  finishPlan,
  checkCredit,
  readStatus,
} from './support/plan-rows-609.ts';

for (const [policy, file] of [
  ['narrow', dependency],
  ['repository', dependency],
  ['repository', neighbourPath],
] as const)
  test(`${policy} QA and review survive ${file}`, compiledToyOptions(), async (t) => {
    const w = await setupCaller(t, policy);
    const digest = await finishPlan(w);
    w.row.draft = false;
    await w.review('Check the caller.');
    const verdict: string = w.last().record.digest;
    const tip = w.local('rev-parse', 'refs/temrax/verdicts');
    const calls = providerJobs(w);
    w.move(file);
    for (const phase of ['pending', 'integrated']) {
      if (phase === 'integrated') w.integrate();
      assert.deepEqual(await readStatus(w, false), {
        status: 'current',
        round: 1,
        digest: verdict,
      });
      await checkCredit(w, digest, false, [verdict]);
      const { exit, line } = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        w.world.file(
          'authors-' + phase + '.json',
          JSON.stringify({
            candidate: w.row.head,
            entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
          }),
        ),
        '--prompt-file',
        w.world.file('prompt-' + phase + '.txt', 'Check the caller.'),
        '--result',
        join(w.world.root, `${phase}.json`),
        '--claude',
        w.stub.executable,
      );
      assert.equal(exit, 0, JSON.stringify(line));
      assert.deepEqual(
        [line.status, line.record.digest, line.report.status],
        ['current', verdict, 'repeated'],
      );
      assert.deepEqual(providerJobs(w), calls);
      assert.equal(w.local('rev-parse', 'refs/temrax/verdicts'), tip);
      assert.equal(w.local('ls-tree', '--name-only', tip), verdict);
    }
  });

test(
  'aligned protection stales the original QA plan on both pairs',
  compiledToyOptions(),
  async (t) => {
    const w = await setupCaller(t, 'protected');
    const digest = await finishPlan(w);
    w.row.draft = false;
    await w.review('Check the caller.');
    const calls = providerJobs(w);
    w.move();
    for (const phase of ['pending', 'integrated']) {
      if (phase === 'integrated') w.integrate();
      await readStatus(w, true);
      await checkCredit(w, digest, true, []);
      assert.deepEqual(providerJobs(w), calls);
    }
  },
);
