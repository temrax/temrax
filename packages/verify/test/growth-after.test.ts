// A run without a listing reports its own count. Only a passed run has a green pointer.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readGreenPointer } from '../src/index.ts';
import { ends, toyReport } from './support/execution.ts';
import { inventoryAnswer, newRun, passing, verificationWorld } from './support/verification.ts';
import { nextCandidate } from './support/growth-after-cases.ts';

test('a failed step stays red and a later successful run needs no green history', async (t) => {
  const world = await verificationWorld(t);
  const unlisted = (plan = world.world.plan) =>
    inventoryAnswer(plan, { alpha: 'not_listable', beta: 'not_listable' });
  // The first approval never ran green: its run is red.
  const first = await world.approveCounted(unlisted());
  const red = await world.verify(unlisted(), first.digest, {
    ...passing(),
    alpha: ends(1, toyReport({ passed: 0, failed: 3 })),
  });
  assert.equal(red.result.verdict, 'failed');
  assert.equal(red.green, null);
  const plan2 = await nextCandidate(world, '6');
  const growth = {
    initial: first.scaffoldDigest,
    previous: null,
    decision: 'within' as const,
    approver: null,
  };
  const second = await world.approveCounted(unlisted(plan2), { growth }, plan2);
  const passed = await world.verify(unlisted(plan2), second.digest, passing(), plan2);
  assert.equal(passed.result.verdict, 'passed');
  assert.ok(passed.green);
  assert.equal(passed.result.counts.cases, 6);
});

test('a malformed green pointer is refused', async (t) => {
  const world = await verificationWorld(t);
  const unlisted = inventoryAnswer(world.world.plan, {
    alpha: 'not_listable',
    beta: 'not_listable',
  });
  const first = await world.approveCounted(unlisted);
  const run1 = newRun();
  await world.verify(unlisted, first.digest, passing(), undefined, run1);
  assert.ok(readGreenPointer(world.journalRoot, run1) !== null);
  for (const text of [
    '{"green":"' + 'a'.repeat(64) + '"}',
    '{"green": "' + 'a'.repeat(64) + '"}\n',
    '{"green":"' + 'A'.repeat(64) + '"}\n',
    '{"green":"' + 'a'.repeat(64) + '","extra":1}\n',
    '',
  ]) {
    const other = newRun();
    const folder = join(world.journalRoot, other);
    await import('node:fs').then((fs) => fs.mkdirSync(folder, { recursive: true }));
    writeFileSync(join(folder, 'green'), text);
    assert.throws(() => readGreenPointer(world.journalRoot, other), { name: 'JournalRefusal' });
  }
});
