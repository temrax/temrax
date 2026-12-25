import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Worktree and project limits', { concurrency: 2 }, () => {
  test('a second job cannot enter the same worktree while the first is live', async () => {
    const f = workFixture();
    const entered = Promise.withResolvers<void>();
    const leave = Promise.withResolvers<void>();
    f.onStart = async () => {
      if (f.starts > 1) return;
      entered.resolve();
      await leave.promise;
    };
    const first = runWorkTurn(f.request());
    await Promise.race([entered.promise, first.then(() => assert.fail('no start'))]);
    try {
      await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
      assert.equal(f.starts, 1);
    } finally {
      leave.resolve();
      await first;
    }
    await runWorkTurn(f.request());
    assert.equal(f.starts, 2);
  });

  test('two project slots admit two trees, another project is independent, and one freed slot admits the third', async () => {
    const f = workFixture();
    const other = workFixture();
    const trees = ['one', 'two'].map((name) => {
      const path = join(f.root, name);
      f.git('worktree', 'add', '-b', 'codex/' + name, path);
      return path;
    });
    const enter = Promise.withResolvers<void>();
    const leave = Promise.withResolvers<void>();
    const run = (worktree: string) =>
      runWorkTurn({ ...f.request(), worktree, maxConcurrentTurns: 2 });
    f.onStart = async () => {
      if (f.starts !== 1) return;
      enter.resolve();
      await leave.promise;
    };
    const first = run(f.tree);
    try {
      await Promise.race([enter.promise, first.then(() => assert.fail('no first start'))]);
      const two = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      f.onStart = async () => {
        if (f.starts !== 2) return;
        two.resolve();
        await done.promise;
      };
      const second = run(trees[0]!);
      try {
        await Promise.race([two.promise, second.then(() => assert.fail('no second start'))]);
        await assert.rejects(run(trees[1]!), { code: 'work_limit' });
        assert.equal(f.starts, 2);
        assert.equal((await runWorkTurn({ ...other.request(), state: f.state })).cause, null);
      } finally {
        done.resolve();
        await second;
      }
      assert.equal((await run(trees[1]!)).cause, null);
      assert.equal(f.starts, 3);
    } finally {
      leave.resolve();
      await first;
    }
  });
});
