import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { readWorkStatus, reapWork } from '../src/work/files.ts';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Worker recovery', { concurrency: 2 }, () => {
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
});
