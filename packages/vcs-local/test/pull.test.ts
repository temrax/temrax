import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal, disabledCi, localCi, type Adapters } from '@temrax/core/vcs';
import { git as runLocalGit } from '../src/git.ts';
import { createLocalVcs, openLocalVcs } from '../src/local.ts';
import { fixture } from './fixture.ts';

test('a draft survives reopening and has a canonical file in its own tree', async (t) => {
  const { directory, vcs, pair, request, git } = await fixture(t);
  assert.equal(git(['rev-parse', '--is-bare-repository']).trim(), 'true');
  const record = await vcs.openDraft(pair);
  assert.deepEqual(record, { version: 1, ...pair, state: 'draft' });
  assert.equal(git(['show', 'refs/temrax/pulls/1:pr.json']), JSON.stringify(record) + '\n');
  assert.deepEqual(await (await openLocalVcs(directory)).read(1), record);
  await assert.rejects(vcs.openDraft(pair), { reason: 'duplicate_id' });
  await assert.rejects(vcs.merge(request), { reason: 'wrong_state' });
  await assert.rejects(createLocalVcs(directory), { reason: 'invalid_repository' });
});

test('the merge command advances main and records the merged request once', async (t) => {
  const { directory, vcs, pair, request, git, cli, commit } = await fixture(t);
  await vcs.openDraft(pair);
  const ready = await vcs.ready(1);
  assert.deepEqual(await vcs.ready(1), ready);
  const merged = { ...ready, state: 'merged' };
  const result = cli(directory, '1', request.base, request.head, request.tree);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify({ outcome: 'merged', pull: merged }) + '\n');
  assert.equal(result.stderr, '');
  assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), pair.head);
  assert.deepEqual(await vcs.read(1), merged);
  const later = commit('later', pair.head);
  git(['update-ref', 'refs/heads/main', later]);
  assert.deepEqual(await vcs.merge(request), { outcome: 'merged', pull: merged });
  assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), later);
  await assert.rejects(vcs.ready(1), { reason: 'wrong_state' });
});

test('a changed base refuses the command and preserves both refs', async (t) => {
  const { directory, vcs, pair, request, git, cli, commit } = await fixture(t);
  await vcs.openDraft(pair);
  const ready = await vcs.ready(1);
  const other = commit('parallel', pair.base);
  git(['update-ref', 'refs/heads/main', other]);
  const result = cli(directory, '1', request.base, request.head, request.tree);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { reason: 'stale_base' });
  assert.deepEqual(await vcs.read(1), ready);
  assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), other);
});

test('missing requests and unknown stored states have distinct typed refusals', async (t) => {
  const { directory, vcs, pair, request, replaceFile, cli, git } = await fixture(t);
  await assert.rejects(
    vcs.read(1),
    (error) => error instanceof AdapterRefusal && error.reason === 'missing_pr',
  );
  const record = await vcs.openDraft(pair);
  replaceFile(1, { ...record, state: 'other' });
  const result = cli(directory, '1', request.base, request.head, request.tree);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr), { reason: 'unknown_state' });
  assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), pair.base);
  for (const malformed of [
    { ...record, id: 2 },
    { ...record, version: 2 },
    { ...record, extra: true },
  ]) {
    replaceFile(1, malformed);
    await assert.rejects(vcs.ready(1), { reason: 'invalid_record' });
  }
});

test('invalid inputs and divergent candidates cannot advance main', async (t) => {
  const { directory, root, vcs, pair, tree, commit, cli, git } = await fixture(t);
  for (const input of ['01', '+1', '1e3', '9007199254740992']) {
    const result = cli(directory, input, pair.base, pair.head, tree);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stderr), { reason: 'invalid_input' });
  }
  assert.deepEqual(JSON.parse(cli(root, '1', pair.base, pair.head, tree).stderr), {
    reason: 'invalid_repository',
  });
  await assert.rejects(openLocalVcs(directory + '-absent'), { reason: 'invalid_repository' });
  await assert.rejects(vcs.openDraft({ ...pair, head: 'main' }), { reason: 'invalid_input' });
  await assert.rejects(vcs.openDraft({ ...pair, head: '1'.repeat(40) }), {
    reason: 'invalid_input',
  });
  const unrelated = commit('unrelated');
  await vcs.openDraft({ ...pair, head: unrelated });
  await vcs.ready(1);
  await assert.rejects(vcs.merge({ ...pair, head: unrelated, tree }), {
    reason: 'non_fast_forward',
  });
  assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), pair.base);
});

test('VCS and CI can be selected independently for a commit', async (t) => {
  const a = await fixture(t);
  const b = await fixture(t);
  const ci = localCi(async (head) => (head === a.pair.head ? 'passed' : 'pending'));
  const first: Adapters = { vcs: a.vcs, ci };
  const disabled: Adapters = { ...first, ci: disabledCi };
  const second: Adapters = { ...first, vcs: b.vcs };
  await disabled.vcs.openDraft(a.pair);
  assert.equal((await first.vcs.read(1)).state, 'draft');
  assert.equal(await disabled.ci.status(a.pair.head), 'disabled');
  assert.equal(await second.ci.status(a.pair.head), 'passed');
  assert.equal(await first.ci.status(a.pair.base), 'pending');
  await assert.rejects(second.vcs.read(1), { reason: 'missing_pr' });
});

test('two ready requests on the same base publish only the winner', async (t) => {
  const { vcs, pair, tree, commit, git } = await fixture(t);
  const rival = { ...pair, id: 2, head: commit('rival', pair.base) };
  for (const request of [pair, rival]) {
    await vcs.openDraft(request);
    await vcs.ready(request.id);
  }
  const outcomes = await Promise.allSettled([
    vcs.merge({ ...pair, tree }),
    vcs.merge({ ...rival, tree }),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const tip = git(['rev-parse', 'refs/heads/main']).trim();
  for (const request of [pair, rival]) {
    assert.equal((await vcs.read(request.id)).state, request.head === tip ? 'merged' : 'ready');
  }
});

test('local Git helper handles command outputs larger than Node default 1 MiB maxBuffer', async (t) => {
  const { directory } = await fixture(t);
  const payload = 'x'.repeat(1_600_000);
  const written = await runLocalGit(directory, ['hash-object', '-w', '--stdin'], payload);
  assert.equal(written.code, 0, written.diagnostic);
  const read = await runLocalGit(directory, ['cat-file', '-p', written.output.trim()]);
  assert.equal(read.code, 0, read.diagnostic);
  assert.equal(read.output.length, payload.length);
});
