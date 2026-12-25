// A delivery while another worktree of the same clone verifies. Both write into one journal. What the
// other one finds in its own tree is no reason to stop this one.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT } from '../src/outcome.ts';
import { world } from './support/deliver-beside.ts';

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
  const starts = () => readFileSync(join(w.root, 'starts'), 'utf8').split('\n');
  const here = () => starts().filter((name) => name !== '' && name !== basename(w.other)).length;
  assert.equal(here(), 1);

  let running: ReturnType<typeof w.verify> | undefined;
  const open = await w.deliver(async () => {
    writeFileSync(hold!, '');
    running = w.verify();
    for (const end = Date.now() + 60_000; !existsSync(held!); await delay(50))
      assert.ok(Date.now() < end, 'the other test did not begin');
  });
  assert.deepEqual([open.exit, open.landed], [EXIT.passed, 2], JSON.stringify(open.answer));
  // The newer failure on other files leaves the landing alone and stops the earlier run from being
  // taken over: the test has run once more.
  assert.equal(here(), 2);
  assert.notEqual(open.answer.green, red.answer.green);
  assert.ok(existsSync(hold!));
  rmSync(hold!);
  assert.deepEqual(await running, { exit: EXIT.passed, reason: null });
});
