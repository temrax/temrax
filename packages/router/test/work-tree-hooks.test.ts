import assert from 'node:assert/strict';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Saving worker changes', { concurrency: 2 }, () => {
  test('a different branch or disabled hooks at the end prevent staging', async () => {
    for (const change of ['branch', 'hooks']) {
      const f = workFixture();
      f.onStart = () => {
        if (change === 'branch') f.git('switch', '-c', 'codex/other');
        else renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
        writeFileSync(join(f.tree, 'original'), 'kept');
      };
      const result = await runWorkTurn(f.request());
      assert.equal(result.cause, change === 'branch' ? 'worktree_changed' : 'hooks_invalid');
      assert.equal(f.git('show', ':original'), 'before');
      assert.equal(result.clean, false);
    }
  });

  test('a throwing commit inspection still observes the advanced head and clean tree', async () => {
    const f = workFixture();
    f.onStart = () => {
      f.git('commit', '--allow-empty', '-m', 'Concurrent advance');
      renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
    };
    const turn = await runWorkTurn(f.request());
    assert.equal(turn.cause, 'hooks_invalid');
    assert.notEqual(turn.head, f.base);
    assert.equal(turn.head, f.git('rev-parse', 'HEAD'));
    assert.equal(turn.clean, true);
  });

  test('a shadowed wrong hooks path and a missing executable each refuse admission', async () => {
    const f = workFixture();
    f.git('config', '--add', 'core.hooksPath', f.main);
    f.git('config', '--add', 'core.hooksPath', join(f.main, '.githooks'));
    await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
    f.git('config', '--replace-all', 'core.hooksPath', join(f.main, '.githooks'));
    rmSync(join(f.main, '.githooks', 'pre-commit'));
    await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
    assert.equal(f.starts, 0);
  });
});
