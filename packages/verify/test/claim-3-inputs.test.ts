// Claim 3, continued (see claim-3.test.ts): untracked inputs, outputs, links, reports, the step
// body and the adapter. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { buildStep, temporaryFolder, toyGroups } from './support/world.ts';
import {
  allGreen,
  grant,
  executed,
  reasonOf,
  reusedOf,
  callsOf,
  withReuse,
  readmit,
} from './support/reuse.ts';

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

test('a link out of the checkout among the untracked files leaves the inputs unbound', async (t) => {
  const world = await executionWorld(t);
  const outside = temporaryFolder(t, 'outside');
  writeFileSync(join(outside, 'dependency.js'), 'one\n');
  const root = world.world.toy.repository;
  mkdirSync(join(root, 'toy-build-output'), { recursive: true });
  symlinkSync(outside, join(root, 'toy-build-output/dependency'), 'junction');
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'inputs_unbound', member);
});

test('an output link pointed elsewhere refuses the reuse of the step that wrote it', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  mkdirSync(join(root, 'toy-build-output/one'), { recursive: true });
  mkdirSync(join(root, 'toy-build-output/two'), { recursive: true });
  const linking = ends(0, undefined, (checkout) => {
    mkdirSync(join(checkout, 'toy-build-output/app'), { recursive: true });
    symlinkSync(
      join(checkout, 'toy-build-output/one'),
      join(checkout, 'toy-build-output/app/current'),
      'junction',
    );
  });
  executed(await executePlan(withReuse(world, { ...allGreen, build: linking }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build: linking }, 2)));
  assert.ok(reusedOf(twin, world, 'build'));
  rmSync(join(root, 'toy-build-output/app/current'), { recursive: true, force: true });
  symlinkSync(
    join(root, 'toy-build-output/two'),
    join(root, 'toy-build-output/app/current'),
    'junction',
  );
  const retargeted = executed(
    await executePlan(withReuse(world, { ...allGreen, build: linking }, 3)),
  );
  assert.equal(reasonOf(retargeted, world, 'build'), 'outputs_changed');
});

test('a report taken over is put back on disk, and a stale report is an input of the steps before it', async (t) => {
  const world = await executionWorld(t);
  const root = world.world.toy.repository;
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  const reportOf = (member: string) => join(root, '.toy-reports', `${member}.json`);
  const originalAlpha = readFileSync(reportOf('alpha'));
  // Run 2 takes everything over: the reports the originals left are on disk again for later steps.
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.ok(reusedOf(second, world, 'alpha') && reusedOf(second, world, 'beta'));
  assert.deepEqual(readFileSync(reportOf('alpha')), originalAlpha);
  // With the reports ignored, one of an obligation that has not run yet may lie on disk, stale.
  const ignored = await readmit(world, { '.gitignore': 'toy-build-output/\n.toy-reports/\n' });
  const order = (run: ReturnType<typeof executed>) => run.obligations.map((entry) => entry.step);
  const steps = order(first);
  const [early, late] = ['alpha', 'beta'].sort(
    (one, two) => steps.indexOf(world.stepOf(one).id) - steps.indexOf(world.stepOf(two).id),
  ) as [string, string];
  const stale = (bytes: string) => {
    mkdirSync(join(root, '.toy-reports'), { recursive: true });
    writeFileSync(reportOf(late), bytes);
  };
  executed(await executePlan(withReuse(world, allGreen, 3, {}, ignored)));
  const fresh = withReuse(world, allGreen, 4, {}, ignored);
  stale('stale one');
  const fourth = executed(await executePlan(fresh));
  assert.equal(reasonOf(fourth, world, early), 'inputs_changed');
  // Twin: the same stale bytes again, and the earlier step's original from run 4 stands.
  const again = withReuse(world, allGreen, 5, {}, ignored);
  stale('stale one');
  const fifth = executed(await executePlan(again));
  assert.ok(reusedOf(fifth, world, early));
  // Other stale bytes: refused again.
  const other = withReuse(world, allGreen, 6, {}, ignored);
  stale('stale two');
  const sixth = executed(await executePlan(other));
  assert.equal(reasonOf(sixth, world, early), 'inputs_changed');
});

test('an original without stored report bytes is not taken over; with them its report goes back', async (t) => {
  const reportFile = 'toy-build-output/build-report.json';
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: [reportFile] })] }
      : group,
  );
  const run = async (size: number, first: number) => {
    const world = await executionWorld(t, { groups });
    const obligations = world.obligations((step) =>
      step.class === 'build' ? { report: { path: reportFile, stdout: false } } : {},
    );
    const bytes = Buffer.alloc(size, 0x7b);
    const build = ends(0, undefined, (checkout) => {
      mkdirSync(join(checkout, 'toy-build-output'), { recursive: true });
      writeFileSync(join(checkout, reportFile), bytes);
    });
    const scripts = { ...allGreen, build };
    executed(await executePlan(withReuse(world, scripts, first, { obligations })));
    const second = executed(
      await executePlan(withReuse(world, scripts, first + 1, { obligations })),
    );
    return { world, second, bytes };
  };
  // A report too large to keep (over 64 MiB): the original's receipt names none, so it does not stand.
  const large = await run(64 * 1024 * 1024 + 1, 1);
  assert.equal(reasonOf(large.second, large.world, 'build'), 'incomplete_receipt');
  assert.equal(reusedOf(large.second, large.world, 'build'), null);
  // Twin: a small report is stored, the build is taken over, and its report is back on disk.
  const small = await run(64, 1);
  assert.ok(reusedOf(small.second, small.world, 'build'));
  assert.deepEqual(readFileSync(join(small.world.world.toy.repository, reportFile)), small.bytes);
});
