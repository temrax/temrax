import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inCommand } from '@temrax/core';
import { endsLiveAnswers } from '../../core/test/support/live-answers.ts';
import { countGitStarts } from '../../verify/test/support/git-starts.ts';
import { addCheckout, LocalGitFailure, mergeTree, removeCheckout } from '../src/git.ts';
import { records } from './support/world.ts';

test('adding and removing a checkout each end the live answers', async (t) => {
  const { local, head, root } = records(t);
  const folder = join(root, 'checkout');
  assert.equal(await endsLiveAnswers(() => addCheckout(local, head, folder)), true);
  assert.equal(await endsLiveAnswers(() => removeCheckout(local, folder)), true);
  // A commit that is not there is refused before anything changes.
  const none = '1'.repeat(40);
  assert.equal(await endsLiveAnswers(() => addCheckout(local, none, folder)), false);
});

test('a second merge asks only for the merge, until a worktree changes', async (t) => {
  const { local, base, head, merged, root } = records(t);
  const merge = async () => assert.deepEqual(await mergeTree(local, base, head), { tree: merged });
  const { starts } = await countGitStarts(local.git, () =>
    inCommand(async () => {
      await merge();
      await merge();
      await removeCheckout(local, join(root, 'none'));
      await merge();
    }),
  );
  const once = ['cat-file', 'config', 'rev-parse', 'merge-tree'];
  assert.deepEqual(
    starts.map(({ args }) => args[2]).filter((name) => name !== 'worktree'),
    [...once, 'merge-tree', ...once.slice(1)],
  );
});

test('attributes that came in, and settings after a worktree changed, still stop the merge', async (t) => {
  const { local, base, head, git, root } = records(t);
  const refused = (work: Promise<unknown>) => assert.rejects(work, LocalGitFailure);
  await inCommand(async () => {
    await mergeTree(local, base, head);
    git(['config', 'merge.toy.driver', 'true']);
    await removeCheckout(local, join(root, 'none'));
    await refused(mergeTree(local, base, head));
    git(['config', '--unset', 'merge.toy.driver']);
    await removeCheckout(local, join(root, 'none'));
    await mergeTree(local, base, head);
    // The file itself is read every time.
    writeFileSync(join(local.repository, 'info', 'attributes'), '* merge=toy\n');
    await refused(mergeTree(local, base, head));
  });
});
