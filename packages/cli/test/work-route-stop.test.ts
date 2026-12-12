import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { project, removeWorkFixtures, workCommand } from './support/work.ts';
import { makeHost } from './support/world.ts';

after(removeWorkFixtures);

type Command = ReturnType<typeof workCommand>;

// In a shared process the test runner also listens for termination signals.
// Deliver the signal only to the handler registered by this invocation.
function waitingTurn(c: Command, signal: 'SIGINT' | 'SIGTERM') {
  const prior = new Set(process.listeners(signal));
  const running = c.invoke({}, 'stop');
  const added = process.listeners(signal).filter((listener) => !prior.has(listener));
  assert.equal(added.length, 1);
  return { running, cancel: () => added[0]!(signal) };
}

async function live(c: Command, running: Promise<unknown>) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    const id = c.announced[0];
    if (id) {
      const lines: string[] = [];
      await run(['route', 'status', '--job', id], { ...c.host, write: (line) => lines.push(line) });
      const status = JSON.parse(lines[0]!);
      if (status.steps === 1) {
        assert.deepEqual(status, {
          state: 'running',
          elapsedMs: status.elapsedMs,
          steps: 1,
          tokens: null,
          lastEvent: 'item.completed',
        });
        return;
      }
    }
    await Promise.race([delay(50), running.then((value) => assert.fail(JSON.stringify(value)))]);
  }
  assert.fail('no live status');
}

test(
  'the base work deadline stops the supervised writer independently of review timeouts',
  compiledToyOptions(),
  async (t) => {
    const config = project();
    config.work.timeoutMs = 45000;
    const c = workCommand(t, { ...config, router: { ...config.router, timeoutMs: 1 } });
    const { running, cancel } = waitingTurn(c, 'SIGTERM');
    const now = Date.now;
    const guard = setTimeout(cancel, 60000);
    try {
      await live(c, running);
      // Advance only the coordinator's clock. The supervisor still needs a real
      // cancellation and end proof before the turn can return.
      t.mock.method(Date, 'now', () => now() + 60000);
      const summary = await running;
      assert.equal(summary.cause, 'deadline', JSON.stringify(summary));
      const saved = c.result(summary);
      assert.equal(saved.attempts[0].outcome, 'limit_exceeded');
      assert.equal(saved.binding.head, c.f.base);
      assert.equal(saved.worktreeClean, false);
    } finally {
      clearTimeout(guard);
      t.mock.restoreAll();
      cancel();
      await running;
    }
  },
);

for (const sameTree of [true, false]) {
  test(
    sameTree
      ? 'a second job on the same tree is refused'
      : 'project limit covers another tree until cancellation',
    compiledToyOptions(),
    async (t) => {
      const config = project();
      config.work.maxConcurrentTurns = sameTree ? 2 : 1;
      const c = workCommand(t, config);
      const tree = sameTree ? c.f.tree : c.secondTree();
      const alternate = makeHost(t, ['openai']).host;
      assert.notEqual(alternate.home, c.host.home);
      const second = (caller = c.host) =>
        c.invoke({ '--worktree': tree, '--repository': tree }, 'write', caller);
      const { running, cancel } = waitingTurn(c, 'SIGINT');
      try {
        await live(c, running);
        for (const caller of [alternate, c.host]) {
          const denied = await second(caller);
          assert.equal(c.client.calls().length, 2);
          assert.equal(denied.refusal, sameTree ? 'worktree_busy' : 'work_limit');
        }
      } finally {
        cancel();
        await running;
      }
      const summary = await running;
      const stopped = c.result(summary);
      assert.equal(summary.cause, 'aborted');
      assert.equal(stopped.binding.head, c.f.base);
      assert.equal(stopped.worktreeClean, false);
      const supervisor = process.platform === 'win32' ? windows : posix;
      const ticket = supervisor.recover(join(c.jobDirectory(stopped.job), 'client'))!;
      assert.equal(supervisor.inspect(ticket).state, 'confirmed-end');
      assert.equal((await second()).exit, 0);
      assert.equal(c.client.calls().length, 4);
    },
  );
}
