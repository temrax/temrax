import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { nativeExecution } from '@temrax/supervisor/execution';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { readWorkStatus, reapWork } from '../src/work/files.ts';
import { runNativeWork } from '../src/work/native.ts';
import { runWorkTurn, type WorkerInput } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

// Supply the terminal proof independently of the stream. A crash cleanup proves
// the process ran even if no output was captured. A launch failure proves it did not.
function terminal(
  state: 'crash-cleanup' | 'launch-failed',
  events: readonly object[],
  stop?: 'aborted' | 'deadline',
) {
  let launches = 0;
  return {
    count: () => launches,
    run(input: WorkerInput) {
      return runNativeWork(
        join(input.directory, 'client'),
        {
          executable: process.execPath,
          cwd: input.tree,
          args: [],
          env: {},
          input: '',
          deadline: stop === 'deadline' ? 0 : input.deadline,
          signal: stop === 'aborted' ? AbortSignal.abort() : input.signal,
        },
        input.progress,
        () => input.starting('client'),
        {
          async start(slot, command) {
            launches++;
            for (const event of events)
              command.capture!.output('stdout', Buffer.from(JSON.stringify(event) + '\n'));
            command.capture!.closed();
            return { slot, generation: 1, token: randomUUID() };
          },
          inspect: () => ({ state }),
          cancel: () => assert.fail('a terminal proof needs no cancellation'),
        },
      );
    },
  };
}

describe('Native worker termination', { concurrency: 2 }, () => {
  for (const measured of [true, false]) {
    test(
      measured
        ? 'crash after usage keeps the counts and continuation'
        : 'crash before output records a started attempt with no invented measures',
      async () => {
        const f = workFixture();
        const request = f.request();
        const id = randomUUID();
        const worker = terminal(
          'crash-cleanup',
          measured
            ? [
                { type: 'thread.started', thread_id: id },
                { type: 'item.completed', item: { type: 'agent_message', text: 'finished' } },
                { type: 'turn.completed', usage: { input_tokens: 81, output_tokens: 17 } },
              ]
            : [],
        );
        const result = await runWorkTurn({
          ...request,
          adapter: { ...request.adapter, run: worker.run },
        });
        assert.equal(worker.count(), 1);
        assert.equal(result.cause, 'invalid_response');
        assert.equal(result.head, f.base);
        assert.equal(result.attempt.conversation, measured ? id : null);
        assert.deepEqual(
          result.attempt.usage,
          measured ? { input_tokens: 81, output_tokens: 17 } : null,
        );
        if (measured) {
          const next = f.request();
          const resumed = await runWorkTurn({
            ...next,
            conversation: id,
            adapter: {
              ...next.adapter,
              async run(input) {
                input.starting('client');
                return {
                  text: 'finished',
                  conversation: input.conversation,
                  usage: null,
                  cause: null,
                };
              },
            },
          });
          assert.equal(resumed.cause, null);
          assert.equal(resumed.attempt.conversation, id);
        }
      },
    );
  }

  test('a proven launch failure records no attempt or recovery hold', async () => {
    const f = workFixture();
    const request = f.request();
    const client = terminal('launch-failed', []);
    await assert.rejects(
      runWorkTurn({ ...request, adapter: { ...request.adapter, run: client.run } }),
      { code: 'launch_failed' },
    );
    assert.equal(client.count(), 1);
    assert.equal((await runWorkTurn(f.request())).cause, null);
  });

  for (const code of ['aborted', 'deadline'] as const) {
    test(
      code + ' has the same refusal at Git, before the adapter and before client launch',
      async () => {
        const f = workFixture();
        const stop = code === 'aborted' ? { signal: AbortSignal.abort() } : { deadline: 0 };
        await assert.rejects(runWorkTurn({ ...f.request(), ...stop }), { code });

        // The client identity is bound after inspection, just before the adapter runs.
        const request = f.request();
        const beforeAdapter = {
          ...request,
          adapter: {
            ...request.adapter,
            get client() {
              Object.assign(beforeAdapter, stop);
              return request.adapter.client;
            },
          },
        };
        await assert.rejects(runWorkTurn(beforeAdapter), { code });
        assert.equal(f.starts, 0);

        const next = f.request();
        const client = terminal('launch-failed', [], code);
        await assert.rejects(
          runWorkTurn({ ...next, adapter: { ...next.adapter, run: client.run } }),
          { code },
        );
        assert.equal(client.count(), 0);
        assert.equal((await runWorkTurn(f.request())).cause, null);
      },
    );
  }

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
