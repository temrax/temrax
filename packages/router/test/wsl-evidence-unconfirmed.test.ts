// The WSL model-evidence lookup: a records request whose end could not be confirmed stops the job
// (`end_unconfirmed`, the checkout kept, no replacement); an error the bridge answered, or another
// failure of the lookup, is no evidence, as before. Fixture launchers and a request seam: no process.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { UnconfirmedEnd, WslAnswerError } from '@temrax/supervisor/execution';
import { dispatch, ProviderRegistry, wslLauncher } from '../src/index.ts';
import type { ModelEvidence } from '../src/index.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  codexStream,
  EXECUTABLE,
  launcher,
  openaiFallback,
  openaiPrimary,
  catalog,
  config,
  ran,
  THREAD,
} from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { bound, checkoutRoot } from './support/view.ts';

const OPTIONS = {
  executable: 'C:\\fixture\\wsl.exe',
  distribution: 'fixture',
  node: '/fixture/node',
  bridge: '/fixture/bridge',
  slot: '/fixture/slot',
  codexHome: '/fixture/codex-home',
};

test('the WSL lookup: an unconfirmed records request is passed on; an answered error or another failure is no evidence', async () => {
  const lookup = (failure: Error) =>
    wslLauncher({
      ...OPTIONS,
      request: async () => {
        throw failure;
      },
    }).modelEvidence(THREAD);
  await assert.rejects(lookup(new UnconfirmedEnd()), (error) => error instanceof UnconfirmedEnd);
  assert.equal(await lookup(new WslAnswerError()), null);
  assert.equal(await lookup(new Error('invented transport failure')), null);
  // Twin: records that hold no session of the thread are no evidence either, and no failure.
  assert.equal(
    await wslLauncher({ ...OPTIONS, request: async () => [] }).modelEvidence(THREAD),
    null,
  );
});

for (const unconfirmed of [true, false])
  test(
    unconfirmed
      ? 'a Codex job whose evidence lookup ends unconfirmed stops end_unconfirmed; the checkout is kept and no fallback starts'
      : 'twin: the same job whose lookup finds no evidence ends as before, and its checkout is removed',
    async () => {
      const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
      const looked: string[] = [];
      const adapter = codexCliProvider({
        executable: EXECUTABLE,
        environment: { PATH: '/usr/bin' },
        launch: h.launch,
        modelEvidence: async (thread): Promise<ModelEvidence | null> => {
          looked.push(thread);
          if (unconfirmed) throw new UnconfirmedEnd();
          return null;
        },
      });
      const checkouts = () => readdirSync(checkoutRoot());
      const before = new Set(checkouts());
      const result = await dispatch(
        {
          operation: 'review',
          configuredRoute: 'subscription-only',
          callerProvider: null,
          profiles: [openaiPrimary, openaiFallback],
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
      assert.equal(looked.length, 1);
      const kept = checkouts().filter((name) => !before.has(name));
      if (unconfirmed) {
        assert.equal(result.status, 'stopped');
        assert.equal(result.cause, 'end_unconfirmed');
        // The unconfirmed attempt stops the job before it is recorded; the client ran once (one login
        // check, one run) and the fallback profile never started.
        assert.equal(result.attempts.length, 0);
        assert.equal(h.commands.length, 2);
        // The view and the folder for temporary files beside it.
        assert.equal(kept.length, 2);
        // This kept fixture has no live workload; restore its modes for cleanup.
        const writable = (path: string) => {
          if (lstatSync(path).isDirectory()) {
            chmodSync(path, 0o755);
            for (const name of readdirSync(path)) writable(join(path, name));
          } else chmodSync(path, 0o644);
        };
        for (const name of kept) {
          writable(join(checkoutRoot(), name));
          rmSync(join(checkoutRoot(), name), { recursive: true, force: true });
        }
      } else {
        assert.notEqual(result.cause, 'end_unconfirmed');
        assert.equal(kept.length, 0);
        assert.equal(existsSync(join(checkoutRoot(), 'none')), false);
      }
    },
  );
