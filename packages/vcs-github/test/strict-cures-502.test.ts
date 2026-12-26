// Strict-reading regression tests for #502 Findings 1 and 2:
// - Finding 1: merged/queued pull requests targeting another branch refuse wrong_target on first
//   read and on re-read after a refused enqueue, while matching target succeeds and draft on
//   another branch stays wrong_state.
// - Finding 2: GitHubQueueReader binds the first observed default branch and refuses wrong_target
//   if a subsequent read reports a different default branch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { githubQueue } from '../src/index.ts';
import { mergeScenarios } from './support/merge-oracle.ts';
import { B, ENTRY_ID, entry, H, Q, queueAnswer } from './support/queue-world.ts';
import { adapter, ENTRY, ok, platform, pullAnswer, records } from './support/world.ts';

const NAME = 'example-org/example-repo';

test('Finding 1: retargeted merged or queued pull request refuses wrong_target before success', async (t) => {
  const world = records(t);
  const tree = world.git(['merge-tree', '--write-tree', world.base, world.head]);
  const request = { id: 7, base: world.base, head: world.head, tree };

  const makePull = (overrides: Record<string, unknown>) =>
    ok(
      pullAnswer(
        {
          state: 'OPEN',
          isDraft: false,
          headRefOid: world.head,
          baseRefName: 'release',
          baseRef: { target: { oid: world.base } },
          mergeCommit: null,
          mergeQueueEntry: null,
          ...overrides,
        },
        { defaultBranchRef: { name: 'develop' } },
      ),
    );

  // 1. Step 3: MERGED on another branch ('release' vs bound 'develop') -> wrong_target (not merged)
  const mergedOther = adapter(
    platform({
      read: () =>
        makePull({
          state: 'MERGED',
          baseRef: null,
          mergeCommit: { oid: 'a'.repeat(40), parents: { nodes: [{ oid: world.base }] } },
        }),
    }).runner,
    world.local,
  );
  await assert.rejects(mergedOther.merge(request), (err: unknown) => {
    assert.ok(err instanceof AdapterRefusal);
    assert.equal(err.reason, 'wrong_target');
    return true;
  });

  // 2. Step 3: QUEUED on another branch ('release' vs bound 'develop') -> wrong_target (not enqueued)
  const queuedOther = adapter(
    platform({ read: () => makePull({ mergeQueueEntry: ENTRY }) }).runner,
    world.local,
  );
  await assert.rejects(queuedOther.merge(request), (err: unknown) => {
    assert.ok(err instanceof AdapterRefusal);
    assert.equal(err.reason, 'wrong_target');
    return true;
  });

  // 3. Step 5: refused enqueue re-read sees QUEUED on another branch -> wrong_target (not enqueued)
  const rereadQueuedOther = adapter(
    platform({
      read: (count) =>
        count === 1
          ? makePull({ baseRefName: 'develop' })
          : makePull({ baseRefName: 'release', mergeQueueEntry: ENTRY }),
      enqueue: () =>
        ok(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: null } } })),
    }).runner,
    world.local,
  );
  await assert.rejects(rereadQueuedOther.merge(request), (err: unknown) => {
    assert.ok(err instanceof AdapterRefusal);
    assert.equal(err.reason, 'wrong_target');
    return true;
  });

  // Controls: matching target succeeds; draft on another branch stays wrong_state.
  const mergedTarget = adapter(
    platform({
      read: () =>
        makePull({
          state: 'MERGED',
          baseRefName: 'develop',
          baseRef: null,
          mergeCommit: { oid: 'a'.repeat(40), parents: { nodes: [{ oid: world.base }] } },
        }),
    }).runner,
    world.local,
  );
  assert.equal((await mergedTarget.merge(request)).outcome, 'merged');

  const queuedTarget = adapter(
    platform({ read: () => makePull({ baseRefName: 'develop', mergeQueueEntry: ENTRY }) }).runner,
    world.local,
  );
  assert.equal((await queuedTarget.merge(request)).outcome, 'enqueued');

  const rereadQueuedTarget = adapter(
    platform({
      read: (count) =>
        count === 1
          ? makePull({ baseRefName: 'develop' })
          : makePull({ baseRefName: 'develop', mergeQueueEntry: ENTRY }),
      enqueue: () =>
        ok(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: null } } })),
    }).runner,
    world.local,
  );
  assert.equal((await rereadQueuedTarget.merge(request)).outcome, 'enqueued');

  const draftOther = adapter(
    platform({ read: () => makePull({ isDraft: true }) }).runner,
    world.local,
  );
  await assert.rejects(draftOther.merge(request), (err: unknown) => {
    assert.ok(err instanceof AdapterRefusal);
    assert.equal(err.reason, 'wrong_state');
    return true;
  });

  // QA plan row A4: pin exact independent merge-oracle scenario population at 476.
  assert.equal(mergeScenarios().length, 476);
});

test('Finding 2: GitHubQueueReader binds first observed default branch and refuses wrong_target on switch', async () => {
  const makeQueueDoc = (branch: string) => queueAnswer([entry()], B, false, branch);

  let calls = 0;
  const runner = {
    run: async () => {
      calls += 1;
      return { exit: 0, stdout: Buffer.from(makeQueueDoc(calls === 1 ? 'develop' : 'release')) };
    },
  };
  const queue = githubQueue({ repository: NAME, runner });
  const first = await queue.groupEntry({ group: Q, base: B });
  assert.equal(first.outcome, 'current');
  await assert.rejects(
    queue.groupEntry({ group: Q, base: B, expected: { entry: ENTRY_ID, head: H } }),
    (err: unknown) => {
      assert.ok(err instanceof AdapterRefusal);
      assert.equal(err.reason, 'wrong_target');
      return true;
    },
  );
  assert.equal(calls, 2);

  // Matching control: unchanged branch passes both reads.
  const stableQueue = githubQueue({
    repository: NAME,
    runner: { run: async () => ({ exit: 0, stdout: Buffer.from(makeQueueDoc('develop')) }) },
  });
  assert.equal((await stableQueue.groupEntry({ group: Q, base: B })).outcome, 'current');
  assert.equal(
    (await stableQueue.groupEntry({ group: Q, base: B, expected: { entry: ENTRY_ID, head: H } }))
      .outcome,
    'current',
  );
});
