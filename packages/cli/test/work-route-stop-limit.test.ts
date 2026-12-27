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

test('project limit covers another tree until cancellation', compiledToyOptions(), async (t) => {
  const config = project();
  config.work.maxConcurrentTurns = 1;
  const c = workCommand(t, config);
  const tree = c.secondTree();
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
      assert.equal(denied.refusal, 'work_limit');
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
