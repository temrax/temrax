// Exact step input scopes and the ref tips the gate compares before and after it writes a decision.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prefixCovers, refTips, scopeCovers } from '../src/index.ts';
import { toyRepository } from './support/world.ts';

test('a folder prefix covers what is below it, any other prefix exactly its path', () => {
  assert.equal(prefixCovers('src/', 'src/a.ts'), true);
  assert.equal(prefixCovers('src/', 'src/deep/a.ts'), true);
  assert.equal(prefixCovers('src/', 'src'), false);
  assert.equal(prefixCovers('src/', 'SRC/a.ts'), false);
  assert.equal(prefixCovers('src/', 'src./a.ts'), false);
  assert.equal(prefixCovers('src/a.ts', 'src/A.ts'), false);
  assert.equal(prefixCovers('src/', 'srcx/a.ts'), false);
  assert.equal(prefixCovers('src/a.ts', 'src/a.ts'), true);
  assert.equal(prefixCovers('src/a.ts', 'src/a.tsx'), false);
  assert.equal(prefixCovers('src', 'src/a.ts'), false);
  assert.equal(scopeCovers('repository', 'any/path'), true);
  assert.equal(scopeCovers(['docs/', 'README.md'], 'README.md'), true);
  assert.equal(scopeCovers(['docs/', 'README.md'], 'src/a.ts'), false);
  assert.equal(scopeCovers([], 'src/a.ts'), false);
});

test('ref tips change exactly when a named ref is created, moved or removed', async (t) => {
  const toy = toyRepository(t);
  const git = { repository: toy.repository, git: toy.git };
  const refs = ['refs/temrax/verdicts', 'refs/temrax/results'];
  const first = toy.run('rev-parse', 'HEAD');
  assert.deepEqual(await refTips(git, refs), []);
  toy.run('update-ref', 'refs/temrax/verdicts', first);
  const created = await refTips(git, refs);
  assert.deepEqual(created, [`refs/temrax/verdicts\0${first}\0`]);
  // A ref below a named one is not a named ref.
  toy.run('update-ref', 'refs/temrax/verdicts-old', first);
  assert.deepEqual(await refTips(git, refs), created);
  const second = toy.commit({ 'notes.md': 'moved\n' });
  toy.run('update-ref', 'refs/temrax/results', second);
  assert.deepEqual(await refTips(git, refs), [
    `refs/temrax/verdicts\0${first}\0`,
    `refs/temrax/results\0${second}\0`,
  ]);
  toy.run('update-ref', '-d', 'refs/temrax/verdicts');
  assert.deepEqual(await refTips(git, refs), [`refs/temrax/results\0${second}\0`]);
  // A symbolic ref whose target is missing is not listed by Git, yet it is a change.
  toy.run('symbolic-ref', 'refs/temrax/verdicts', 'refs/temrax/nowhere');
  assert.deepEqual(await refTips(git, refs), [
    'refs/temrax/verdicts\0\0refs/temrax/nowhere',
    `refs/temrax/results\0${second}\0`,
  ]);
  // A symbolic ref to an existing ref names its target.
  toy.run('symbolic-ref', 'refs/temrax/verdicts', 'refs/temrax/results');
  assert.deepEqual(await refTips(git, refs), [
    `refs/temrax/verdicts\0${second}\0refs/temrax/results`,
    `refs/temrax/results\0${second}\0`,
  ]);
});
