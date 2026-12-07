import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { LocalOptions } from '../src/local.ts';
import { openLocalVcs } from '../src/local.ts';
import { fixture } from './fixture.ts';

// A ready request with a second commit and a second tree to bind wrongly.
async function readyFixture(t: TestContext, options?: LocalOptions) {
  const setup = await fixture(t, options);
  const blob = setup.git(['hash-object', '-w', '--stdin'], 'other\n').trim();
  const otherTree = setup.git(['mktree'], `100644 blob ${blob}\tfile\n`).trim();
  const other = setup.commit('other', setup.pair.base);
  await setup.vcs.openDraft(setup.pair);
  const ready = await setup.vcs.ready(1);
  const main = () => setup.git(['rev-parse', 'refs/heads/main']).trim();
  return { ...setup, otherTree, other, ready, main };
}

test('each bound field that differs refuses the merge and changes nothing', async (t) => {
  const { vcs, request, ready, other, otherTree, main, pair } = await readyFixture(t);
  const cases = [
    [{ ...request, base: other }, 'base_mismatch'],
    [{ ...request, head: other }, 'head_mismatch'],
    [{ ...request, tree: otherTree }, 'tree_mismatch'],
    [{ ...request, tree: 'a'.repeat(40) }, 'tree_mismatch'],
    [{ ...request, tree: 'main' }, 'invalid_input'],
    [{ ...request, base: request.base.toUpperCase() }, 'invalid_input'],
  ] as const;
  for (const [bound, reason] of cases) {
    await assert.rejects(vcs.merge(bound), { reason }, JSON.stringify(bound));
    assert.deepEqual(await vcs.read(1), ready);
    assert.equal(main(), pair.base);
  }
  // Base first, then head, then tree.
  await assert.rejects(vcs.merge({ ...request, base: other, head: other }), {
    reason: 'base_mismatch',
  });
  await assert.rejects(vcs.merge({ ...request, head: other, tree: otherTree }), {
    reason: 'head_mismatch',
  });
});

test('a request whose stored head moved refuses the reviewed head', async (t) => {
  const { vcs, request, ready, other, main, pair, replaceFile, cli, directory } =
    await readyFixture(t);
  replaceFile(1, { ...ready, head: other });
  await assert.rejects(vcs.merge(request), { reason: 'head_mismatch' });
  const result = cli(directory, '1', request.base, request.head, request.tree);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { reason: 'head_mismatch' });
  assert.equal(main(), pair.base);
  assert.equal((await vcs.read(1)).head, other);
});

test('a repeated merge answers merged only for the same binding', async (t) => {
  const { vcs, request, ready, other, otherTree, main, pair } = await readyFixture(t);
  const merged = { outcome: 'merged', pull: { ...ready, state: 'merged' } };
  assert.deepEqual(await vcs.merge(request), merged);
  assert.equal(main(), pair.head);
  await assert.rejects(vcs.merge({ ...request, head: other }), { reason: 'head_mismatch' });
  await assert.rejects(vcs.merge({ ...request, base: other }), { reason: 'base_mismatch' });
  await assert.rejects(vcs.merge({ ...request, tree: otherTree }), { reason: 'tree_mismatch' });
  assert.deepEqual(await vcs.merge(request), merged);
  assert.equal(main(), pair.head);
});

test('with a queue the merge enqueues and land publishes the bound head', async (t) => {
  const { vcs, request, ready, other, main, pair, cli, directory } = await readyFixture(t, {
    queue: true,
  });
  const queued = { ...ready, state: 'queued' };
  const result = cli(directory, '1', request.base, request.head, request.tree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify({ outcome: 'enqueued', pull: queued }) + '\n');
  assert.equal(main(), pair.base);
  assert.deepEqual(await vcs.read(1), queued);
  assert.deepEqual(await vcs.merge(request), { outcome: 'enqueued', pull: queued });
  await assert.rejects(vcs.merge({ ...request, head: other }), { reason: 'head_mismatch' });
  await assert.rejects(vcs.ready(1), { reason: 'wrong_state' });
  const merged = { outcome: 'merged', pull: { ...ready, state: 'merged' } };
  const reopened = await openLocalVcs(directory);
  assert.deepEqual(await reopened.land(1), merged);
  assert.equal(main(), pair.head);
  await assert.rejects(reopened.land(1), { reason: 'wrong_state' });
  assert.deepEqual(await vcs.merge(request), merged);
});

test('a queued request whose target moved leaves the queue instead of landing', async (t) => {
  const { vcs, request, ready, main, pair, git, commit } = await readyFixture(t, { queue: true });
  await assert.rejects(vcs.land(1), { reason: 'wrong_state' });
  assert.equal((await vcs.merge(request)).outcome, 'enqueued');
  const moved = commit('parallel', pair.base);
  git(['update-ref', 'refs/heads/main', moved]);
  await assert.rejects(vcs.land(1), { reason: 'stale_base' });
  assert.deepEqual(await vcs.read(1), ready);
  assert.equal(main(), moved);
  await assert.rejects(vcs.merge(request), { reason: 'stale_base' });
  assert.deepEqual(await vcs.read(1), ready);
});

test('without a queue the merge publishes at once and the setting is read back', async (t) => {
  const { request, ready, main, pair, directory, git } = await readyFixture(t);
  assert.deepEqual(await (await openLocalVcs(directory)).merge(request), {
    outcome: 'merged',
    pull: { ...ready, state: 'merged' },
  });
  assert.equal(main(), pair.head);
  git(['config', 'temrax.mergeQueue', 'yes']);
  await assert.rejects(openLocalVcs(directory), { reason: 'invalid_repository' });
});
