// Claim 3, continued (see claim-3.test.ts): links among the untracked files and outputs, and/n// reports taken over. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { buildStep, temporaryFolder, toyGroups } from './support/world.ts';
import {
  allGreen,
  grant,
  executed,
  reasonOf,
  reusedOf,
  withReuse,
  readmit,
} from './support/reuse.ts';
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
