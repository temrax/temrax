// The merge commit the gate judges a platform pull request at: computed locally, never pushed, the
// same for the same base and head.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalGitFailure, mergeCommit } from '../src/git.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import { environment, records } from './support/world.ts';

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

test('the settings of an ordinary project neither sign the merge commit nor resolve a conflict', async (t) => {
  const world = records(t);
  const plain = await mergeCommit(world.local, world.base, world.head);
  for (const [key, value] of HARMLESS) world.git(['config', key, value]);
  // The user has resolved this conflict once, and Git has recorded how.
  const work = join(world.root, 'work');
  world.git(['worktree', 'add', '--quiet', '--detach', work, world.base]);
  const own = (...args: readonly string[]) =>
    execFileSync(world.local.git, ['-c', 'commit.gpgSign=false', ...args], {
      ...{ cwd: work, env: environment, stdio: 'ignore' },
    });
  assert.throws(() => own('merge', '--quiet', world.clash));
  writeFileSync(join(work, 'b.txt'), 'both\n');
  own('commit', '--quiet', '-am', 'Resolved');
  const recorded = readdirSync(join(world.local.repository, 'rr-cache'), { recursive: true });
  assert.ok(
    recorded.some((name) => String(name).endsWith('postimage')),
    recorded.join(),
  );
  assert.deepEqual(await mergeCommit(world.local, world.base, world.clash), { conflict: true });
  // The same commit as without them, so neither its tree nor a signature differs.
  assert.deepEqual(await mergeCommit(world.local, world.base, world.head), plain);
  assert.ok('commit' in plain);
  assert.doesNotMatch(world.git(['cat-file', 'commit', plain.commit]), /^gpgsig/mu);
});

test('local attributes or an own merge driver of the records repository are refused, not merged with', async (t) => {
  // A union rule would turn the conflict of base and clash into a clean merge.
  const attributes = records(t);
  mkdirSync(join(attributes.local.repository, 'info'), { recursive: true });
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), 'b.txt merge=union\n');
  await assert.rejects(
    mergeCommit(attributes.local, attributes.base, attributes.clash),
    LocalGitFailure,
  );
  // Any content counts, a line that only looks like a comment included; an empty file is none.
  const lookAlike = String.fromCharCode(0xa0) + '#b.txt merge=union\n';
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), lookAlike);
  await assert.rejects(
    mergeCommit(attributes.local, attributes.base, attributes.clash),
    LocalGitFailure,
  );
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), '');
  assert.deepEqual(await mergeCommit(attributes.local, attributes.base, attributes.clash), {
    conflict: true,
  });
  // A merge setting of the repository's own, a driver or the default driver, is refused.
  for (const [key, value] of [
    ['merge.ours.driver', 'true'],
    ['merge.default', 'union'],
  ] as const) {
    const driver = records(t);
    driver.git(['config', key, value]);
    await assert.rejects(
      mergeCommit(driver.local, driver.base, driver.clash),
      LocalGitFailure,
      key,
    );
  }
  // A global attributes file the repository names cannot change the merge: the fixed one wins.
  const settings = records(t);
  settings.git(['config', 'core.attributesFile', join(settings.root, 'attributes')]);
  writeFileSync(join(settings.root, 'attributes'), 'b.txt merge=union\n');
  assert.deepEqual(await mergeCommit(settings.local, settings.base, settings.clash), {
    conflict: true,
  });
});
