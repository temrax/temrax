import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ends, toyReport } from './support/execution.ts';
import { cachedRun, commands } from './support/green-tree-cache.ts';
import { testStep, toyGroups } from './support/world.ts';

for (const outcome of ['passed', 'failed'] as const) {
  test(
    'a ' + outcome + ' command cannot hide a change between writers by restoring the final bytes',
    async (t) => {
      let gap = false;
      const run = await cachedRun(
        t,
        (file, start) => {
          writeFileSync(file, 'new');
          if (start > 0) writeFileSync(join(dirname(file), '.installed'), 'new');
          if (start === 1 && outcome === 'failed')
            return ends(1, toyReport({ passed: 2, failed: 1 }));
        },
        {
          groups: commands,
          between(file) {
            if (!gap) writeFileSync(file, 'outside');
            gap = true;
          },
        },
      );
      assert.deepEqual(run.moved, [
        { first: true, outcome: 'passed' },
        { first: false, outcome },
      ]);
      assert.equal(readFileSync(run.cache, 'utf8'), 'new');
      assert.equal(readFileSync(run.installed, 'utf8'), 'new');
      assert.equal(await run.lookup(), null);
    },
  );
}

test('a run that rewrote an ignored cache counts until another ignored file changes', async (t) => {
  const run = await cachedRun(t, (cache) => writeFileSync(cache, 'rewritten'), {
    groups: [{ group: 'toy-alpha', steps: [testStep('toy/test/alpha.test.ts')] }],
  });
  assert.deepEqual(run.moved, [{ first: true, outcome: 'passed' }]);
  assert.equal(await run.lookup(), run.green);
  writeFileSync(run.installed, 'b');
  assert.equal(await run.lookup(), null);
});

test('with several steps the first command may rewrite an ignored cache', async (t) => {
  const run = await cachedRun(t, (cache, start) => {
    if (start === 0) writeFileSync(cache, 'rewritten');
  });
  assert.deepEqual(run.moved, [{ first: true, outcome: 'passed' }]);
  assert.equal(await run.lookup(), run.green);
});

for (const outcome of ['passed', 'failed'] as const)
  test(
    'a change between two steps prevents reuse although a ' + outcome + ' command undoes it',
    async (t) => {
      let outside = false;
      let undone = false;
      const run = await cachedRun(
        t,
        (cache) => {
          if (!outside || undone) return;
          writeFileSync(cache, 'start');
          undone = true;
          // The step passes on its retry. Only that attempt is named by the green record.
          if (outcome === 'failed') return ends(1, toyReport({ passed: 2, failed: 1 }));
        },
        {
          // Without a risk or a criterion a failed test may run once more.
          groups: toyGroups().map(({ group, steps }) => ({
            group,
            steps: steps.map((step) => ({ ...step, risks: [] })),
          })),
          between(cache) {
            if (!outside) writeFileSync(cache, 'outside');
            outside = true;
          },
        },
      );
      assert.deepEqual(run.moved, [{ first: false, outcome }]);
      assert.equal(readFileSync(run.cache, 'utf8'), 'start');
      assert.equal(await run.lookup(), null);
    },
  );
