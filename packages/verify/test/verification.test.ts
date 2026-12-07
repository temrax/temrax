// Whole verification runs (REQ-VERIFY-022, REQ-VERIFY-023): the green record, observing and
// required mode, the measurement window and a store that refuses a write. Fixtures are invented.
// This file holds the green record and the two modes; the window and the refusing stores are in
// verification-2.test.ts. Helpers: support/verification-cases.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readGreenPointer, readGreenRecord } from '../src/index.ts';
import { ends, toyReport } from './support/execution.ts';
import { inventoryAnswer, newRun, passing, verificationWorld } from './support/verification.ts';
import { started, recorded } from './support/verification-cases.ts';

test('a passed run writes a green record bound to its plan and its pointer; a red one none', async (t) => {
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const run = newRun();
  const green = await world.verify(answer, approval.digest, passing(), undefined, run);
  assert.equal(green.result.verdict, 'passed');
  assert.equal(readGreenPointer(world.journalRoot, run), green.green);
  const record = await readGreenRecord(world.store, green.green!);
  assert.ok(record !== null);
  assert.equal(record.run, run);
  assert.equal(record.approval, approval.digest);
  assert.equal(record.scaffold, approval.scaffoldDigest);
  assert.deepEqual(
    record.steps.map((entry) => entry.step),
    world.admission.steps.map((step) => step.id).sort(),
  );
  const result = await recorded(world, green);
  assert.equal(result.counts.cases, 6);
  assert.equal(result.counts.obligations, 3);
  assert.equal(result.plan.bound, true);

  const redRun = newRun();
  const red = await world.verify(
    answer,
    approval.digest,
    { ...passing(), beta: ends(1, toyReport({ passed: 2, failed: 1 })) },
    undefined,
    redRun,
  );
  assert.equal(red.result.verdict, 'failed');
  assert.equal(red.green, null);
  assert.equal(readGreenPointer(world.journalRoot, redRun), null);
});

test('observing and required mode run the same run to the same verdict; only blocking differs', async (t) => {
  for (const scripts of [
    passing(),
    { ...passing(), beta: ends(1, toyReport({ passed: 1, failed: 2 })) },
  ]) {
    const results = [];
    for (const effectLevel of ['observing', 'required'] as const) {
      const world = await verificationWorld(t, { verify: { effectLevel } });
      const answer = inventoryAnswer(world.world.plan);
      const approval = await world.approveCounted(answer);
      const verification = await world.verify(answer, approval.digest, scripts);
      const result = await recorded(world, verification);
      assert.equal(result.mode, effectLevel);
      results.push({ verification, result, started: started(world) });
    }
    const [observing, required] = results as [(typeof results)[0], (typeof results)[0]];
    // Same verdict, reason, counts and dispatches; observing records and never blocks.
    assert.equal(observing.result.verdict, required.result.verdict);
    assert.equal(observing.result.reason, required.result.reason);
    assert.deepEqual(observing.result.counts, required.result.counts);
    assert.equal(observing.started, required.started);
    assert.equal(observing.result.gateValid, null);
    assert.equal(observing.verification.blocks, false);
    assert.equal(required.result.gateValid, required.result.verdict === 'passed');
    assert.equal(required.verification.blocks, required.result.verdict !== 'passed');
    assert.equal(observing.verification.green === null, required.verification.green === null);
  }
});

test('observing mode records a blocked run too and does not block', async (t) => {
  const world = await verificationWorld(t, { verify: { effectLevel: 'observing' } });
  const verification = await world.verify(
    inventoryAnswer(world.world.plan, { alpha: 'failed' }),
    'f'.repeat(64),
    passing(),
  );
  const result = await recorded(world, verification);
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.mode, 'observing');
  assert.equal(verification.blocks, false);
  const strict = await verificationWorld(t, { verify: { effectLevel: 'required' } });
  const blocked = await strict.verify(
    inventoryAnswer(strict.world.plan, { alpha: 'failed' }),
    'f'.repeat(64),
    passing(),
  );
  assert.equal(blocked.blocks, true);
  assert.equal((await recorded(strict, blocked)).verdict, 'blocked');
});
