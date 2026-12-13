// REQ-VERIFY-010. The command witness, independent of the journals, decides what ran.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { admitPlan, executePlan, planBinding, planScaffold } from '../src/index.ts';
import { ends, executionWorld, type ExecutionWorld } from './support/execution.ts';
import { allGreen, executed, grant, red, runId, withReuse } from './support/reuse.ts';
import { toyContract, toyGroups } from './support/world.ts';

// Main picks up one of the candidate's changes independently. In both merges the tree
// stays byte-identical, so a tree digest alone cannot distinguish the two decisions.
async function mergeMain(world: ExecutionWorld, path: string) {
  const { toy, base, head, contract } = world.world;
  rmSync(join(toy.repository, '.toy-reports'), { recursive: true, force: true });
  toy.run('checkout', '--quiet', '--detach', base);
  toy.run('checkout', head, '--', path);
  const moved = toy.commit({}, 'Advance main');
  toy.run('checkout', '--quiet', '--detach', head);
  toy.run('merge', '--quiet', '--no-ff', '-m', 'Merge main', moved);
  const { plan, inventory } = await world.world.planNow({ base: moved });
  const tree = toy.run('rev-parse', 'HEAD^{tree}');
  assert.equal(tree, world.admission.binding.tree);
  const binding = planBinding({
    base: moved,
    head: toy.run('rev-parse', 'HEAD'),
    tree,
    contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admission = await admitPlan(
    world.world.admission({ base: moved, basePlan: plan, inventory, approval }),
  );
  assert.equal(admission.outcome, 'admitted');
  return { admission, basePlan: plan };
}

test('a merge of main restarts the run only when the base change touches the contract scope', async (t) => {
  const world = await executionWorld(t, {
    contract: toyContract({ scope: ['toy/'], risks: [] }),
    groups: toyGroups().filter(({ group }) => group !== 'toy-alpha'),
  });
  const first = executed(
    await executePlan(withReuse(world, { ...allGreen, beta: ends(1, red) }, 1)),
  );
  assert.equal(first.verdict, 'failed');

  for (const [path, run, expected] of [
    ['docs/toy.md', 2, ['beta']],
    ['toy/src/alpha.ts', 3, ['build', 'beta']],
  ] as const) {
    const plan = await mergeMain(world, path);
    const before = world.witnessed.length;
    const input = withReuse(world, allGreen, run, { reuse: { grant, resume: runId(1) } }, plan);
    const result = executed(await executePlan(input));
    assert.equal(result.verdict, 'passed');
    assert.deepEqual(
      world.witnessed.slice(before).map((call) => call.member),
      expected,
      path,
    );
  }
});
