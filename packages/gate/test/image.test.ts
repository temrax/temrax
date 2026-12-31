// The image of a surface (REQ-PROD-016): every entry of a commit's tree that is not a folder and
// that a baseline prefix covers, as `[path, mode, object]`, sorted by path, hashed as canonical JSON.
// The expected images are built here from Git's own answers, independent of the gate's listing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { surfaceImages } from '../src/index.ts';
import { countGitStarts } from '../../verify/test/support/git-starts.ts';
import { gateRepository } from './support/repository.ts';
import type { GateRepository } from './support/repository.ts';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The expected image from Git's answer for each named path. */
function expected(repository: GateRepository, commit: string, paths: readonly string[]): string {
  const entries = [...paths].sort().map((path) => {
    const [mode, , object] = repository
      .run('ls-tree', '--full-tree', commit, '--', path)
      .split('\t')[0]!
      .split(' ');
    return [path, mode, object];
  });
  return sha(JSON.stringify(entries));
}

const image = async (repository: GateRepository, commit: string, baseline: string[]) =>
  (await surfaceImages(repository.git, commit, [{ id: 'surface', baseline }]))[0]!.image;

test('a folder prefix covers every file below it, an exact prefix only that file', async (t) => {
  const repository = gateRepository(t);
  const { base } = repository;
  assert.equal(
    await image(repository, base, ['baselines/']),
    expected(repository, base, ['baselines/charts/line.png', 'baselines/ui/home.png']),
  );
  assert.equal(
    await image(repository, base, ['baselines/ui/home.png']),
    expected(repository, base, ['baselines/ui/home.png']),
  );
  // An exact prefix covers no longer name and no folder.
  const longer = repository.commitOn(base, { 'baselines/ui/home.png.bak': 'old\n' });
  assert.equal(
    await image(repository, longer, ['baselines/ui/home.png']),
    expected(repository, longer, ['baselines/ui/home.png']),
  );
  assert.equal(await image(repository, base, ['baselines/ui']), sha('[]'));
  // Nothing covered is the image of the empty list.
  assert.equal(await image(repository, base, ['missing/']), sha('[]'));
});

test('a project without surfaces has no image and needs no listing', async (t) => {
  const repository = gateRepository(t);
  const { result, starts } = await countGitStarts(repository.git.git, () =>
    surfaceImages(repository.git, repository.base, []),
  );
  assert.deepEqual(result, []);
  assert.equal(starts.length, 0);
});

test('several surfaces from one listing, sorted by ID', async (t) => {
  const repository = gateRepository(t);
  const images = await surfaceImages(repository.git, repository.base, [
    { id: 'ui', baseline: ['baselines/ui/'] },
    { id: 'charts', baseline: ['baselines/charts/'] },
  ]);
  assert.deepEqual(images, [
    {
      id: 'charts',
      image: expected(repository, repository.base, ['baselines/charts/line.png']),
    },
    { id: 'ui', image: expected(repository, repository.base, ['baselines/ui/home.png']) },
  ]);
});

test('a change inside the baseline changes the image; one outside does not', async (t) => {
  const repository = gateRepository(t);
  const { base } = repository;
  const before = await image(repository, base, ['baselines/ui/']);
  const outside = repository.commitOn(base, { 'src/a.ts': 'changed\n', 'ui/screen.ts': 'x\n' });
  assert.equal(await image(repository, outside, ['baselines/ui/']), before);
  const inside = repository.commitOn(base, { 'baselines/ui/home.png': 'home image 2\n' });
  assert.notEqual(await image(repository, inside, ['baselines/ui/']), before);
  const added = repository.commitOn(base, { 'baselines/ui/new.png': 'new\n' });
  assert.notEqual(await image(repository, added, ['baselines/ui/']), before);
  const removed = repository.commitOn(base, { 'baselines/ui/home.png': null });
  assert.equal(await image(repository, removed, ['baselines/ui/']), sha('[]'));
});

test('links and gitlinks count with their mode; a mode change changes the image', async (t) => {
  const repository = gateRepository(t);
  const { base, run } = repository;
  run('checkout', '--quiet', '--detach', base);
  const blob = run('rev-parse', `${base}:baselines/ui/home.png`);
  run('update-index', '--add', '--cacheinfo', `120000,${blob},baselines/ui/link`);
  run('update-index', '--add', '--cacheinfo', `160000,${base},baselines/ui/module`);
  run('update-index', '--chmod=+x', 'baselines/ui/home.png');
  run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Link, module, mode');
  const commit = run('rev-parse', 'HEAD');
  const paths = ['baselines/ui/home.png', 'baselines/ui/link', 'baselines/ui/module'];
  const listed = await image(repository, commit, ['baselines/ui/']);
  assert.equal(listed, expected(repository, commit, paths));
  assert.match(run('ls-tree', commit, 'baselines/ui/module'), /^160000 commit /u);
  assert.match(run('ls-tree', commit, 'baselines/ui/link'), /^120000 blob /u);
  assert.match(run('ls-tree', commit, 'baselines/ui/home.png'), /^100755 blob /u);
  // Without the link and the module, only the mode differs from the base: still another image.
  assert.notEqual(listed, await image(repository, base, ['baselines/ui/']));
});
