import assert from 'node:assert/strict';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Worktree and project limits', () => {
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
});
