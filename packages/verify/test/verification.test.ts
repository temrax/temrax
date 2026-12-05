// Whole verification runs (REQ-VERIFY-022, REQ-VERIFY-023): the green record, observing and
// required mode, the measurement window and a store that refuses a write. Fixtures are invented.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { EvidenceStore } from '@temrax/core/evidence';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import {
  loadJournal,
  readGreenPointer,
  readGreenRecord,
  runVerification,
  type Verification,
} from '../src/index.ts';
import { ends, toyReport } from './support/execution.ts';
import {
  inventoryAnswer,
  newRun,
  passing,
  verificationWorld,
  type VerificationWorld,
} from './support/verification.ts';
import { testStep, toyGroups } from './support/world.ts';

const architect = { role: 'architect', profile: 'toy-architect' };
const started = (world: VerificationWorld) => world.witnessed.length;

async function recorded(world: VerificationWorld, verification: Verification) {
  assert.ok(verification.recorded !== null);
  const bytes = await world.store.get(verification.recorded);
  assert.ok(bytes !== null, 'the result is recorded');
  return parseVerifyResult(Buffer.from(bytes).toString('utf8'));
}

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

const windowGroups = () =>
  toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: [testStep('toy/test/beta.test.ts', { needs: { window: true, capture: false } })],
        }
      : group,
  );

test('a measurement runs only under the window hold; any other hold blocks it before it starts', async (t) => {
  const world = await verificationWorld(t, { groups: windowGroups() });
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  world.windowEntry.entry = 'load';
  const blocked = await world.verify(answer, approval.digest, passing());
  assert.equal(blocked.result.verdict, 'blocked');
  assert.equal(blocked.result.reason, 'window_missing');
  assert.ok(!world.witnessed.some((call) => call.member === 'beta'), 'never dispatched');
  assert.ok(
    world.witnessed.some((call) => call.member === 'alpha'),
    'the others still ran',
  );
  // The twin: the slot API gives the window; the measurement runs inside it.
  world.windowEntry.entry = 'window';
  const before = world.witnessed.length;
  const ran = await world.verify(answer, approval.digest, passing());
  assert.equal(ran.result.verdict, 'passed');
  const measured = world.witnessed.slice(before).find((call) => call.member === 'beta');
  assert.ok(measured !== undefined);
  const hold = world.acquired.find((entry) => entry.acquisition === measured.acquisition);
  assert.equal(hold?.request, 'exclusive');
});

/** A store that refuses the write of bytes `refuse` picks; the rest goes to `store`. */
function refusing(store: EvidenceStore, refuse: (bytes: Uint8Array) => boolean): EvidenceStore {
  return {
    destination: store.destination,
    async put(bytes) {
      if (refuse(bytes)) throw new Error('evidence-entry-damaged');
      return store.put(bytes);
    },
    get: (digest) => store.get(digest),
  };
}

test('a store that refuses a write blocks the run as interrupted instead of throwing', async (t) => {
  for (const kind of ['dispatch', 'verify-execution', 'step-record']) {
    const world = await verificationWorld(t);
    const answer = inventoryAnswer(world.world.plan);
    const approval = await world.approveCounted(answer);
    const run = newRun();
    const { admission: _a, ...input } = world.input(passing(), { run });
    const { inventory: _i, ...admit } = world.world.admission({ approval: approval.digest });
    let refused = false;
    const store = refusing(world.store, (bytes) => {
      const text = Buffer.from(bytes).toString('utf8');
      if (!refused && text.includes(`"kind":"${kind}"`)) return (refused = true);
      return false;
    });
    const verification = await runVerification({
      admission: admit,
      inventory: answer,
      execution: { ...input, store, obligations: world.obligations() },
    });
    assert.equal(verification.result.verdict, 'blocked', kind);
    assert.equal(verification.result.reason, 'interrupted', kind);
    assert.equal(verification.green, null);
    assert.equal(verification.execution?.outcome, 'executed');
    if (verification.execution?.outcome !== 'executed') continue;
    const outcomes = verification.execution.obligations.map((entry) => entry.outcome);
    assert.deepEqual(outcomes.slice(1), ['not_run', 'not_run'], kind);
    assert.equal(
      verification.execution.obligations[0]!.outcome === 'blocked' &&
        verification.execution.obligations[0]!.reason,
      'evidence_unwritable',
    );
    // Holds go back; a dispatch whose record was not stored never started.
    assert.deepEqual(verification.execution.locked, []);
    const journal = loadJournal(world.journalRoot, run);
    if (kind === 'dispatch') {
      assert.equal(journal.dispatches.length, 0);
      assert.equal(world.witnessed.length, 0, 'the command never started');
    } else {
      assert.equal(journal.dispatches.length, 1);
      assert.equal(journal.dispatches[0]!.terminal, null, 'an open start: no receipt');
    }
  }
  // The twin: the same run with a store that takes every write passes.
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  assert.equal((await world.verify(answer, approval.digest, passing())).result.verdict, 'passed');
});

test('the local store refuses to write over a damaged entry and the run blocks', async (t) => {
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const first = await world.verify(answer, approval.digest, passing());
  assert.equal(first.result.verdict, 'passed');
  // Every report has the same bytes in every run: damage the stored report on disk.
  const report = Buffer.from(toyReport({ passed: 3, failed: 0 }), 'utf8');
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(report).digest('hex');
  const entry = readdirSync(world.storeFolder, { recursive: true, withFileTypes: true }).find(
    (item) => item.isFile() && item.name.startsWith(digest),
  );
  assert.ok(entry !== undefined);
  const file = join(entry.parentPath, entry.name);
  writeFileSync(file, 'damaged');
  const damaged = await world.verify(answer, approval.digest, passing());
  assert.equal(damaged.result.verdict, 'blocked');
  assert.equal(damaged.result.reason, 'interrupted');
  writeFileSync(file, report);
  assert.ok(existsSync(file));
  const repaired = await world.verify(answer, approval.digest, passing());
  assert.equal(repaired.result.verdict, 'passed');
});

test('a store that refuses the green record or the result leaves no green evidence', async (t) => {
  for (const kind of ['green-record', 'verify-result']) {
    const world = await verificationWorld(t);
    const answer = inventoryAnswer(world.world.plan);
    const approval = await world.approveCounted(answer);
    const run = newRun();
    const { admission: _a, ...input } = world.input(passing(), { run });
    const { inventory: _i, ...admit } = world.world.admission({ approval: approval.digest });
    let refused = false;
    const store = refusing(world.store, (bytes) => {
      const text = Buffer.from(bytes).toString('utf8');
      // The first write of the kind is refused (for a result: the passed one).
      if (!refused && text.includes(`"kind":"${kind}"`)) return (refused = true);
      return false;
    });
    const verification = await runVerification({
      admission: admit,
      inventory: answer,
      execution: { ...input, store, obligations: world.obligations() },
    });
    assert.equal(verification.result.verdict, 'blocked', kind);
    assert.equal(verification.result.reason, 'interrupted', kind);
    assert.equal(verification.stopped, 'recording', kind);
    assert.equal(verification.green, null, kind);
    assert.equal(readGreenPointer(world.journalRoot, run), null, kind);
    // The blocked result itself is recorded.
    assert.ok(verification.recorded !== null, kind);
    assert.equal((await recorded(world, verification)).verdict, 'blocked', kind);
  }
});
