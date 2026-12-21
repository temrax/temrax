import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { gitPath } from './support/world.ts';
import { answer, setup } from './support/qa-world.ts';

for (const policy of ['warn', 'default', 'stop'] as const)
  test(
    'QA on API billing with a budget below the call cost and ' + policy + ' policy',
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, ['src/'], policy);
      const before = w.world.lines.length;
      const { exit, line } = await w.invoke('qa');
      assert.equal(w.world.lines.length, before + 1);
      assert.equal(w.calls().length, 1, JSON.stringify(line));
      const args = w.calls()[0]!.args;
      const [record] = await w.records();
      if (policy === 'warn') {
        assert.equal(exit, 0);
        assert.ok(!args.includes('--max-budget-usd'));
        assert.equal(record?.state, 'finished');
        // The stub uses 100 input at 0.10 and 50 output at 0.50 USD per million.
        assert.deepEqual(line.warnings, [
          { code: 'budget_exceeded', budgetUsd: 0.00001, spentUsd: 0.000035 },
        ]);
      } else {
        assert.notEqual(exit, 0);
        assert.ok(args.includes('--max-budget-usd'));
        assert.equal(line.results[0].cause, 'budget_exceeded');
        assert.equal(record?.state, 'blocked');
        assert.equal(line.warnings, undefined);
        await w.judge('result_blocked');
      }
    },
  );

for (const blocked of [false, true])
  test(
    'QA, review and route report paid usage once for a ' +
      (blocked ? 'blocked' : 'finished') +
      ' job',
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, ['src/'], 'warn');
      const expected = [{ code: 'budget_exceeded', budgetUsd: 0.00001, spentUsd: 0.000035 }];
      // One byte past the answer limit. The adapter has already reported its usage.
      const response = blocked ? 'x'.repeat(131073) : 'VERDICT: APPROVE';
      const cause = blocked ? 'answer_limit_exceeded' : undefined;
      let before = w.world.lines.length;
      function check(out: { exit: number; line: { warnings?: unknown } }) {
        assert.equal(w.world.lines.length, ++before);
        if (blocked) assert.notEqual(out.exit, 0);
        else assert.equal(out.exit, 0);
        assert.deepEqual(out.line.warnings, expected);
      }
      w.stub.behave({ billing: 'api', answer: blocked ? response : answer });
      const qa = await w.invoke('qa');
      check(qa);
      assert.equal(qa.line.results[0].cause, cause);
      assert.equal(qa.line.results[0].warnings, undefined);
      const [record] = await w.records();
      assert.equal(record?.state, blocked ? 'blocked' : 'finished');
      assert.ok(record && !('warnings' in record));

      const review = await w.reviewCall('Review the change for correctness.', response);
      check(review);
      assert.equal(review.line.cause, cause);
      assert.equal(
        JSON.parse(readFileSync(join(w.world.root, 'result.json'), 'utf8')).warnings,
        undefined,
      );
      const result = join(w.world.root, 'route-result.json');
      const { exit, line } = await w.invoke(
        'route',
        '--operation',
        'review',
        '--role',
        'code-review',
        '--repository',
        w.work,
        '--base',
        w.row.base,
        '--candidate',
        w.row.head,
        '--git',
        gitPath(),
        '--prompt-file',
        w.world.file('route.txt', 'Review the changes.'),
        '--result',
        result,
        '--claude',
        w.stub.executable,
      );

      check({ exit, line });
      assert.equal(line.cause, cause);
      assert.equal(JSON.parse(readFileSync(result, 'utf8')).warnings, undefined);
    },
  );
