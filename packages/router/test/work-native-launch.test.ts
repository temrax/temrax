import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { nativeExecution } from '@temrax/supervisor/execution';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { readWorkStatus, reapWork } from '../src/work/files.ts';
import { runNativeWork } from '../src/work/native.ts';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Native worker termination', () => {
  for (const reserved of [false, true]) {
    test('start throws ' + (reserved ? 'after' : 'before') + ' reservation', async () => {
      const f = workFixture();
      const request = f.request();
      const supervisor = process.platform === 'win32' ? windows : posix;
      let cancellations = 0;
      const turn = runWorkTurn({
        ...request,
        adapter: {
          ...request.adapter,
          run(input) {
            return runNativeWork(
              join(input.directory, 'client'),
              {
                executable: process.execPath,
                args: ['-e', ''],
                cwd: f.tree,
                env: request.environment,
                input: '',
                deadline: input.deadline,
              },
              input.progress,
              () => input.starting('client'),
              {
                async start(slot, command) {
                  if (!reserved) throw new Error('invalid-command');
                  // Keep a real receipt for reap and return only the reservation to the caller.
                  const proof = await nativeExecution(slot)({
                    executable: command.executable,
                    args: command.args,
                    cwd: command.cwd,
                    env: request.environment,
                    input: '',
                    deadline: input.deadline,
                  });
                  assert.ok(proof.ticket);
                  throw new Error('launch-unconfirmed', { cause: proof.ticket });
                },
                inspect: () => assert.fail('start returned no ticket'),
                cancel(ticket) {
                  cancellations++;
                  return supervisor.cancel(ticket);
                },
              },
            );
          },
        },
      });
      if (reserved) {
        assert.equal((await turn).cause, 'end_unconfirmed');
        assert.equal(cancellations, 1);
        await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
        const other = join(f.root, 'other');
        f.git('worktree', 'add', '-b', 'codex/other', other);
        await assert.rejects(runWorkTurn({ ...f.request(), worktree: other }), {
          code: 'work_limit',
        });
      } else {
        await assert.rejects(turn, { code: 'launch_failed' });
        assert.equal(cancellations, 0);
      }
      assert.equal(
        readWorkStatus(f.state, request.job)?.state,
        reserved ? 'end_unconfirmed' : 'blocked',
      );
      assert.equal(reapWork(f.state, f.tree, request.job, request.common), reserved);
      assert.equal((await runWorkTurn(f.request())).cause, null);
    });
  }
});
