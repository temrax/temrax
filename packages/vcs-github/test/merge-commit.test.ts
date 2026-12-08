// The merge commit the gate judges a platform pull request at: computed locally, never pushed, the
// same for the same base and head.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalGitFailure, mergeCommit } from '../src/git.ts';
import { records } from './support/world.ts';

test('the merge commit has base and head as parents and the merge tree, and is the same each time', async (t) => {
  const world = records(t);
  const first = await mergeCommit(world.local, world.base, world.head);
  assert.ok('commit' in first);
  assert.equal(first.tree, world.merged);
  assert.equal(world.git(['rev-parse', `${first.commit}^{tree}`]), world.merged);
  assert.equal(
    world.git(['rev-list', '--parents', '-n', '1', first.commit]),
    `${first.commit} ${world.base} ${world.head}`,
  );
  // A fixed, invented identity and date.
  const header = world.git(['cat-file', 'commit', first.commit]);
  assert.match(header, /^author Temrax gate <gate@temrax\.invalid> 946684800 \+0000$/mu);
  assert.match(header, /^committer Temrax gate <gate@temrax\.invalid> 946684800 \+0000$/mu);
  assert.deepEqual(await mergeCommit(world.local, world.base, world.head), first);
  // No ref names it.
  assert.equal(world.git(['for-each-ref', '--points-at', first.commit]), '');
});

test('a conflict writes no commit; bad inputs and a missing commit fail', async (t) => {
  const world = records(t);
  assert.deepEqual(await mergeCommit(world.local, world.base, world.clash), { conflict: true });
  await assert.rejects(mergeCommit(world.local, 'x', world.head), LocalGitFailure);
  await assert.rejects(mergeCommit(world.local, world.base, '0'.repeat(40)), LocalGitFailure);
  await assert.rejects(
    mergeCommit({ repository: world.local.repository, git: 'git' }, world.base, world.head),
    LocalGitFailure,
  );
});
