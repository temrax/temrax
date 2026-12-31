// Questions of one moment go to Git together: `HEAD` and full IDs with their trees by one start.
// The answers are compared with Git's own `rev-parse`, name by name.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { admitPlan } from '../src/index.ts';
import { commitsAt, resolveCommit, treeOf } from '../src/git.ts';
import {
  looseFile,
  objectFile,
  swapObjectFile,
} from '../../supervisor/test/support/loose-objects.ts';
import { toyWorld } from './support/approved.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { toyRepository } from './support/world.ts';

for (const objectFormat of ['sha1', 'sha256'] as const)
  test(`one start names the commits and trees that rev-parse names one by one, ${objectFormat}`, async (t) => {
    const toy = toyRepository(t, { 'toy.txt': 'one\n' }, objectFormat);
    const first = toy.run('rev-parse', 'HEAD');
    const second = toy.commit({ 'toy.txt': 'two\n' });
    toy.run('tag', '-a', 'toy', '-m', 'Toy', first);
    // A replacement of a commit is not followed.
    toy.run('replace', first, second);
    const names = [
      'HEAD',
      first,
      second,
      first,
      toy.run('rev-parse', 'toy'),
      toy.run('rev-parse', `${second}^{tree}`),
      toy.run('rev-parse', `${second}:toy.txt`),
      'f'.repeat(first.length),
    ];
    const { result, starts } = await countGitStarts(toy.git, () => commitsAt(toy, names));
    assert.deepEqual(subcommands(starts), ['cat-file']);
    for (const [index, name] of names.entries()) {
      const found = await resolveCommit(toy, name);
      // Git follows a tag to its commit. Its ID is still not the ID of a commit.
      const commit = name === 'HEAD' || found === name ? found : null;
      const expected = commit === null ? null : { commit, tree: await treeOf(toy, commit) };
      assert.deepEqual(result[index], expected, name);
    }
    assert.deepEqual(result.map(Boolean), [true, true, true, true, false, false, false, false]);
  });

test('any other name is no answer and never reaches Git', async (t) => {
  const toy = toyRepository(t, { 'toy.txt': 'toy\n' });
  const head = toy.run('rev-parse', 'HEAD');
  const names = ['', 'main', 'HEAD~0', head.slice(0, 12), head.toUpperCase(), `${head}\nHEAD`];
  const { result, starts } = await countGitStarts(toy.git, () => commitsAt(toy, names));
  assert.deepEqual(result, [null, null, null, null, null, null]);
  assert.equal(starts.length, 0);
  // Beside a good name they leave the answers in their places.
  const tree = await treeOf(toy, head);
  assert.deepEqual(await commitsAt(toy, ['main', head, '', 'HEAD']), [
    null,
    { commit: head, tree },
    null,
    { commit: head, tree },
  ]);
});

test('a moved branch, a missing object and an object with other content are seen by the next question', async (t) => {
  const toy = toyRepository(t, { 'toy.txt': 'one\n' });
  const first = toy.run('rev-parse', 'HEAD');
  const before = await commitsAt(toy, ['HEAD']);
  const second = toy.commit({ 'toy.txt': 'two\n' });
  assert.deepEqual(await commitsAt(toy, ['HEAD']), [
    { commit: second, tree: await treeOf(toy, second) },
  ]);
  const other = objectFile('commit', toy.run('cat-file', 'commit', second) + '\n');
  const restore = swapObjectFile(toy.repository, first, other);
  assert.equal((await commitsAt(toy, [first]))[0], null);
  assert.equal(await resolveCommit(toy, first), null);
  restore();
  assert.deepEqual(await commitsAt(toy, [first]), before);
});

test('a commit named by its ID needs its tree with the content that the ID names', async (t) => {
  const toy = toyRepository(t, { 'toy.txt': 'one\n' });
  const first = toy.run('rev-parse', 'HEAD');
  const tree = await treeOf(toy, first);
  toy.commit({ 'toy.txt': 'two\n' });
  const asked = () => commitsAt(toy, ['HEAD', first]);
  const intact = await asked();
  assert.deepEqual(intact[1], { commit: first, tree });
  const restore = swapObjectFile(toy.repository, tree, objectFile('tree', ''));
  await assert.rejects(asked(), { code: 'git_failed' });
  rmSync(looseFile(toy.repository, tree));
  await assert.rejects(asked(), { code: 'git_failed' });
  restore();
  assert.deepEqual(await asked(), intact);
});

test('a folder without a repository and a branch without a commit name nothing', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-no-repository-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const toy = toyRepository(t, { 'toy.txt': 'toy\n' });
  assert.deepEqual(await commitsAt({ repository: folder, git: toy.git }, ['HEAD']), [null]);
  toy.run('symbolic-ref', 'HEAD', 'refs/heads/unborn');
  assert.deepEqual(await commitsAt(toy, ['HEAD']), [null]);
});

test('admission names the commits once, lists the tree once and still refuses another state', async (t) => {
  const world = await toyWorld(t);
  const { result, starts } = await countGitStarts(world.toy.git, () =>
    admitPlan(world.admission()),
  );
  assert.equal(result.outcome, 'admitted');
  assert.equal(subcommands(starts).filter((name) => name === 'rev-parse').length, 0);
  assert.equal(starts.filter(({ asked }) => asked.includes('HEAD^{commit}')).length, 1);
  const listings = starts.filter(({ args }) => args[0] === 'ls-tree' && args.includes('-t'));
  assert.equal(listings.length, 1);
  world.toy.write({ 'toy/src/beta.ts': 'export const beta = 8;\n' });
  const dirty = await admitPlan(world.admission());
  assert.deepEqual(dirty, { outcome: 'refused', reason: 'dirty_tree' });
  world.toy.commit({ 'toy/src/beta.ts': 'export const beta = 9;\n' });
  const moved = await admitPlan(world.admission());
  assert.equal(moved.outcome, 'refused');
});
