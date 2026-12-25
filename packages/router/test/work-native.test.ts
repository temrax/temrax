// What a worker leaves whose client crashed or was never launched. Start-error reservation cases
// are in work-native-launch.test.ts; a turn stopped before the client starts is in work-native-stop.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { terminal } from './support/native-worker.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Native worker termination', () => {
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
});
