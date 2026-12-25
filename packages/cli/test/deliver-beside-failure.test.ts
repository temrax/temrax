// What another worktree finds in this tree stops a delivery or gate reuse.
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT } from '../src/outcome.ts';
import { world } from './support/deliver-beside.ts';
import { git } from './support/gate-world.ts';

test('a green run lands at the gate until this worktree has a newer failure', async (t) => {
  const w = await world(t);
  const fail = join(w.root, 'fail');
  const { green } = await w.verifyHere();
  const lands = await w.gate(green);
  assert.deepEqual([lands.exit, lands.landed], [EXIT.passed, 1], JSON.stringify(lands));
  writeFileSync(fail, '');
  assert.equal((await w.verifyHere()).reason, 'red_evidence');
  rmSync(fail);
  const stopped = await w.gate(green);
  assert.deepEqual([stopped.exit, stopped.landed], [EXIT.domainBlocked, 1]);
  assert.deepEqual(stopped.reasons, ['verify_stale']);
});

test('a failure of another worktree in the same tree stops the delivery', async (t) => {
  const w = await world(t);
  // Another commit with the same files.
  git(w.other, ['commit', '--allow-empty', '--quiet', '--message', 'Nothing']);
  const fail = join(w.root, 'fail');
  const { exit, answer, landed } = await w.deliver(async () => {
    writeFileSync(fail, '');
    assert.deepEqual(await w.verify(), { exit: EXIT.domainBlocked, reason: 'red_evidence' });
    rmSync(fail);
  });
  assert.deepEqual([exit, landed], [EXIT.domainBlocked, 0], JSON.stringify(answer));
  const reasons = answer.decision.reasons.map(({ code }: { code: string }) => code);
  assert.deepEqual(reasons, ['verify_stale']);

  // Nobody knows yet how a test ends that still runs on the same tree.
  const [hold, held] = [join(w.root, 'hold'), join(w.root, 'held')];
  let running: ReturnType<typeof w.verify> | undefined;
  const open = await w.deliver(async () => {
    writeFileSync(hold, '');
    running = w.verify();
    for (const end = Date.now() + 60_000; !existsSync(held); await delay(50))
      assert.ok(Date.now() < end, 'the other test did not begin');
  });
  assert.deepEqual([open.exit, open.landed], [EXIT.domainBlocked, 0], JSON.stringify(open.answer));
  rmSync(hold);
  assert.deepEqual(await running, { exit: EXIT.passed, reason: null });
});
