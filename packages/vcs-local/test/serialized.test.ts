// REQ-GATE-017. The oracle uses the bare repository's refs and commit graph directly.
// Each row changes one fact of the successful publication, including changes after judgement.
import assert from 'node:assert/strict';
import { readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { before, test, type TestContext } from 'node:test';
import type { LockedMerge, MergeRequest } from '@temrax/core/vcs';
import { gitProcess } from '../src/git.ts';
import { openLocalVcs } from '../src/local.ts';
import { fixture } from './fixture.ts';

const main = 'refs/heads/main';
const lock = 'refs/temrax/merge-locks/main';
const pull = 'refs/temrax/pulls/1';

async function requests(t: TestContext) {
  const { git, commit, pair, directory, vcs, tree: empty, replaceFile } = await fixture(t);
  const file = git(['hash-object', '-w', '--stdin'], 'candidate\n').trim();
  const tree = git(['mktree'], `100644 blob ${file}\tchange\n`).trim();
  const head = git(['commit-tree', tree, '-p', pair.base, '-m', 'delivery']).trim();
  const first = { ...pair, head, tree };
  const second = { ...pair, id: 2, tree: empty };
  // The fixture has loose refs only. Observe the actual files after each transaction.
  const tip = (ref: string) => readFileSync(join(directory, ref), 'utf8').trim();
  const change = (...lines: string[]) => git(['update-ref', '--stdin'], lines.join('\n') + '\n');
  function plant({ id, base, head }: MergeRequest) {
    replaceFile(id, { version: 1, id, base, head, state: 'ready' });
  }
  plant(first);
  plant(second);
  const ready = tip(pull);
  const other = tip('refs/temrax/pulls/2');
  function reset() {
    change(
      `update ${main} ${pair.base}`,
      `update ${pull} ${ready}`,
      `update refs/temrax/pulls/2 ${other}`,
    );
  }
  return { git, commit, directory, vcs, first, second, tip, change, ready, reset, plant };
}

let repo: Awaited<ReturnType<typeof requests>>;
before(async (t) => {
  assert.ok('after' in t);
  repo = await requests(t);
  // Replay Git's own answers for immutable objects in this fixture. Every ref read,
  // lock acquisition, conditional publication and release still goes to Git.
  const run = gitProcess.run;
  const cache = new Map<string, Awaited<ReturnType<typeof run>>>();
  t.mock.method(gitProcess, 'run', async (...call: Parameters<typeof run>) => {
    const [, args, input] = call;
    const immutable =
      ['cat-file', 'ls-tree', 'mktree', 'merge-base'].includes(args[0]!) ||
      (args[0] === 'hash-object' && input?.startsWith('{')) ||
      (args[0] === 'rev-parse' && args[1] === '--revs-only');
    if (!immutable) return run(...call);
    const key = JSON.stringify(call);
    const saved = cache.get(key);
    if (saved) return saved;
    const result = await run(...call);
    if (result.code === 0) cache.set(key, result);
    return result;
  });
});

test('only the judged tree can land with unchanged base, head and lock', async () => {
  const { git, vcs, first, second, tip, change, ready, reset } = repo;
  const { base, head, tree } = first;
  const moved = { version: 1, id: 1, base, head: second.head, state: 'ready' };
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(moved)).trim();
  const changedHead = git(['mktree'], `100644 blob ${blob}\tpr.json\n`).trim();
  const replacement = git(['hash-object', '-w', '--stdin'], 'another holder').trim();
  const cases = [
    ['base moved', `update ${main} ${second.head}`, 'stale_base'],
    ['head moved', `update ${pull} ${changedHead}`, 'head_mismatch'],
    ['lock lost', `delete ${lock}`, 'lock_lost'],
    ['lock replaced', `update ${lock} ${replacement}`, 'lock_lost'],
    ['wrong tree', null, 'tree_mismatch'],
  ] as const;
  const tokens = new Set<string>();
  for (const [name, edit, reason] of cases) {
    reset();
    await assert.rejects(
      vcs.withMergeLock(first, 'fast-forward', async ({ publish }) => {
        tokens.add(tip(lock));
        if (edit) change(edit);
        return publish(edit ? first : { ...first, tree: second.tree });
      }),
      { reason },
      name,
    );
    assert.equal(tip(main), name === 'base moved' ? second.head : base, name);
    assert.equal(tip(pull), name === 'head moved' ? changedHead : ready, name);
    const held = git(['for-each-ref', '--format=%(objectname)', lock]).trim();
    assert.equal(held, name === 'lock replaced' ? replacement : '', name);
    if (held) change(`delete ${lock} ${replacement}`);
  }
  assert.equal(tokens.size, cases.length);
  for (const strategy of ['fast-forward', 'merge-commit'] as const) {
    reset();
    const judged = await vcs.withMergeLock(first, strategy, async ({ candidate, publish }) => {
      assert.equal(git(['rev-parse', `${candidate.commit}^{tree}`]).trim(), tree);
      assert.deepEqual(candidate, { ...first, commit: candidate.commit });
      if (strategy === 'fast-forward') assert.equal(candidate.commit, head);
      else
        assert.equal(
          git(['show', '-s', '--format=%P', candidate.commit]).trim(),
          `${base} ${head}`,
        );
      assert.equal((await publish(first)).outcome, 'merged');
      assert.equal(git(['for-each-ref', lock]), '');
      return candidate.commit;
    });
    assert.equal(tip(main), judged);
    assert.equal(JSON.parse(git(['show', `${pull}:pr.json`])).state, 'merged');
  }
});

test('even an old lock excludes another request and only its holder can release it', async () => {
  repo.reset();
  const { directory, git, vcs, first, second, tip, ready } = repo;
  const other = await openLocalVcs(directory);
  const neverJudge = async () => assert.fail('a held lock must prevent judgement');
  let expired!: LockedMerge;
  await vcs.withMergeLock(first, 'fast-forward', async (locked) => {
    expired = locked;
    const token = tip(lock);
    assert.match(git(['cat-file', 'blob', token]), /^pull 1\n/u);
    const past = new Date('2000-01-01T00:00:00Z');
    utimesSync(join(directory, lock), past, past);
    await assert.rejects(other.withMergeLock(second, 'fast-forward', neverJudge), {
      reason: 'lock_held',
    });
    await assert.rejects(other.merge(second), { reason: 'lock_held' });
    assert.equal(tip(lock), token);
  });
  await assert.rejects(expired.publish(first), { reason: 'lock_lost' });
  assert.equal(tip(main), first.base);
  assert.equal(tip(pull), ready);
  assert.equal(git(['for-each-ref', lock]), '');
});

test('an outdated branch never reaches judgement and a failed judgement frees the lock', async () => {
  repo.reset();
  const { git, commit, vcs, first, tip, change } = repo;
  const outdated = { ...first, id: 3, head: commit('unrelated') };
  repo.plant(outdated);
  const neverJudge = async () => assert.fail('an outdated branch must not be judged');
  await assert.rejects(vcs.withMergeLock(outdated, 'merge-commit', neverJudge), {
    reason: 'non_fast_forward',
  });
  change(`update ${main} ${first.head}`);
  await assert.rejects(vcs.withMergeLock(first, 'fast-forward', neverJudge), {
    reason: 'stale_base',
  });
  change(`update ${main} ${first.base}`);
  const failure = new Error('judgement failed');
  await assert.rejects(
    vcs.withMergeLock(first, 'fast-forward', async () => {
      throw failure;
    }),
    failure,
  );
  assert.equal(tip(main), first.base);
  assert.equal(git(['for-each-ref', lock]), '');
});

test('two concurrent requests on one target get one judgement and one publication', async () => {
  const { vcs, first, second, reset, tip, directory } = repo;
  const other = await openLocalVcs(directory);
  for (let round = 0; round < 10; round++) {
    reset();
    const contender = Promise.withResolvers<void>();
    const judged: MergeRequest[] = [];
    const attempt = async (adapter: typeof vcs, request: MergeRequest) => {
      try {
        return await adapter.withMergeLock(request, 'fast-forward', async ({ publish }) => {
          judged.push(request);
          // Hold the winner until the other request has tried to acquire the same lock.
          assert.equal(judged.length, 1);
          await contender.promise;
          return publish(request);
        });
      } finally {
        contender.resolve();
      }
    };
    const outcomes = await Promise.allSettled([attempt(vcs, first), attempt(other, second)]);
    const winner = judged[0]!;
    assert.equal(judged.length, 1);
    for (const [index, outcome] of outcomes.entries()) {
      if (index + 1 === winner.id) {
        assert.equal(outcome.status, 'fulfilled');
        assert.equal(outcome.value.outcome, 'merged');
      } else {
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason.reason, 'lock_held');
      }
    }
    assert.equal(tip(main), winner.head);
  }
});

test('a local queue rules out the alternative path', async () => {
  const { git, first, directory } = repo;
  git(['config', 'temrax.mergeQueue', 'true']);
  try {
    const queued = await openLocalVcs(directory);
    await assert.rejects(
      queued.withMergeLock(first, 'merge-commit', async () => assert.fail('queue bypassed')),
      { reason: 'queue_required' },
    );
    assert.equal(git(['for-each-ref', lock]), '');
  } finally {
    git(['config', '--unset', 'temrax.mergeQueue']);
  }
});
