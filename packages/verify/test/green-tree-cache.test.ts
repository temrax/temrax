// Whether a green record still counts when the commands of its run changed ignored files. Which
// record counts for a tree at all is in green-tree.test.ts.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { executionWorld, ends, toyAdapter, toyReport, type Script } from './support/execution.ts';
import { newRun } from './support/verification.ts';
import { readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  deliveryGreen,
  indexJournals,
  runVerification,
  storeFullSelection,
  countCases,
  planScaffold,
  type AdapterGroup,
  type ExecutionInput,
} from '../src/index.ts';
import { inventoryAnswer, passing } from './support/verification.ts';
import { testStep, toyGroups } from './support/world.ts';
import { withoutExecutions } from './support/green-tree.ts';

/** A plan's only passing run, with an ignored cache and dependency, and the lookup after it. */
async function cachedRun(
  t: TestContext,
  /** Runs in every command and may name another result than a pass. */
  change: (cache: string, start: number) => Script | void,
  options: {
    readonly groups?: readonly AdapterGroup[];
    /** Runs after a test step's end is recorded, before the next command. */
    readonly between?: (cache: string) => void;
  } = {},
) {
  const w = await executionWorld(t, {
    verify: { effectLevel: 'required' },
    externalReports: true,
    baseFiles: { '.gitignore': '.cache\n.installed\n.extra\n' },
    groups: options.groups,
  });
  const { plan, contract, toy, store } = w.world;
  const inventory = inventoryAnswer(plan);
  const count = countCases(plan, inventory);
  assert.equal(count.outcome, 'counted');
  const { binding } = w.admission;
  const scaffold = planScaffold({ binding, basePlan: plan, inventory: count.inventory });
  const approval = await storeFullSelection(store, { contract, basePlan: plan, scaffold });
  const admission = w.world.admission({ approval: null, fullSelection: true });
  const cache = join(toy.repository, '.cache');
  const installed = join(toy.repository, '.installed');
  writeFileSync(cache, 'start');
  writeFileSync(installed, 'a');
  const scripts = Object.fromEntries(
    Object.entries(passing()).map(([member, script]): [string, Script] => [
      member,
      (call, folder) => (change(cache, call.index) ?? script)(call, folder),
    ]),
  );
  const adapter = toyAdapter(w.reports, () => {
    options.between?.(cache);
    return null;
  });
  const input = (overrides: Partial<ExecutionInput> = {}) =>
    w.input(scripts, { run: newRun(), ...overrides });
  const verify = (run = newRun()) =>
    runVerification({
      inventory,
      admission: { ...admission, approval },
      execution: input({ adapter, run }),
    });
  const result = await verify();
  assert.equal(result.result.verdict, 'passed', JSON.stringify(result.result));
  assert.ok(result.green);
  const index = await indexJournals(w.journalRoot, '', w.store, store);
  assert.ok(index);
  const moved = index.flatMap(({ dispatch, terminal }) => {
    assert.ok(terminal?.entry === 'end' && terminal.execution.schemaVersion === 2);
    const { inputs } = terminal.execution;
    const { outcome } = terminal.record;
    return inputs?.before === inputs?.after ? [] : [{ first: dispatch.sequence === 1, outcome }];
  });
  assert.equal(w.witnessed.length, index.length);
  return {
    verify,
    toy,
    admission,
    execution: input(),
    green: result.green,
    cache,
    installed,
    moved,
    journal: join(w.journalRoot, index[0]!.run, 'journal'),
    /** The toy adapter rejects any inventory call, so an answer also shows that none was made. */
    async lookup(overrides: Partial<ExecutionInput> = {}, changes: Partial<typeof admission> = {}) {
      const starts = w.witnessed.length;
      const green = await deliveryGreen({
        admission: { ...admission, ...changes },
        execution: input(overrides),
      });
      assert.equal(w.witnessed.length, starts);
      return green;
    },
  };
}

const commands = ['alpha', 'beta'].map((name) => ({
  group: 'toy-' + name,
  steps: [testStep('toy/test/' + name + '.test.ts', { runner: 'command', inputs: 'repository' })],
}));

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
