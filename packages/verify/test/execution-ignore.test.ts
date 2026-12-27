import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { buildStep, toyGroups } from './support/world.ts';
import { readmit, withReuse } from './support/reuse.ts';
import { allGreen, bytes, executed, result } from './support/execution-cases.ts';
import { linksToFiles } from './support/links.ts';

test('an ignore file a step adds outside its outputs is foreign; a tracked ignore rule is not', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/hidden'), { recursive: true });
          writeFileSync(join(root, 'toy/hidden/.gitignore'), '*\n');
          writeFileSync(join(root, 'toy/hidden/planted.test.ts'), '// planted\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  // The same with the ignore file's name in another case, which a case-insensitive file system
  // opens as the folder's ignore file.
  const cased = await executionWorld(t);
  const casedRun = executed(
    await executePlan(
      cased.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/hidden'), { recursive: true });
          writeFileSync(join(root, 'toy/hidden/.GITIGNORE'), '*\n');
          writeFileSync(join(root, 'toy/hidden/planted.test.ts'), '// planted\n');
        }),
      }),
    ),
  );
  const casedBuild = result(casedRun, cased, 'build');
  assert.ok(casedBuild.outcome === 'blocked' && casedBuild.reason === 'tree_changed');
  // Twin: a file the tree's own `.gitignore` ignores is no foreign file.
  const twin = await executionWorld(t);
  const ok = executed(
    await executePlan(
      twin.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy-build-output'), { recursive: true });
          writeFileSync(join(root, 'toy-build-output/cache.bin'), 'x\n');
        }),
      }),
    ),
  );
  assert.equal(ok.verdict, 'passed');
});

test('an ignore file with a character that HFS+ passes over in its name is foreign too', async (t) => {
  // A rule of the tree hides the name.
  const name = '.git\u200cignore';
  const world = await executionWorld(t, { baseFiles: { '.gitignore': `${name}\n` } });
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/hidden'), { recursive: true });
          writeFileSync(join(root, 'toy/hidden', name), '*\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
});

test('a step cannot hide a file behind a name that only looks like the ignore file', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          writeFileSync(join(root, 'toy/.g\u0131tignore'), '*\n');
          writeFileSync(join(root, 'toy/planted.test.ts'), '// planted\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
});

test('a file whose name only looks like the ignore file may come where a rule of the commit matches it', async (t) => {
  const alike = '.g\u0131tignore';
  const world = await executionWorld(t, { baseFiles: { '.gitignore': `${alike}\n` } });
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => writeFileSync(join(root, 'toy', alike), '*\n')),
      }),
    ),
  );
  assert.equal(run.verdict, 'passed');
});

test('a step may write beside a folder that the commit ignores whole, whatever ignore file lies in that', async (t) => {
  const output = 'vendor/result.txt';
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build' ? { ...group, steps: [buildStep({ outputs: [output] })] } : group,
  );
  // What the step writes beside its output, and whether that may stand.
  const rows = [
    [null, 'passed'],
    ['vendor/bundle/deep/.gitignore', 'passed'],
    ['vendor/.gitignore', 'tree_changed'],
    ['vendor/other/.gitignore', 'tree_changed'],
  ] as const;
  // Without and with a tracked file in that folder, which makes Git name what lies beside it one by one.
  for (const [more, expected, tracked] of [false, true].flatMap((kept) =>
    rows.map((row) => [...row, kept] as const),
  )) {
    const world = await executionWorld(t, {
      groups,
      baseFiles: { '.gitignore': 'vendor/bundle/\n' },
    });
    const { toy } = world.world;
    if (tracked) {
      toy.write({ 'vendor/bundle/keep': '' });
      toy.run('add', '--force', 'vendor/bundle/keep');
    }
    const plan = await readmit(world, {});
    toy.write({ 'vendor/bundle/.gitignore': '*\n', 'vendor/bundle/a.rb': 'x\n' });
    const build = ends(0, undefined, () =>
      toy.write({ [output]: 'ok\n', ...(more === null ? {} : { [more]: '*\n' }) }),
    );
    const input = withReuse(world, { ...allGreen, build }, 1, { reuse: undefined }, plan);
    const run = executed(await executePlan(input));
    const label = `${more} ${tracked}`;
    if (expected === 'passed') assert.equal(run.verdict, 'passed', label);
    else {
      const step = result(run, world, 'build');
      assert.ok(step.outcome === 'blocked' && step.reason === expected, label);
    }
  }
});

test("an ignore file in a folder that the commit ignores whole is nobody else's, beside a tracked file too", async (t) => {
  const world = await executionWorld(t, { baseFiles: { '.gitignore': '/cache/\n' } });
  const { toy } = world.world;
  // The tracked file makes Git name what lies beside it one by one.
  toy.write({ 'cache/keep': '' });
  toy.run('add', '--force', 'cache/keep');
  const plan = await readmit(world, {});
  const file = join(toy.repository, 'cache/.gitignore');
  const change = (text: string | null) => () =>
    text === null ? rmSync(file) : writeFileSync(file, text);
  for (const [number, text] of ['*\n', '*\n!keep\n', null].entries()) {
    const scripts = { ...allGreen, build: ends(0, undefined, change(text)) };
    const input = withReuse(world, scripts, number + 1, { reuse: undefined }, plan);
    assert.equal(executed(await executePlan(input)).verdict, 'passed', String(text));
  }
});

test('what was there before the run may change as a cache does, and may hide nothing new', async (t) => {
  // The ignore file alone first, so that nothing else can give the answer. Then with what it hides.
  const ignoreFile = (root: string, folder: string, text: string) =>
    writeFileSync(join(root, folder, '.gitignore'), text);
  const plant = (root: string, folder: string) =>
    writeFileSync(join(root, folder, 'planted.test.ts'), 'planted\n');
  const rows: [string, 'passed' | 'tree_changed', (root: string) => void][] = [
    [
      'files of a folder that stays ignored are replaced and added',
      'passed',
      (root) => {
        writeFileSync(join(root, 'cache/a.pyc'), 'another');
        writeFileSync(join(root, 'cache/deep/c.pyc'), 'x');
      },
    ],
    ['the folder gets an ignore file', 'tree_changed', (root) => ignoreFile(root, 'cache', '*\n')],
    ['a folder below it gets one', 'tree_changed', (root) => ignoreFile(root, 'cache/deep', '*\n')],
    [
      'an ignore file that no commit holds says more than before',
      'tree_changed',
      (root) => ignoreFile(root, 'toy', '.gitignore\nplanted.test.ts\n'),
    ],
    [
      'the folder gets one that hides a new file',
      'tree_changed',
      (root) => {
        ignoreFile(root, 'cache', '*\n');
        plant(root, 'cache');
      },
    ],
    [
      'a folder below it gets one in capitals',
      'tree_changed',
      (root) => {
        writeFileSync(join(root, 'cache/deep/.GITIGNORE'), '*\n');
        plant(root, 'cache/deep');
      },
    ],
    [
      'the one that no commit holds hides a new file',
      'tree_changed',
      (root) => {
        ignoreFile(root, 'toy', '.gitignore\nplanted.test.ts\n');
        plant(root, 'toy');
      },
    ],
    ['it is written again as it was', 'passed', (root) => ignoreFile(root, 'toy', '.gitignore\n')],
    [
      'the one that no commit holds is taken away',
      'tree_changed',
      (root) => rmSync(join(root, 'toy/.gitignore')),
    ],
  ];
  for (const [what, expected, change] of rows) {
    const world = await executionWorld(t, { baseFiles: { '.gitignore': '*.pyc\n' } });
    const root = world.world.toy.repository;
    mkdirSync(join(root, 'cache/deep'), { recursive: true });
    writeFileSync(join(root, 'cache/a.pyc'), 'x');
    writeFileSync(join(root, 'cache/deep/b.pyc'), 'x');
    writeFileSync(join(root, 'toy/.gitignore'), '.gitignore\n');
    const run = executed(
      await executePlan(world.input({ ...allGreen, build: ends(0, undefined, change) })),
    );
    if (expected === 'passed') assert.equal(run.verdict, 'passed', what);
    else {
      const build = result(run, world, 'build');
      assert.ok(build.outcome === 'blocked' && build.reason === expected, what);
      assert.deepEqual([run.verdict, run.reason], ['blocked', 'stale_plan'], what);
      const later = run.obligations.filter((entry) => entry !== build);
      assert.ok(later.length > 0 && later.every((entry) => entry.outcome === 'not_run'), what);
    }
  }
});

test('an ignore file a step writes as its own declared output is foreign too', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy/.gitignore'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          writeFileSync(join(root, 'toy/.gitignore'), 'conftest.toy\n');
          writeFileSync(join(root, 'toy/conftest.toy'), 'planted\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
});

test('an untracked ignore file that was there stays as it was, also as the declared output of a step', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy/.gitignore'] })] }
      : group,
  );
  for (const [text, expected] of [
    ['.gitignore\n', 'passed'],
    ['.gitignore\nplanted.test.ts\n', 'tree_changed'],
    [null, 'tree_changed'],
  ] as const) {
    const world = await executionWorld(t, { groups });
    const file = join(world.world.toy.repository, 'toy/.gitignore');
    writeFileSync(file, '.gitignore\n');
    const build = ends(0, undefined, () =>
      text === null ? rmSync(file, { force: true }) : writeFileSync(file, text),
    );
    const run = executed(await executePlan(world.input({ ...allGreen, build })));
    if (expected === 'passed') assert.equal(run.verdict, 'passed');
    else {
      const step = result(run, world, 'build');
      assert.ok(step.outcome === 'blocked' && step.reason === expected, String(text));
    }
  }
});

test('a step that puts an ignore file in place of a link to its bytes changes the tree', async (t) => {
  if (!linksToFiles(t)) return;
  const rules = '.gitignore\nplanted.test.ts\n';
  for (const [replaces, expected] of [
    [true, 'tree_changed'],
    [false, 'passed'],
  ] as const) {
    // The commit ignores the link itself, or its presence would be a change.
    const baseFiles = { '.gitignore': 'toy/.gitignore\n', 'toy/rules.txt': rules };
    const world = await executionWorld(t, { baseFiles });
    const { toy } = world.world;
    const link = join(toy.repository, 'toy/.gitignore');
    symlinkSync('rules.txt', link);
    const build = ends(0, undefined, () => {
      if (!replaces) return;
      rmSync(link);
      // Git reads no rules through a link. From now on they hide the second file.
      toy.write({ 'toy/.gitignore': rules, 'toy/planted.test.ts': 'planted\n' });
    });
    const run = executed(await executePlan(world.input({ ...allGreen, build })));
    if (expected === 'passed') assert.equal(run.verdict, 'passed');
    else {
      const step = result(run, world, 'build');
      assert.ok(step.outcome === 'blocked' && step.reason === expected);
    }
  }
});

test('a step that changes nothing but the form of an ignore file changes the tree', async (t) => {
  if (!linksToFiles(t)) return;
  const rules = '.gitignore\n';
  for (const [before, after] of [
    ['file', 'link'],
    ['link', 'file'],
    ['file', 'file'],
    ['link', 'link'],
  ] as const) {
    const baseFiles = { '.gitignore': 'toy/.gitignore\n', 'toy/rules.txt': rules };
    const world = await executionWorld(t, { baseFiles });
    const file = join(world.world.toy.repository, 'toy/.gitignore');
    const lay = (form: 'file' | 'link') => {
      rmSync(file, { force: true });
      if (form === 'link') symlinkSync('rules.txt', file);
      else writeFileSync(file, rules);
      assert.equal(readFileSync(file, 'utf8'), rules);
    };
    lay(before);
    const build = ends(0, undefined, () => lay(after));
    const run = executed(await executePlan(world.input({ ...allGreen, build })));
    const step = result(run, world, 'build');
    const reason = step.outcome === 'blocked' ? step.reason : step.outcome;
    assert.equal(reason, before === after ? 'passed' : 'tree_changed', `${before}, ${after}`);
  }
});

test("a new folder that the tree's own rules ignore whole may hold an ignore file of its own", async (t) => {
  // As a test runner's cache folder with its own ignore file, in a folder the tree ignores.
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy-build-output/cache'), { recursive: true });
          writeFileSync(join(root, 'toy-build-output/.gitignore'), '*\n');
          writeFileSync(join(root, 'toy-build-output/cache/entry'), 'x\n');
        }),
      }),
    ),
  );
  assert.equal(run.verdict, 'passed');
});
