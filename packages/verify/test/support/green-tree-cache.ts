import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import {
  countCases,
  deliveryGreen,
  indexJournals,
  planScaffold,
  runVerification,
  storeFullSelection,
  type AdapterGroup,
  type ExecutionInput,
} from '../../src/index.ts';
import { executionWorld, toyAdapter, type Script } from './execution.ts';
import { inventoryAnswer, newRun, passing } from './verification.ts';
import { testStep } from './world.ts';

/** A plan's only passing run, with an ignored cache and dependency, and the lookup after it. */
export async function cachedRun(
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

export const commands = ['alpha', 'beta'].map((name) => ({
  group: 'toy-' + name,
  steps: [testStep('toy/test/' + name + '.test.ts', { runner: 'command', inputs: 'repository' })],
}));
