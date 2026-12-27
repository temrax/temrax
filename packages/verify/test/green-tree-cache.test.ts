// Whether a green record still counts when the commands of its run changed ignored files. Which
// record counts for a tree at all is in green-tree.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ends, toyReport } from './support/execution.ts';
import { withoutExecutions } from './support/green-tree.ts';
import { cachedRun, commands } from './support/green-tree-cache.ts';
import { newRun } from './support/verification.ts';

test('two project commands can each change the cache only in a complete matching run', async (t) => {
  const run = await cachedRun(
    t,
    (file, start) => {
      writeFileSync(start === 0 ? file : join(dirname(file), '.installed'), 'new');
    },
    { groups: commands },
  );
  assert.equal(run.moved.length, 2);
  assert.equal(await run.lookup(), run.green);
  const extra = join(run.toy.repository, '.extra');
  for (const change of [
    () => writeFileSync(run.cache, 'edited'),
    () => writeFileSync(extra, 'added'),
    () => rmSync(run.cache),
  ]) {
    change();
    assert.equal(await run.lookup(), null);
    rmSync(extra, { force: true });
    writeFileSync(run.cache, 'new');
    assert.equal(await run.lookup(), run.green);
  }

  const { basePlan, contract } = run.admission;
  const { tools, environment, store } = run.execution;
  const changed = new Map(tools);
  const tool = tools.get('node')!;
  changed.set('node', { ...tool, args: [...tool.args, '--other'] });
  for (const override of [
    { store: withoutExecutions(store) },
    { tools: changed },
    { environment: { ...environment, EXTRA: 'changed' } },
  ]) {
    assert.equal(await run.lookup(override), null);
    assert.equal(await run.lookup(), run.green);
  }
  assert.equal(
    await run.lookup({}, { basePlan: { ...basePlan, steps: basePlan.steps.slice(1) } }),
    null,
  );
  assert.equal(await run.lookup({}, { contract: { ...contract, risks: ['different'] } }), null);
  const head = run.toy.run('rev-parse', 'HEAD');
  run.toy.commit({ 'toy/src/alpha.ts': 'export const alpha = 5;\n' }, 'Other tree');
  assert.equal(await run.lookup(), null);
  run.toy.run('checkout', '--quiet', '--detach', head);
  assert.equal(await run.lookup(), run.green);

  const journal = readFileSync(run.journal, 'utf8');
  const lines = journal.trimEnd().split('\n');
  assert.equal(JSON.parse(lines.at(-1)!).entry, 'end');
  writeFileSync(run.journal, lines.slice(0, -1).join('\n') + '\n');
  assert.equal(await run.lookup(), null);
  writeFileSync(run.journal, journal);
  assert.equal(await run.lookup(), run.green);
});

test('only the last writer’s bytes match after one command overwrites another', async (t) => {
  const run = await cachedRun(
    t,
    (file, start) => writeFileSync(file, start === 0 ? 'one' : 'two'),
    { groups: commands },
  );
  assert.equal(readFileSync(run.cache, 'utf8'), 'two');
  assert.equal(await run.lookup(), run.green);
  writeFileSync(run.cache, 'one');
  assert.equal(await run.lookup(), null);
  writeFileSync(run.cache, 'two');
  assert.equal(await run.lookup(), run.green);
});

test(
  'a missing link target during the handoff cannot support later delivery',
  {
    skip: process.platform === 'win32' && 'file links need a privilege on Windows',
  },
  async (t) => {
    const run = await cachedRun(
      t,
      (file, start) => {
        unlinkSync(file);
        if (start === 0) symlinkSync('absent', file);
        else writeFileSync(file, 'finished');
      },
      { groups: commands },
    );
    assert.equal(readFileSync(run.cache, 'utf8'), 'finished');
    assert.equal(await run.lookup(), null);
  },
);

for (const refusal of ['interrupted', 'failed'] as const) {
  test(
    'a newer ' + refusal + ' second command rules out the earlier pass with identical files',
    async (t) => {
      let secondRun = false;
      let position = 0;
      const run = await cachedRun(
        t,
        (file) => {
          const first = ++position === 1;
          writeFileSync(first ? join(dirname(file), '.installed') : file, first ? 'first' : 'last');
          if (first || !secondRun) return;
          if (refusal === 'interrupted') return () => ({ throws: new Error('lost execution') });
          return ends(1, toyReport({ passed: 2, failed: 1 }));
        },
        { groups: commands },
      );
      assert.equal(await run.lookup(), run.green);
      assert.equal(readFileSync(run.cache, 'utf8'), 'last');
      secondRun = true;
      position = 0;
      const id = newRun();
      const next = await run.verify(id);
      assert.ok(position >= 2);
      assert.equal(next.green, null);
      assert.equal(next.result.verdict, refusal === 'failed' ? 'failed' : 'blocked');
      if (refusal === 'interrupted') assert.equal(next.result.reason, 'interrupted');
      assert.equal(readFileSync(run.cache, 'utf8'), 'last');
      assert.equal(await run.lookup(), null);
      if (refusal === 'interrupted') {
        const folder = join(run.execution.journal, id);
        const journal = join(folder, 'journal');
        const lines = readFileSync(journal, 'utf8').trimEnd().split('\n');
        const lastStart = lines.findLastIndex((line) => JSON.parse(line).entry === 'start');
        assert.ok(lastStart > 1);
        writeFileSync(journal, lines.slice(0, lastStart + 1).join('\n') + '\n');
        assert.equal(await run.lookup(), null);
        // Restore the fixture to the state before the interrupted run.
        renameSync(folder, join(dirname(run.execution.journal), id));
        assert.equal(await run.lookup(), run.green);
      }
    },
  );
}
