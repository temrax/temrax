// Claim 3, continued (see claim-3-inputs.test.ts): another step's output, the step body and the
// adapter version. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  admitPlan,
  executePlan,
  planBinding,
  planScaffold,
  type AdmittedPlan,
} from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { buildStep, toyGroups } from './support/world.ts';
import { allGreen, grant, executed, reasonOf, reusedOf, withReuse } from './support/reuse.ts';

test("another step's output that is not ignored binds the steps after it", async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy/dist/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  const builds = (text: string) =>
    ends(0, undefined, (checkout) => {
      mkdirSync(join(checkout, 'toy/dist'), { recursive: true });
      writeFileSync(join(checkout, 'toy/dist/app.js'), text);
    });
  // The build's output is not ignored: a run starts only on a clean checkout, so it goes first.
  const clean = () => rmSync(join(root, 'toy/dist'), { recursive: true, force: true });
  executed(await executePlan(withReuse(world, { ...allGreen, build: builds('one\n') }, 1)));
  clean();
  // The build writes other bytes: the tests that may read them run again.
  const other = executed(
    await executePlan(withReuse(world, { ...allGreen, build: builds('two\n') }, 2)),
  );
  assert.equal(reasonOf(other, world, 'alpha'), 'inputs_changed');
  assert.equal(reasonOf(other, world, 'beta'), 'inputs_changed');
  clean();
  // Twin: the same bytes again, and the tests are taken over.
  const same = executed(
    await executePlan(withReuse(world, { ...allGreen, build: builds('two\n') }, 3)),
  );
  assert.ok(reusedOf(same, world, 'alpha'));
  assert.ok(reusedOf(same, world, 'beta'));
});

test('an original of the same identity but another step body is not taken over', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // The same head planned with the beta step needing a capture: its identity does not change.
  const capture = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, needs: { window: false, capture: true } })),
        }
      : group,
  );
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow({ groups: capture });
  const binding = planBinding({
    head: world.admission.binding.head,
    tree: world.admission.binding.tree,
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  const admission = admitted as AdmittedPlan;
  const beta = admission.steps.find((step) => step.needs.capture)!;
  assert.equal(beta.id, world.stepOf('beta').id);
  const obligations = admission.steps.map((step) => ({
    step,
    qualification: { outcome: 'qualified' as const, reason: null },
    report:
      step.class === 'test'
        ? {
            path: `.toy-reports/${step.command.args
              .at(-1)!
              .split('/')
              .at(-1)!
              .replace(/\.test\.ts$/u, '')}.json`,
            stdout: false,
          }
        : null,
  }));
  const second = executed(
    await executePlan(
      withReuse(world, allGreen, 2, { obligations }, { admission, basePlan: plan }),
    ),
  );
  assert.equal(reasonOf(second, world, 'beta'), 'step_changed');
  assert.ok(reusedOf(second, world, 'alpha'));
});

test("an original made under another adapter version is not taken over under this one's grant", async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow({ adapterVersion: 2 });
  const binding = planBinding({
    head: world.admission.binding.head,
    tree: world.admission.binding.tree,
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  const second = executed(
    await executePlan(
      withReuse(
        world,
        allGreen,
        2,
        { reuse: { grant: { ...grant, version: 2 }, resume: null } },
        { admission: admitted as AdmittedPlan, basePlan: plan },
      ),
    ),
  );
  assert.equal(second.reuse.state, 'granted');
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'adapter_changed', member);
});
