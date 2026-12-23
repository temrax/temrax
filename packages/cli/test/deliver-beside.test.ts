// A delivery while another worktree of the same clone verifies. Both write into one journal. What the
// other one finds in its own tree is no reason to stop this one; what it finds in this tree is.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

/** It waits as long as `hold` lies beside the checkout and fails when `fail` does. */
const TEST = `import { existsSync, writeFileSync } from 'node:fs';
import test from 'node:test';
const beside = (name) => new URL('../../' + name, import.meta.url);
test('does as it is told', async () => {
  if (existsSync(beside('hold'))) writeFileSync(beside('held'), '');
  while (existsSync(beside('hold'))) await new Promise((resolve) => setTimeout(resolve, 50));
  if (existsSync(beside('fail'))) throw new Error('told to fail');
});
`;

/** Delivers one change. When its test has ended, `meanwhile` runs before anything judges it. */
async function world(t: TestContext) {
  const { world, hostFor, row, service } = await setup(t);
  const { work, base } = world;
  const { root } = world.world;
  const commit = (folder: string, name: string, text: string) => {
    writeFileSync(join(folder, name), text);
    git(folder, ['add', '--all']);
    git(folder, ['commit', '--quiet', '--message', name]);
    return git(folder, ['rev-parse', 'HEAD']).trim();
  };
  row.head = commit(work, 'test/a.test.mjs', TEST);
  const other = join(root, 'other');
  git(work, ['worktree', 'add', '--quiet', '--detach', other]);
  const lines: string[] = [];
  const verify = async () => {
    const argv = ['verify', 'run', '--repository', other, '--base', base, '--git', gitPath()];
    const exit = await run(argv, { ...world.host, write: (line) => void lines.push(line) });
    return { exit, reason: JSON.parse(lines.at(-1)!).reason };
  };
  const deliver = async (meanwhile: () => Promise<void>) => {
    const host = hostFor([row]);
    let left = true;
    const execution = (slot: string): Execution => {
      const real = host.execution(slot);
      if (basename(slot) !== 'adapter') return real;
      return async (request) => {
        if (left && JSON.parse(request.input).operation === 'evidence') {
          left = false;
          await meanwhile();
        }
        return real(request);
      };
    };
    const exit = await deliverProject({ ...host, execution }, await project(host, work, gitPath()));
    assert.equal(left, false);
    return { exit, answer: world.last(), landed: service.advances().length };
  };
  return { ...{ root, other, commit, verify, deliver } };
}

test('a delivery lands beside a red run and beside an unfinished run of another change', async (t) => {
  const w = await world(t);
  w.commit(w.other, 'src/other.mjs', 'export const other = 1;\n');
  const [fail, hold, held] = ['fail', 'hold', 'held'].map((name) => join(w.root, name));
  const red = await w.deliver(async () => {
    writeFileSync(fail!, '');
    assert.deepEqual(await w.verify(), { exit: EXIT.domainBlocked, reason: 'red_evidence' });
    rmSync(fail!);
  });
  assert.deepEqual([red.exit, red.landed], [EXIT.passed, 1], JSON.stringify(red.answer));

  let running: ReturnType<typeof w.verify> | undefined;
  const open = await w.deliver(async () => {
    writeFileSync(hold!, '');
    running = w.verify();
    for (const end = Date.now() + 60_000; !existsSync(held!); await delay(50))
      assert.ok(Date.now() < end, 'the other test did not begin');
  });
  assert.deepEqual([open.exit, open.landed], [EXIT.passed, 2], JSON.stringify(open.answer));
  assert.ok(existsSync(hold!));
  rmSync(hold!);
  assert.deepEqual(await running, { exit: EXIT.passed, reason: null });
});

test('a failure of another worktree in the same tree stops the delivery', async (t) => {
  const w = await world(t);
  const fail = join(w.root, 'fail');
  const { exit, answer, landed } = await w.deliver(async () => {
    writeFileSync(fail, '');
    assert.deepEqual(await w.verify(), { exit: EXIT.domainBlocked, reason: 'red_evidence' });
    rmSync(fail);
  });
  assert.deepEqual([exit, landed], [EXIT.domainBlocked, 0], JSON.stringify(answer));
  const reasons = answer.decision.reasons.map(({ code }: { code: string }) => code);
  assert.deepEqual(reasons, ['verify_stale']);
});
