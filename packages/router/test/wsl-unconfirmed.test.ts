// A WSL request whose child could not be confirmed ended stops the job: the attempt reports the end
// unconfirmed, the job ends `end_unconfirmed` with its checkout kept, and no replacement attempt (the
// fallback profile) starts. Its twin answers and finishes. A fake `wsl.exe` child: no process starts.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { wslTransport } from '../../supervisor/src/wsl.ts';
import type { WslChild } from '../../supervisor/src/wsl.ts';
import { dispatch, ProviderRegistry } from '../src/index.ts';
import type { AttemptRequest } from '../src/index.ts';
import { anthropicFallback, anthropicPrimary, catalog, config } from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { bound, checkoutRoot } from './support/view.ts';

const ID = 'example-request-1';

function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

// A child that answers at once, or one whose bridge stays silent and whose pipes never close.
function child(answers: boolean): WslChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  if (answers)
    setImmediate(() => {
      stdout.write(framed({ id: ID, type: 'terminal', result: 'VERDICT: APPROVE' }));
      setImmediate(() => emitter.emit('close', 0));
    });
  return Object.assign(emitter, {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    kill: () => true,
    unref: () => undefined,
  }) as unknown as WslChild;
}

for (const answers of [false, true])
  test(
    answers
      ? 'twin: a WSL request that answers finishes the job with one attempt'
      : 'a WSL request that cannot be confirmed ended stops the job end_unconfirmed; no replacement starts',
    async () => {
      const checkouts: string[] = [];
      const adapter = {
        id: 'fixture-wsl',
        provider: 'anthropic',
        billing: 'subscription' as const,
        operations: ['review' as const],
        usageFormat: 'fixture',
        readsView: 'checkout' as const,
        async attempt(request: AttemptRequest) {
          checkouts.push(request.release.checkout!);
          // The request's own limit sends the cancel; the grace period ends the silent child.
          const text = await wslTransport(
            child(answers),
            framed({ id: ID, type: 'request', operation: 'run' }),
            ID,
            undefined,
            { limitMs: 20, graceMs: 20, releaseMs: 20 },
          );
          return {
            outcome: 'completed' as const,
            evidencedModel: request.model,
            usage: null,
            text: text as string,
            detail: null,
          };
        },
      };
      const result = await dispatch(
        {
          operation: 'review',
          configuredRoute: 'subscription-only',
          callerProvider: null,
          profiles: [anthropicPrimary, anthropicFallback],
          bound: bound('review'),
        },
        {
          registry: new ProviderRegistry([adapter]),
          credentials: { read: () => undefined },
          config,
          catalog,
          cli: { checkoutRoot: checkoutRoot(), probe: async () => true },
          // A host marked personal, so that the subscription route may run (M1.A0).
          personalHost: personalHost(),
        },
      );
      assert.equal(checkouts.length, 1);
      if (answers) {
        assert.equal(result.status, 'finished');
        assert.equal(existsSync(checkouts[0]!), false);
      } else {
        assert.equal(result.status, 'stopped');
        assert.equal(result.cause, 'end_unconfirmed');
        // The checkout of an unconfirmed end is kept.
        assert.equal(existsSync(checkouts[0]!), true);
        // This kept fixture has no live workload; restore its modes for cleanup.
        const writable = (path: string) => {
          if (lstatSync(path).isDirectory()) {
            chmodSync(path, 0o755);
            for (const name of readdirSync(path)) writable(join(path, name));
          } else chmodSync(path, 0o644);
        };
        writable(checkouts[0]!);
        rmSync(checkouts[0]!, { recursive: true, force: true });
      }
    },
  );
