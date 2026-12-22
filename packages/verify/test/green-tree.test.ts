import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { executionWorld, ends, toyAdapter, toyReport, type Script } from './support/execution.ts';
import { newRun } from './support/verification.ts';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  deliveryGreen,
  indexJournals,
  runVerification,
  storeFullSelection,
  countCases,
  planScaffold,
  recheck,
  type AdapterGroup,
  type ExecutionInput,
  type RecheckInput,
} from '../src/index.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';
import { testStep, toyGroups } from './support/world.ts';

test('the verified Git tree survives replay without ancestry but another tree cannot count', async (t) => {
  const run = await verificationWorld(t);
  const { toy, plan, store, base, head } = run.world;
  const inventory = inventoryAnswer(plan);
  const approval = await run.approveCounted(inventory);
  const original = await run.verify(inventory, approval.digest, passing());
  assert.ok(original.green);
  const starts = run.witnessed.length;
  assert.ok(starts > 0);
  const tree = toy.run('rev-parse', head + '^{tree}');
  const replay = toy.run('commit-tree', tree, '-p', base, '-m', 'Independent replay');
  assert.notEqual(head, replay);
  assert.equal(toy.run('merge-base', head, replay), base);
  const empty = toy.run('commit-tree', tree, '-p', head, '-m', 'Empty change');
  const forbidden = () => Promise.reject(Error('unexpected adapter start'));
  const input: RecheckInput = {
    repository: toy,
    store,
    evidence: run.store,
    journal: run.journalRoot,
    candidate: head,
    base,
    green: original.green,
    adapter: {
      describe: forbidden,
      steps: forbidden,
      inventory: forbidden,
      evidence: forbidden,
      layout: forbidden,
      affected: forbidden,
    },
  };
  for (const candidate of [empty, replay]) {
    assert.equal(toy.run('rev-parse', candidate + '^{tree}'), tree);
    const result = await recheck({ ...input, candidate });
    assert.equal(result.outcome, 'holds');
    assert.equal(result.green.binding.head, head);
  }
  const other = toy.run(
    'commit-tree',
    toy.run('rev-parse', base + '^{tree}'),
    '-p',
    head,
    '-m',
    'Different bytes',
  );
  assert.equal((await recheck({ ...input, candidate: other })).outcome, 'stale');
  // A green digest without its original host journal cannot prove a run in another context.
  assert.equal(
    (await recheck({ ...input, journal: join(run.journalRoot, 'absent') })).outcome,
    'stale',
  );
  assert.equal(run.witnessed.length, starts);
});

test('only the intact local run with current inputs and no newer overlapping failure counts', async (t) => {
  const w = await executionWorld(t, {
    verify: { effectLevel: 'required' },
    externalReports: true,
    baseFiles: { '.gitignore': '.installed\n' },
  });
  const { plan, contract, toy, store } = w.world;
  const inventory = inventoryAnswer(plan);
  const count = countCases(plan, inventory);
  assert.equal(count.outcome, 'counted');
  const scaffold = planScaffold({
    binding: w.admission.binding,
    basePlan: plan,
    inventory: count.inventory,
  });
  const approval = await storeFullSelection(store, { contract, basePlan: plan, scaffold });
  const admission = w.world.admission({ approval: null, fullSelection: true });
  const execution = w.input(passing(), { run: newRun() });
  const lookup = () => deliveryGreen({ admission, execution });
  assert.equal(await lookup(), null);
  const start = async (red = false, grant = approval, run = newRun()) => {
    const before = w.witnessed.length;
    const result = await runVerification({
      inventory,
      admission: { ...admission, approval: grant },
      execution: w.input(
        red ? { ...passing(), beta: ends(1, toyReport({ passed: 2, failed: 1 })) } : passing(),
        { run },
      ),
    });
    if (red) {
      assert.equal(result.result.verdict, 'failed');
      return null;
    }
    assert.equal(result.result.verdict, 'passed', JSON.stringify(result.result));
    assert.equal(w.witnessed.length - before, 3);
    assert.ok(result.green);
    return result.green;
  };
  const inputs = join(toy.repository, '.installed');
  writeFileSync(inputs, 'a');
  const original = await start();
  assert.ok(original);
  const bytes = await w.store.get(original);
  assert.ok(bytes);
  const { head } = w.world;
  const tree = toy.run('rev-parse', head + '^{tree}');
  const empty = toy.run('commit-tree', tree, '-p', head, '-m', 'Equivalent commit');
  toy.run('checkout', '--quiet', '--detach', empty);
  assert.notEqual(toy.run('rev-parse', 'HEAD'), head);
  assert.equal(await lookup(), original);
  assert.equal(w.witnessed.length, 3);
  assert.deepEqual(await w.store.get(original), bytes);
  toy.run('checkout', '--quiet', '--detach', head);
  assert.equal(await lookup(), original);
  const tools = new Map(execution.tools);
  const node = tools.get('node')!;
  tools.set('node', { ...node, args: [...node.args, '--other'] });
  assert.equal(await deliveryGreen({ admission, execution: { ...execution, tools } }), null);
  writeFileSync(inputs, 'b');
  assert.equal(await lookup(), null);
  writeFileSync(inputs, 'a');
  assert.equal(await lookup(), original);
  for (const difference of [
    { contract: { ...contract, risks: ['another-risk'] } },
    { profile: 'f'.repeat(64) },
    { basePlan: { ...plan, adapter: { ...plan.adapter, version: 2 } } },
    { basePlan: { ...plan, steps: plan.steps.slice(1) } },
    { approval },
  ]) {
    assert.equal(
      await deliveryGreen({ execution, admission: { ...admission, ...difference } }),
      null,
    );
  }
  assert.equal(
    await deliveryGreen({
      admission,
      execution: { ...execution, host: { ...execution.host, host: 'f'.repeat(64) } },
    }),
    null,
  );
  assert.equal(
    await deliveryGreen({
      admission,
      execution: { ...execution, journal: join(w.journalRoot, 'other') },
    }),
    null,
  );
  const [first, ...rest] = execution.obligations;

  for (const obligations of [
    rest,
    w.obligations((step) => (step.class === 'test' ? { report: null } : {})),
    w.obligations(() => ({ qualification: { outcome: 'blocked', reason: 'runner_unqualified' } })),
    [first!, first!, ...rest],
    [{ ...first!, step: { ...first!.step, label: 'other' } }, ...rest],
  ]) {
    assert.equal(
      await deliveryGreen({ admission, execution: { ...execution, obligations } }),
      null,
    );
  }
  const missing = {
    ...w.store,
    get: async (key: string) => {
      const b = await w.store.get(key);
      return b && Buffer.from(b).includes('"kind":"verify-execution"') ? null : b;
    },
  };
  assert.equal(
    await deliveryGreen({ admission, execution: { ...execution, store: missing } }),
    null,
  );
  assert.equal(w.witnessed.length, 3);
  // Change bytes on the same path so the same three obligations overlap.
  const changed = toy.commit({ 'toy/src/alpha.ts': 'export const alpha = 5;\n' }, 'New bytes');
  const otherTree = toy.run('rev-parse', 'HEAD^{tree}');
  assert.notEqual(otherTree, tree);
  assert.equal(await lookup(), null);
  const revised = planScaffold({
    binding: { ...w.admission.binding, head: changed, tree: otherTree },
    basePlan: plan,
    inventory: count.inventory,
  });
  const second = await storeFullSelection(store, { contract, basePlan: plan, scaffold: revised });
  const run = newRun();
  await start(false, second, run);
  assert.equal(w.witnessed.length, 6);
  toy.run('checkout', '--quiet', '--detach', head);
  // The newer result cannot itself match this tree. Its pass leaves the first
  // eligible. Stop its disposable journal just after a start to test the twin.
  assert.equal(await lookup(), original);
  const file = join(w.journalRoot, run, 'journal');
  const full = readFileSync(file, 'utf8');
  const lines = full.trimEnd().split('\n');
  assert.equal(JSON.parse(lines[1]!).entry, 'start');
  writeFileSync(file, lines.slice(0, 2).join('\n') + '\n');
  assert.equal(await lookup(), null);
  writeFileSync(file, full);
  assert.equal(await lookup(), original);
  await start(true);
  assert.equal(await lookup(), null);
  const next = await start();
  assert.equal(await lookup(), next);
});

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
    baseFiles: { '.gitignore': '.cache\n.installed\n' },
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
  const verify = () =>
    runVerification({
      inventory,
      admission: { ...admission, approval },
      execution: input({ adapter }),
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
    green: result.green,
    cache,
    installed,
    moved,
    journal: join(w.journalRoot, index[0]!.run, 'journal'),
    /** The toy adapter rejects any inventory call, so an answer also shows that none was made. */
    async lookup() {
      const starts = w.witnessed.length;
      const green = await deliveryGreen({ admission, execution: input() });
      assert.equal(w.witnessed.length, starts);
      return green;
    },
  };
}

const commands = ['alpha', 'beta'].map((name) => ({
  group: 'toy-' + name,
  steps: [testStep('toy/test/' + name + '.test.ts', { runner: 'command', inputs: 'repository' })],
}));

test('two project commands can each change the cache only in a complete run', async (t) => {
  const run = await cachedRun(
    t,
    (file, start) => {
      writeFileSync(start === 0 ? file : join(dirname(file), '.installed'), 'new');
    },
    { groups: commands },
  );
  assert.equal(run.moved.length, 2);
  assert.equal(await run.lookup(), run.green);
  const journal = readFileSync(run.journal, 'utf8');
  const lines = journal.trimEnd().split('\n');
  assert.equal(JSON.parse(lines.at(-1)!).entry, 'end');
  writeFileSync(run.journal, lines.slice(0, -1).join('\n') + '\n');
  assert.equal(await run.lookup(), null);
  writeFileSync(run.journal, journal);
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
        rmSync(file);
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
          writeFileSync(file, first ? 'first' : 'last');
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
      const next = await run.verify();
      assert.ok(position >= 2);
      assert.equal(next.green, null);
      assert.equal(next.result.verdict, refusal === 'failed' ? 'failed' : 'blocked');
      if (refusal === 'interrupted') assert.equal(next.result.reason, 'interrupted');
      assert.equal(readFileSync(run.cache, 'utf8'), 'last');
      assert.equal(await run.lookup(), null);
    },
  );
}

test('a command cannot hide a change between writers by restoring the final bytes', async (t) => {
  let gap = false;
  const run = await cachedRun(t, (file) => writeFileSync(file, 'saved'), {
    groups: commands,
    between(file) {
      if (!gap) writeFileSync(file, 'outside');
      gap = true;
    },
  });
  assert.equal(run.moved.length, 2);
  assert.equal(readFileSync(run.cache, 'utf8'), 'saved');
  assert.equal(await run.lookup(), null);
});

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
