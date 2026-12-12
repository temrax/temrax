import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { runNativeWork } from '../src/work/native.ts';
import { runWorkTurn, type WorkerInput } from '../src/work/turn.ts';
import { workFixture } from './support/work.ts';

// Supply the terminal proof independently of the stream. A crash cleanup proves
// the process ran even if no output was captured. A launch failure proves it did not.
function terminal(
  state: 'crash-cleanup' | 'launch-failed',
  events: readonly object[],
  signal?: AbortSignal,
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
          deadline: input.deadline,
          signal,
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
          recover: () => assert.fail('the supervisor returned a ticket'),
        },
      );
    },
  };
}

for (const measured of [true, false]) {
  test(
    measured
      ? 'crash after usage keeps the counts and continuation'
      : 'crash before output records a started attempt with no invented measures',
    async (t) => {
      const f = workFixture(t);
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

for (const interrupted of [true, false]) {
  test(
    interrupted
      ? 'cancellation before launch is a refusal without an attempt'
      : 'a proven launch failure records no attempt or recovery hold',
    async (t) => {
      const f = workFixture(t);
      const request = f.request();
      const client = terminal('launch-failed', [], interrupted ? AbortSignal.abort() : undefined);
      await assert.rejects(
        runWorkTurn({ ...request, adapter: { ...request.adapter, run: client.run } }),
        { code: interrupted ? 'aborted' : 'launch_failed' },
      );
      assert.equal(client.count(), interrupted ? 0 : 1);
      assert.equal((await runWorkTurn(f.request())).cause, null);
    },
  );
}
