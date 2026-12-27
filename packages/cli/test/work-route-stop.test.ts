import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after } from 'node:test';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { live, waitingTurn } from './support/work-route-stop.ts';
import { project, removeWorkFixtures, workCommand } from './support/work.ts';
import { makeHost } from './support/world.ts';

after(removeWorkFixtures);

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

test('a second job on the same tree is refused', compiledToyOptions(), async (t) => {
  const config = project();
  config.work.maxConcurrentTurns = 2;
  const c = workCommand(t, config);
  const tree = c.f.tree;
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
      assert.equal(denied.refusal, 'worktree_busy');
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
});
