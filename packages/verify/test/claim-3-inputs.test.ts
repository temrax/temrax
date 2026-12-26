// Claim 3, continued (see claim-3.test.ts): untracked inputs, outputs, the step body and the
// adapter. Paths, digests and the grant are invented. This file holds ignored inputs, changed
// outputs and a reused report; claim-3-inputs-2.test.ts holds the output that binds later steps, the
// step body and the adapter version.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan, loadJournal } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { bytes } from './support/execution-cases.ts';
import { linksToFiles } from './support/links.ts';
import { buildStep, toyGroups } from './support/world.ts';
import {
  allGreen,
  executed,
  reasonOf,
  readmit,
  reusedOf,
  callsOf,
  withReuse,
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
  // Under another name first, then not at all.
  const renamed = join(world.world.toy.repository, 'toy', 'public');
  renameSync(folder, renamed);
  const other = await again(3);
  rmSync(renamed, { recursive: true });
  const without = await again(4);
  for (const member of ['build', 'alpha', 'beta'])
    for (const run of [other, without])
      assert.equal(reasonOf(run, world, member), 'inputs_changed', member);
});

test('an empty output folder counts for the reuse of the step that made it', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { ...group, steps: [buildStep({ outputs: ['toy/static/dist/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const parent = join(world.world.toy.repository, 'toy', 'static');
  const build = ends(0, undefined, () => mkdirSync(join(parent, 'dist/a'), { recursive: true }));
  const again = async (number: number) => {
    const run = executed(await executePlan(withReuse(world, { ...allGreen, build }, number)));
    assert.equal(run.verdict, 'passed');
    return run;
  };
  await again(1);
  assert.ok(reusedOf(await again(2), world, 'build'));
  // The output alone, then the folder above it, which nothing else would notice.
  for (const [number, gone] of [
    [3, join(parent, 'dist')],
    [4, parent],
  ] as const) {
    rmSync(gone, { recursive: true });
    assert.equal(reasonOf(await again(number), world, 'build'), 'outputs_changed', gone);
    assert.equal(callsOf(world, 'build'), number - 1);
  }
  // As many empty folders as before, one under another name.
  renameSync(join(parent, 'dist/a'), join(parent, 'dist/b'));
  assert.equal(reasonOf(await again(5), world, 'build'), 'outputs_changed');
});

test('a checkout without a link text, an empty folder or a name that is no text is bound as by earlier versions', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { ...group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const { toy } = world.world;
  toy.write({ 'toy-build-output/shared.cfg': 'one\n' });
  const build = ends(0, undefined, () => toy.write({ 'toy-build-output/app/main.js': 'built\n' }));
  const run = executed(await executePlan(world.input({ ...allGreen, build })));
  // The two texts as version 1.0.0 writes them, put together here by hand.
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const tracked = toy
    .run('ls-tree', '-r', 'HEAD')
    .split('\n')
    .map((line) => /^(\d+) \w+ (\w+)\t(.+)$/u.exec(line)!)
    .map(([, mode, object, path]) => [path, mode, object]);
  const ignored = sha256(JSON.stringify([['toy-build-output/shared.cfg', sha256('one\n')]]));
  const tree = toy.run('rev-parse', 'HEAD^{tree}');
  const inputs = JSON.stringify({ entries: tracked, ignored, inputs: 'repository', tree });
  const first = loadJournal(world.journalRoot, run.run).dispatches[0]!;
  const dispatch = JSON.parse(await bytes(world, first.dispatch));
  assert.equal(dispatch.effective.inputs, sha256(inputs));
  // And the two digests that the code of main `e9b07ffd`, before this change, wrote for this checkout.
  const before = {
    inputs: '30127b2b97e659ae5e178f0929125e75a9e040cedf62692e4cbbce2113fc2ed9',
    outputs: '1bdc343c912cdbb691d7383b2bade0bc0c14de2d6f133c467babf24949b3becc',
  };
  assert.equal(dispatch.effective.inputs, before.inputs);
  const files = [['toy-build-output/app/main.js', sha256('built\n')]];
  const outputs = JSON.stringify({ files, outputs: ['toy-build-output/app/'] });
  assert.equal(await bytes(world, sha256(outputs)), outputs);
  assert.equal(await bytes(world, before.outputs), outputs);
});

test('ignored files and outputs are bound in the order of their paths, a link by its target', async (t) => {
  if (!linksToFiles(t)) return;
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { ...group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const { toy } = world.world;
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const lay = (folder: string) => {
    toy.write({ [`${folder}/z.txt`]: `${folder}\n` });
    symlinkSync('z.txt', join(toy.repository, folder, 'a.txt'));
  };
  const pairs = (folder: string) => [
    [`${folder}/a.txt`, 'link:z.txt'],
    [`${folder}/z.txt`, sha256(`${folder}\n`)],
  ];
  lay('toy-build-output/shared');
  const build = ends(0, undefined, () => lay('toy-build-output/app'));
  const run = executed(await executePlan(world.input({ ...allGreen, build })));
  const entries = toy
    .run('ls-tree', '-r', 'HEAD')
    .split('\n')
    .map((line) => /^(\d+) \w+ (\w+)\t(.+)$/u.exec(line)!)
    .map(([, mode, object, path]) => [path, mode, object]);
  const ignored = sha256(JSON.stringify(pairs('toy-build-output/shared')));
  const tree = toy.run('rev-parse', 'HEAD^{tree}');
  const first = loadJournal(world.journalRoot, run.run).dispatches[0]!;
  const dispatch = JSON.parse(await bytes(world, first.dispatch));
  const inputs = JSON.stringify({ entries, ignored, inputs: 'repository', tree });
  assert.equal(dispatch.effective.inputs, sha256(inputs));
  const files = pairs('toy-build-output/app');
  const outputs = JSON.stringify({ files, outputs: ['toy-build-output/app/'] });
  assert.equal(await bytes(world, sha256(outputs)), outputs);
});

test('a tracked link and the file with its text are two inputs', async (t) => {
  if (process.platform === 'win32')
    return t.skip('a link to a file needs a right of its own there');
  for (const first of ['link', 'text'] as const) {
    const world = await executionWorld(t);
    const { toy } = world.world;
    const link = join(toy.repository, 'toy', 'current');
    // With this setting both forms are clean.
    toy.run('config', 'core.symlinks', 'false');
    symlinkSync('src/alpha.ts', link);
    const plan = await readmit(world, {});
    assert.match(toy.run('ls-tree', 'HEAD', 'toy/current'), /^120000 /u);
    const again = async (number: number) => {
      const run = executed(await executePlan(withReuse(world, allGreen, number, {}, plan)));
      assert.equal(run.verdict, 'passed');
      return run;
    };
    const lay = (form: 'link' | 'text') => {
      unlinkSync(link);
      if (form === 'link') symlinkSync('src/alpha.ts', link);
      else writeFileSync(link, 'src/alpha.ts');
    };
    lay(first);
    await again(1);
    assert.ok(
      (await again(2)).obligations.every((entry) => entry.outcome === 'passed' && entry.reused),
    );
    lay(first === 'link' ? 'text' : 'link');
    const other = await again(3);
    for (const member of ['build', 'alpha', 'beta'])
      assert.equal(reasonOf(other, world, member), 'inputs_changed', `${first} ${member}`);
    assert.ok(
      (await again(4)).obligations.every((entry) => entry.outcome === 'passed' && entry.reused),
    );
  }
});

test('a file whose name is no text ends the reuse, as an input and as an output', async (t) => {
  if (process.platform !== 'linux') return t.skip('only Linux holds such a name');
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { ...group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  for (const [folder, reason] of [
    ['toy-build-output/cache/', 'inputs_unbound'],
    ['toy-build-output/app/', 'outputs_changed'],
  ] as const) {
    const world = await executionWorld(t, { groups });
    const root = world.world.toy.repository;
    const build = ends(0, undefined, () => {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(Buffer.concat([Buffer.from(join(root, folder)), Buffer.from([0xff])]), 'x');
    });
    for (const number of [1, 2]) {
      const run = executed(await executePlan(withReuse(world, { ...allGreen, build }, number)));
      assert.equal(run.verdict, 'passed', folder);
      if (number === 2) assert.equal(reasonOf(run, world, 'build'), reason, folder);
    }
    // Without that file no result made beside it stands either.
    rmSync(Buffer.concat([Buffer.from(join(root, folder)), Buffer.from([0xff])]));
    const calls = callsOf(world, 'build');
    executed(await executePlan(withReuse(world, { ...allGreen, build }, 3)));
    assert.equal(callsOf(world, 'build'), calls + 1, folder);
  }
});

test('an ignored file whose name is no text stops the run in the root and beside tracked files', async (t) => {
  if (process.platform !== 'linux') return t.skip('only Linux holds such a name');
  for (const folder of ['', 'toy/']) {
    const world = await executionWorld(t, { baseFiles: { '.gitignore': '*.log\n' } });
    const place = Buffer.from(`${world.world.toy.repository}/${folder}`);
    const file = Buffer.concat([place, Buffer.from([0xff]), Buffer.from('.log')]);
    writeFileSync(file, 'x');
    await assert.rejects(executePlan(withReuse(world, allGreen, 1)), { code: 'git_failed' });
    assert.equal(callsOf(world, 'build'), 0, folder);
    rmSync(file);
    const run = executed(await executePlan(withReuse(world, allGreen, 2)));
    assert.equal(run.verdict, 'passed', folder);
  }
});

test('a result made beside a file whose name is no text does not stand for a checkout without it', async (t) => {
  if (process.platform !== 'linux') return t.skip('only Linux holds such a name');
  const world = await executionWorld(t);
  const folder = join(world.world.toy.repository, 'toy-build-output/cache/');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'keep'), 'x');
  const file = Buffer.concat([Buffer.from(folder), Buffer.from([0xff])]);
  writeFileSync(file, 'x');
  executed(await executePlan(withReuse(world, allGreen, 1)));
  rmSync(file);
  const without = executed(await executePlan(withReuse(world, allGreen, 2)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(without, world, member), 'inputs_changed', member);
  assert.ok(reusedOf(executed(await executePlan(withReuse(world, allGreen, 3))), world, 'build'));
});

test('an empty folder that leads to an output nobody made counts for the reuse', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { ...group, steps: [buildStep({ outputs: ['toy/work/deep/errors.txt'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const folder = join(world.world.toy.repository, 'toy', 'work');
  const again = async (number: number) =>
    executed(await executePlan(withReuse(world, allGreen, number)));
  mkdirSync(folder);
  await again(1);
  assert.ok(reusedOf(await again(2), world, 'build'));
  rmSync(folder, { recursive: true });
  assert.equal(reasonOf(await again(3), world, 'build'), 'outputs_changed');
  assert.ok(reusedOf(await again(4), world, 'build'));
  mkdirSync(join(folder, 'deep'), { recursive: true });
  assert.equal(reasonOf(await again(5), world, 'build'), 'outputs_changed');
});

test('a step with an empty folder above its outputs runs again, that of its own report included', async (t) => {
  const groups = toyGroups().map((group) => ({
    ...group,
    steps: group.steps.map((step) =>
      step.class === 'test' ? { ...step, outputs: ['.toy-reports/extra.txt'] } : step,
    ),
  }));
  const world = await executionWorld(t, { groups });
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // The reports of the first run are gone, the folder is still there.
  const input = withReuse(world, allGreen, 2);
  mkdirSync(join(world.world.toy.repository, '.toy-reports'));
  const twin = executed(await executePlan(input));
  // The first test step finds the folder empty, the second one the report of the first.
  assert.equal(twin.verdict, 'passed');
  assert.equal(reasonOf(twin, world, 'beta'), 'outputs_changed');
  assert.ok(reusedOf(twin, world, 'alpha'));
  assert.equal(callsOf(world, 'beta'), 2);
  // The valid twin: without the folder, as a command leaves it that clears the reports.
  const cleared = executed(await executePlan(withReuse(world, allGreen, 3)));
  for (const member of ['beta', 'alpha']) assert.ok(reusedOf(cleared, world, member), member);
  assert.equal(callsOf(world, 'beta'), 2);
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
