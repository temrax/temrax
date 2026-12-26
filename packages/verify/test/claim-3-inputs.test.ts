// Claim 3, continued (see claim-3.test.ts): untracked inputs, outputs, the step body and the
// adapter. Paths, digests and the grant are invented. This file holds ignored inputs, changed
// outputs and a reused report; claim-3-inputs-2.test.ts holds the output that binds later steps, the
// step body and the adapter version.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { buildStep, toyGroups } from './support/world.ts';
import { allGreen, executed, reasonOf, reusedOf, callsOf, withReuse } from './support/reuse.ts';

test("an ignored file that a step may read refuses the original; the step's own outputs do not", async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  // The build writes the same output each time: the tests that may read it see the same state.
  const build = ends(0, undefined, (checkout) => {
    mkdirSync(join(checkout, 'toy-build-output/app'), { recursive: true });
    writeFileSync(join(checkout, 'toy-build-output/app/main.js'), 'built\n');
  });
  mkdirSync(join(root, 'toy-build-output'), { recursive: true });
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'one\n');
  executed(await executePlan(withReuse(world, { ...allGreen, build }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build }, 2)));
  assert.ok(twin.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
  // An ignored file no step writes changes: every step may read it.
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'two\n');
  const changed = executed(await executePlan(withReuse(world, { ...allGreen, build }, 3)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(changed, world, member), 'inputs_changed', member);
});

test('an empty folder counts for the original: made with it, it does not stand for a checkout without it', async (t) => {
  const world = await executionWorld(t);
  const folder = join(world.world.toy.repository, 'toy', 'static');
  const again = async (number: number) => {
    const run = executed(await executePlan(withReuse(world, allGreen, number)));
    assert.equal(run.verdict, 'passed');
    return run;
  };
  mkdirSync(folder);
  await again(1);
  const twin = await again(2);
  assert.ok(twin.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
  rmSync(folder, { recursive: true });
  const without = await again(3);
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(without, world, member), 'inputs_changed', member);
});

test('outputs changed on disk refuse the reuse of the step that wrote them', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const writes = ends(0, undefined, (root) => {
    rmSync(join(root, 'toy-build-output'), { recursive: true, force: true });
    mkdirSync(join(root, 'toy-build-output'), { recursive: true });
    writeFileSync(join(root, 'toy-build-output/app.js'), 'built\n');
  });
  executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 2)));
  assert.ok(reusedOf(twin, world, 'build'));
  writeFileSync(join(world.world.toy.repository, 'toy-build-output/app.js'), 'changed\n');
  const changed = executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 3)));
  assert.equal(reasonOf(changed, world, 'build'), 'outputs_changed');
});

test('a test step whose declared output is its report is reused after its report folder is cleared', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, outputs: ['.toy-reports/beta.json'] })),
        }
      : group,
  );
  const world = await executionWorld(t, { groups });
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // `withReuse` clears the report folder before the run, as a verify command does.
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.ok(reusedOf(second, world, 'beta'));
  assert.equal(callsOf(world, 'beta'), 1);
});
