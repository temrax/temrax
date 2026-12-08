// `merge` against recorded GitHub answers and a real records repository: the contract's order
// (binding, state, target), the enqueue bound to the expected head, and no direct merge. Every
// refusal is checked to send no enqueue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ENQUEUE_MUTATION } from '../src/answers.ts';
import { mergeTree } from '../src/git.ts';
import { PlatformUnavailable } from '../src/github.ts';
import {
  adapter,
  enqueueAnswer,
  NODE,
  ok,
  platform,
  pullAnswer,
  records,
} from './support/world.ts';

function setup(
  t: Parameters<typeof records>[0],
  pull: Record<string, unknown> = {},
  repository = {},
) {
  const world = records(t);
  const answer = pullAnswer(
    { headRefOid: world.head, baseRef: { target: { oid: world.base } }, ...pull },
    repository,
  );
  const github = platform({ read: () => ok(answer), enqueue: (head) => ok(enqueueAnswer(head)) });
  const vcs = adapter(github.runner, world.local);
  const request = { id: 7, base: world.base, head: world.head, tree: world.merged };
  return { world, github, vcs, request };
}

test('a ready pull request is enqueued with the expected head, never merged directly', async (t) => {
  const { world, github, vcs, request } = setup(t);
  assert.deepEqual(await vcs.merge(request), {
    outcome: 'enqueued',
    pull: { version: 1, id: 7, base: world.base, head: world.head, state: 'queued' },
  });
  const [enqueue] = github.enqueues();
  assert.ok(enqueue);
  assert.equal(enqueue.query, ENQUEUE_MUTATION);
  assert.deepEqual(enqueue.variables, { query: ENQUEUE_MUTATION, id: NODE, head: world.head });
  assert.deepEqual(enqueue.args.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
});

test('the merge tree is the local merge of base and head, which differs from the head tree', async (t) => {
  const world = records(t);
  assert.deepEqual(await mergeTree(world.local, world.base, world.head), { tree: world.merged });
  assert.notEqual(world.merged, world.git(['rev-parse', `${world.head}^{tree}`]));
  assert.deepEqual(await mergeTree(world.local, world.base, world.clash), { conflict: true });
});

test('a moved head, a wrong tree and a conflict refuse the binding before any enqueue', async (t) => {
  const { world, github, vcs, request } = setup(t);
  await assert.rejects(vcs.merge({ ...request, head: world.fork }), { reason: 'head_mismatch' });
  await assert.rejects(vcs.merge({ ...request, tree: world.tree({ 'a.txt': 'x\n' }) }), {
    reason: 'tree_mismatch',
  });
  // The head tree is not the merge tree once main moved.
  await assert.rejects(
    vcs.merge({ ...request, tree: world.git(['rev-parse', `${world.head}^{tree}`]) }),
    { reason: 'tree_mismatch' },
  );
  const clash = setup(t, {}, {});
  const answer = pullAnswer({
    headRefOid: clash.world.clash,
    baseRef: { target: { oid: clash.world.base } },
  });
  const clashing = platform({ read: () => ok(answer), enqueue: (head) => ok(enqueueAnswer(head)) });
  await assert.rejects(
    adapter(clashing.runner, clash.world.local).merge({
      id: 7,
      base: clash.world.base,
      head: clash.world.clash,
      tree: clash.world.merged,
    }),
    { reason: 'tree_mismatch' },
  );
  assert.equal(github.enqueues().length + clashing.enqueues().length, 0);
});

test('a target without a merge queue is refused: no direct merge exists', async (t) => {
  const { github, vcs, request } = setup(t, {}, { mergeQueue: null });
  await assert.rejects(vcs.merge(request), { reason: 'queue_required' });
  assert.equal(github.enqueues().length, 0);
});

test('the target: another base branch, and a tip that moved since the decision', async (t) => {
  const other = setup(t, { baseRefName: 'release' });
  await assert.rejects(other.vcs.merge(other.request), { reason: 'wrong_target' });
  const moved = setup(t);
  // The decision was taken on the fork point; main is at the base now.
  const tree = await mergeTree(moved.world.local, moved.world.fork, moved.world.head);
  assert.ok('tree' in tree);
  await assert.rejects(
    moved.vcs.merge({ ...moved.request, base: moved.world.fork, tree: tree.tree }),
    { reason: 'stale_base' },
  );
  assert.equal(other.github.enqueues().length + moved.github.enqueues().length, 0);
});

test('the state: draft refused; queued at the head and merged answer again only on their binding', async (t) => {
  const draft = setup(t, { isDraft: true });
  await assert.rejects(draft.vcs.merge(draft.request), { reason: 'wrong_state' });
  // A queued request at the request's head answers `enqueued` again, even when main moved since.
  const atHead = setup(t);
  const queuedAnswer = pullAnswer({
    headRefOid: atHead.world.head,
    baseRef: { target: { oid: atHead.world.base } },
    mergeQueueEntry: { headCommit: { oid: atHead.world.head } },
  });
  const again = platform({ read: () => ok(queuedAnswer) });
  assert.equal(
    (await adapter(again.runner, atHead.world.local).merge(atHead.request)).outcome,
    'enqueued',
  );
  // A queue entry at another head is no repeat of this request.
  const otherEntry = pullAnswer({
    headRefOid: atHead.world.head,
    baseRef: { target: { oid: atHead.world.base } },
    mergeQueueEntry: { headCommit: { oid: atHead.world.fork } },
  });
  await assert.rejects(
    adapter(platform({ read: () => ok(otherEntry) }).runner, atHead.world.local).merge(
      atHead.request,
    ),
    { reason: 'wrong_state' },
  );
  // A merged request answers `merged` for the commit it landed on, and refuses another base.
  const landed = setup(t);
  const mergedAnswer = pullAnswer({
    state: 'MERGED',
    headRefOid: landed.world.head,
    baseRef: { target: { oid: 'c'.repeat(40) } },
    mergeCommit: { parents: { nodes: [{ oid: landed.world.base }] } },
  });
  const merged = platform({ read: () => ok(mergedAnswer) });
  const vcs = adapter(merged.runner, landed.world.local);
  assert.equal((await vcs.merge(landed.request)).outcome, 'merged');
  const tree = await mergeTree(landed.world.local, landed.world.fork, landed.world.head);
  assert.ok('tree' in tree);
  await assert.rejects(vcs.merge({ ...landed.request, base: landed.world.fork, tree: tree.tree }), {
    reason: 'base_mismatch',
  });
  // A merged request with another head is a head mismatch, not `merged`.
  await assert.rejects(vcs.merge({ ...landed.request, head: landed.world.fork }), {
    reason: 'head_mismatch',
  });
  assert.equal(
    draft.github.enqueues().length + again.enqueues().length + merged.enqueues().length,
    0,
  );
});

test('an enqueue answer that names no entry at the head is read again', async (t) => {
  const world = records(t);
  const open = pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: world.base } } });
  const request = { id: 7, base: world.base, head: world.head, tree: world.merged };
  const refused = (after: string) =>
    platform({
      read: (count) => ok(count === 1 ? open : after),
      enqueue: () => ({ exit: 1, stdout: JSON.stringify({ errors: [{ message: 'refused' }] }) }),
    });
  // Queued at the head after all: `enqueued`.
  const queued = refused(
    pullAnswer({
      headRefOid: world.head,
      baseRef: { target: { oid: world.base } },
      mergeQueueEntry: { headCommit: { oid: world.head } },
    }),
  );
  assert.equal((await adapter(queued.runner, world.local).merge(request)).outcome, 'enqueued');
  const cases: [string, string][] = [
    [
      pullAnswer({ headRefOid: world.fork, baseRef: { target: { oid: world.base } } }),
      'head_mismatch',
    ],
    [
      pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: world.fork } } }),
      'stale_base',
    ],
    [open, 'wrong_state'],
  ];
  for (const [after, reason] of cases)
    await assert.rejects(adapter(refused(after).runner, world.local).merge(request), { reason });
  // An enqueue that names another head is no enqueue of this one.
  const other = platform({
    read: (count) => ok(count === 1 ? open : open),
    enqueue: () => ok(enqueueAnswer(world.fork)),
  });
  await assert.rejects(adapter(other.runner, world.local).merge(request), {
    reason: 'wrong_state',
  });
  // An enqueue answer at the head with a field nobody asked for is no exact answer: read again.
  const foreign = platform({
    read: () => ok(open),
    enqueue: (head) =>
      ok(
        JSON.stringify({
          data: {
            enqueuePullRequest: { mergeQueueEntry: { headCommit: { oid: head } }, extra: 1 },
          },
        }),
      ),
  });
  await assert.rejects(adapter(foreign.runner, world.local).merge(request), {
    reason: 'wrong_state',
  });
});

test('malformed requests refuse before any call; a platform that cannot answer throws', async (t) => {
  const { world, github, vcs, request } = setup(t);
  for (const changed of [
    { id: 0 },
    { base: 'x' },
    { head: world.head.toUpperCase() },
    { tree: world.merged.slice(1) },
  ])
    await assert.rejects(vcs.merge({ ...request, ...changed }), { reason: 'invalid_input' });
  assert.equal(github.calls.length, 0);
  const silent = platform({ read: () => ({ exit: null, stdout: '' }) });
  await assert.rejects(adapter(silent.runner, world.local).merge(request), PlatformUnavailable);
});
