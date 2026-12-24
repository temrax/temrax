// A turn that is aborted or out of time before the client starts. The end of a started client is in
// work-native.test.ts.
import assert from 'node:assert/strict';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';
import { terminal } from './support/native-worker.ts';

after(removeWorkFixtures);

describe('Native worker termination', { concurrency: 2 }, () => {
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
});
