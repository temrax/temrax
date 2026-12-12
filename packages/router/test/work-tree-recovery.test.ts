import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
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

  test('unconfirmed end retains changes and lock until reap proves this job ended', async () => {
    const f = workFixture();
    const request = f.request();
    f.onStart = async (input) => {
      writeFileSync(join(f.tree, 'original'), 'halted');
      // Hide the receipt from the turn, leaving a real supervisor proof for a later reap.
      const result = await nativeExecution(join(input.directory, 'client'))({
        executable: process.execPath,
        args: ['-e', ''],
        cwd: f.tree,
        env: request.environment,
        input: '',
        deadline: input.deadline,
      });
      assert.equal(result.confirmedEnd, true);
      assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
      throw new UnconfirmedEnd();
    };
    const result = await runWorkTurn(request);
    assert.equal(result.cause, 'end_unconfirmed');
    assert.equal(f.git('show', ':original'), 'before');
    assert.equal(readWorkStatus(f.state, request.job)?.state, 'end_unconfirmed');
    assert.equal(reapWork(f.state, f.tree, randomUUID(), request.common), false);
    const state = join(f.root, 'alternate');
    const copy = join(state, 'work', 'v1', 'jobs', request.job);
    mkdirSync(copy, { recursive: true, mode: 0o700 });
    await nativeExecution(join(copy, 'client'))({
      executable: process.execPath,
      args: ['-e', ''],
      cwd: f.tree,
      env: request.environment,
      input: '',
      deadline: request.deadline,
    });
    assert.equal(reapWork(state, f.tree, request.job, request.common), false);
    await assert.rejects(runWorkTurn({ ...f.request(), state }), { code: 'worktree_busy' });
    const other = join(f.root, 'other');
    f.git('worktree', 'add', '-b', 'codex/other', other);
    await assert.rejects(runWorkTurn({ ...f.request(), state, worktree: other }), {
      code: 'work_limit',
    });
    assert.equal(f.starts, 1);
    assert.equal(reapWork(f.state, f.tree, request.job, request.common), true);
    f.onStart = () => {};
    assert.equal((await runWorkTurn({ ...f.request(), worktree: other })).cause, null);
    assert.equal((await runWorkTurn(f.request())).cause, null);
    assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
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
