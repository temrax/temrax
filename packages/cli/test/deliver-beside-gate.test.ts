// Gate reuse stops once the worktree has a newer failure in the same tree.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { world } from './support/deliver-beside.ts';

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
