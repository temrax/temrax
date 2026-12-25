import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { readWorkStatus, reapWork } from '../src/work/files.ts';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Worker recovery', { concurrency: 2 }, () => {
  test('a preflight exception releases both reservations without a receipt', async () => {
    const f = workFixture();
    const request = f.request();
    await assert.rejects(
      runWorkTurn({
        ...request,
        adapter: {
          ...request.adapter,
          async run() {
            throw new Error('preflight lookup failed');
          },
        },
      }),
      { code: 'launch_failed' },
    );
    assert.equal(readWorkStatus(f.state, request.job)?.state, 'blocked');
    assert.equal(f.starts, 0);
    assert.equal((await runWorkTurn(f.request())).cause, null);
  });

  test('an alias has the same lock and a foreign worktree never qualifies', async () => {
    const f = workFixture();
    const other = workFixture();
    await assert.rejects(runWorkTurn({ ...f.request(), worktree: other.tree }), {
      code: 'worktree_invalid',
    });
    const alias = join(f.root, 'alias');
    symlinkSync(f.tree, alias, 'junction');
    f.onStart = async () => {
      await assert.rejects(runWorkTurn({ ...f.request(), worktree: alias }), {
        code: 'worktree_busy',
      });
    };
    await runWorkTurn(f.request());
    assert.equal(f.starts, 1);
  });

  test('no receipt is no release and a new job cannot borrow Git’s receipt', async () => {
    const f = workFixture();
    f.onStart = () => {
      throw new UnconfirmedEnd();
    };
    const request = f.request();
    const result = await runWorkTurn(request);
    mkdirSync(join(result.directory, 'client'));
    assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
    await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
  });
});
