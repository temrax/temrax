// Which green record counts for a tree: the tree itself, the run and its inputs. What a command may
// change in ignored files is in green-tree-cache.test.ts.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { executionWorld, ends, toyReport } from './support/execution.ts';
import { newRun } from './support/verification.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  deliveryGreen,
  runVerification,
  storeFullSelection,
  countCases,
  planScaffold,
  recheck,
  type RecheckInput,
} from '../src/index.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';
import { withoutExecutions } from './support/green-tree.ts';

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
  const missing = withoutExecutions(w.store);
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
