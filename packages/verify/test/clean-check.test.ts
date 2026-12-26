// The clean check after the third narrow review round: names keep their case, paths Git cannot be
// told exactly on a line fail closed, the executable bit is the owner's, and commit-graph files
// cannot add parents.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { noGraftsPath, noHooksPath } from '../src/git.ts';
import { admitPlan, planBinding, planScaffold, type Admission } from '../src/index.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { toyProfile } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;

/** Plans and approves the candidate as it is now against a base, and admits it. */
async function admitNow(world: ToyWorld, base = world.base): Promise<Admission> {
  const { plan, inventory } = await world.planNow({ base });
  const binding = planBinding({
    head: world.toy.run('rev-parse', 'HEAD'),
    tree: world.toy.run('rev-parse', 'HEAD^{tree}'),
    base,
    contract: world.contract,
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.approve({}, scaffold, plan);
  return admitPlan(world.admission({ approval, base, basePlan: plan, inventory }));
}
const posixOnly = (t: TestContext, why: string) => {
  if (process.platform !== 'win32') return false;
  t.skip(why);
  return true;
};

test('a name whose case differs from the tree is another file', async (t) => {
  const world = await toyWorld(t);
  const folder = join(world.toy.repository, 'toy', 'src');
  renameSync(join(folder, 'beta.ts'), join(folder, 'Beta.ts'));
  // Positive control where the repository compares names without case: Git sees nothing.
  if (world.toy.run('config', '--get', '--default', 'false', 'core.ignorecase') === 'true')
    assert.equal(world.toy.run('status', '--porcelain'), '');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  renameSync(join(folder, 'Beta.ts'), join(folder, 'beta.ts'));
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('a quoted name is checked as itself, never as the name inside the quotes', async (t) => {
  if (posixOnly(t, 'Windows names hold no quote')) return;
  for (const name of ['"q"', '"q"/evil.test.ts']) {
    const world = await toyWorld(t);
    // Such a name can never be a changed path of a plan (the record's path form refuses it), so
    // it sits in the base, unchanged, and the plan is made against that base.
    const base = world.toy.commit({ q: 'same bytes\n', [name]: 'same bytes\n' }, 'Toy quoted');
    assert.equal(reasonOf(await admitNow(world, base)), 'admitted', name);
    // Only the quoted file changes; `q` still holds the bound bytes.
    world.toy.write({ [name]: 'other bytes\n' });
    assert.equal(reasonOf(await admitNow(world, base)), 'dirty_tree', name);
  }
});

test('a tree path with a carriage return cannot be named exactly and fails closed', async (t) => {
  if (posixOnly(t, 'Windows names hold no carriage return')) return;
  const world = await toyWorld(t);
  const base = world.toy.commit({ 'toy/src/carriage\r': 'same\n' }, 'Toy CR');
  // Unchanged, the path still cannot be checked: refused, never read as clean.
  assert.equal(reasonOf(await admitNow(world, base)), 'dirty_tree');
});

test('a changed path that the record form refuses can never be planned', async (t) => {
  if (posixOnly(t, 'Windows names hold no quote')) return;
  const world = await toyWorld(t);
  world.toy.commit({ '"q"': 'bytes\n' }, 'Toy quoted change');
  await assert.rejects(
    world.planNow(),
    (error: unknown) => (error as { code?: string }).code === 'invalid_plan',
  );
});

test('an empty folder is no addition, a file in it and a special file are', async (t) => {
  const world = await toyWorld(t);
  mkdirSync(join(world.toy.repository, 'toy', 'empty'));
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  writeFileSync(join(world.toy.repository, 'toy', 'empty', 'file'), '');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(world.toy.repository, 'toy', 'empty'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  if (process.platform === 'win32') return;
  execFileSync('mkfifo', [join(world.toy.repository, 'toy', 'src', 'pipe')]);
  // Positive control: Git lists nothing for the FIFO.
  assert.equal(world.toy.run('status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
});

test('the hooks folder and the graft file named to Git can never exist', () => {
  for (const path of [noHooksPath, noGraftsPath]) {
    assert.equal(statSync(dirname(path)).isFile(), true, path);
    assert.equal(existsSync(path), false, path);
  }
});

test('the executable bit is the owner bit', async (t) => {
  if (posixOnly(t, 'Windows records no executable bit')) return;
  const world = await toyWorld(t);
  const script = join(world.toy.repository, 'toy', 'run.sh');
  writeFileSync(script, '#!/bin/sh\necho toy\n');
  chmodSync(script, 0o755);
  world.toy.commit({}, 'Toy script');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
  // Others may execute, the owner may not: to Git this is a plain file.
  chmodSync(script, 0o645);
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  chmodSync(script, 0o755);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
});

/** Gives `child` the parent `parent` in the repository's commit-graph file, as a forger could. */
function forgeGraphParent(world: ToyWorld, child: string, parent: string): void {
  // Topological levels only, so the forged edge is not cut off by commit dates.
  world.toy.run('-c', 'commitGraph.generationVersion=1', 'commit-graph', 'write', '--reachable');
  const file = join(world.toy.repository, '.git', 'objects', 'info', 'commit-graph');
  const graph = readFileSync(file);
  const chunks = graph[6]!;
  const offsetOf = (id: string) => {
    for (let index = 0; index < chunks; index += 1) {
      const at = 8 + index * 12;
      if (graph.toString('latin1', at, at + 4) === id) return Number(graph.readBigUInt64BE(at + 4));
    }
    throw new Error('chunk ' + id + ' missing');
  };
  const lookup = offsetOf('OIDL');
  const count = graph.readUInt32BE(offsetOf('OIDF') + 255 * 4);
  const position = (commit: string) => {
    for (let index = 0; index < count; index += 1)
      if (graph.toString('hex', lookup + index * 20, lookup + index * 20 + 20) === commit)
        return index;
    throw new Error('commit missing from the graph');
  };
  graph.writeUInt32BE(position(parent), offsetOf('CDAT') + position(child) * 36 + 20);
  // Git writes the file read-only.
  chmodSync(file, 0o644);
  writeFileSync(file, graph);
}

test('a commit-graph file cannot make the base an ancestor', async (t) => {
  const world = await toyWorld(t);
  const branch = world.toy.run('rev-parse', '--abbrev-ref', 'HEAD');
  world.toy.run('checkout', '--quiet', '-b', 'sibling', world.ancestor);
  const sibling = world.toy.commit({ 'side.txt': 'side\n' }, 'Toy sibling');
  world.toy.run('checkout', '--quiet', branch);
  forgeGraphParent(world, world.head, sibling);
  // Positive control: Git itself, reading the graph, now names the sibling as the head's parent
  // (Git 2.50's `merge-base` does not follow it; other versions or commands may).
  assert.equal(
    world.toy.run('rev-list', '--parents', '-1', world.head),
    `${world.head} ${sibling}`,
  );
  const atSibling = await world.planNow({ base: sibling });
  assert.equal(
    reasonOf(
      await admitPlan(
        world.admission({
          base: sibling,
          basePlan: atSibling.plan,
          inventory: atSibling.inventory,
        }),
      ),
    ),
    'base_not_ancestor',
  );
  // The twin: the true base still starts with the forged graph present.
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

for (const [kind, parent, original, variant] of [
  ['file', 'toy/test', 'beta.test.ts', 'beta.TEST.TS'],
  ['folder', 'toy', 'src', 'Src'],
] as const) {
  test('an ignored case-only rename of a tracked ' + kind + ' changes the tree', async (t) => {
    const world = await toyWorld(t);
    const directory = join(world.toy.repository, parent);
    const exact = join(directory, original);
    const renamed = join(directory, variant);
    const ignore = join(directory, '.gitignore');
    const rules = '.gitignore\n' + variant + '\n';
    writeFileSync(ignore, rules, { flag: 'wx' });
    const admission = world.admission();
    function checkListing(present: string, absent: string) {
      const names = readdirSync(directory);
      assert.ok(names.includes(present));
      assert.ok(!names.includes(absent));
      assert.equal(readFileSync(ignore, 'utf8'), rules);
      assert.equal(
        world.toy.run(
          '-c',
          'core.ignorecase=false',
          'ls-files',
          '--others',
          '--exclude-per-directory=.gitignore',
        ),
        '',
      );
    }
    renameSync(exact, renamed);
    checkListing(variant, original);
    t.diagnostic('original spelling still resolves: ' + existsSync(exact));
    const changed = reasonOf(await admitPlan(admission));
    renameSync(renamed, exact);
    checkListing(original, variant);
    const restored = reasonOf(await admitPlan(admission));
    assert.deepEqual([changed, restored], ['dirty_tree', 'admitted']);
  });
}

test('a tracked link must still name its committed target', async (t) => {
  if (posixOnly(t, 'the fixture requires POSIX links')) return;
  const world = await toyWorld(t);
  const link = join(world.toy.repository, 'source-link');
  symlinkSync('toy/src/alpha.ts', link);
  const base = world.toy.commit({}, 'Track a source link');
  assert.equal(reasonOf(await admitNow(world, base)), 'admitted');
  rmSync(link);
  symlinkSync('toy/src/beta.ts', link);
  assert.equal(reasonOf(await admitNow(world, base)), 'dirty_tree');
  rmSync(link);
  symlinkSync('toy/src/alpha.ts', link);
  assert.equal(reasonOf(await admitNow(world, base)), 'admitted');
});
