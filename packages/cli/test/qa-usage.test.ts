import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup } from './support/qa-world.ts';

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

test('a QA role without a model says where to give it one', compiledToyOptions(), async (t) => {
  const w = await setup(t, false, 2, ['src/'], undefined, undefined, false, false, undefined, true);
  const { exit, line } = await w.invoke('qa');
  assert.equal(exit, 2);
  const { cause, message } = line.results[0];
  assert.equal(cause, 'role_unassigned');
  assert.match(message, /^Assign "qa" a model of the provider "anthropic" under "router"/u);
  assert.deepEqual(w.stub.calls(), []);
});

test(
  'a QA run that breaks off keeps no result that would say it cost nothing',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    const occupied = () => {
      throw new TypeError('a text that nobody checked in /invented/place');
    };
    const { exit, line } = await w.invokeOn(
      { nativeSlot: { occupied, now: Date.now, sleep: async () => {} } },
      'qa',
    );
    assert.equal(exit, 2);
    const { cause, message } = line.results[0];
    // A text that nobody checked for keys and folders is not shown.
    assert.deepEqual(
      [cause, message],
      ['qa_failed', 'Unexpected failure (TypeError). Run temrax doctor to check the installation.'],
    );
    const [record] = await w.records();
    const seen = JSON.stringify([line, record, w.world.output]);
    for (const part of ['nobody checked', 'invented/place']) assert.ok(!seen.includes(part), seen);
    const kept = join(w.world.home, '.temrax', 'state', 'router', 'results', record!.job.id);
    assert.equal(existsSync(kept), false);
  },
);
