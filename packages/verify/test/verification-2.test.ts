// Whole verification runs, continued (see verification.test.ts): the measurement window and a store
// that refuses a write or a damaged entry. Fixtures are invented.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { EvidenceStore } from '@temrax/core/evidence';
import { loadJournal, readGreenPointer, runVerification } from '../src/index.ts';
import { toyReport } from './support/execution.ts';
import { inventoryAnswer, newRun, passing, verificationWorld } from './support/verification.ts';
import { testStep, toyGroups } from './support/world.ts';
import { recorded } from './support/verification-cases.ts';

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

test('a stale plan and an unrelated base still record stale_plan before dispatch', async (t) => {
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const { toy, ancestor } = world.world;
  toy.commit({ 'new.txt': 'new path\n' });
  for (const reason of ['stale_plan', 'base_not_ancestor']) {
    if (reason === 'base_not_ancestor') toy.run('checkout', '--quiet', '--detach', ancestor);
    const result = await world.verify(answer, approval.digest, passing());
    assert.ok(result.admission?.outcome === 'refused' && result.admission.reason === reason);
    assert.equal(result.result.reason, 'stale_plan');
    assert.equal(result.result.schemaVersion, 1);
    assert.equal(result.green, null);
    assert.equal(result.execution, null);
  }
});

test('an unknown approval and a tree dirtied after admission keep their original result kinds', async (t) => {
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const unknown = await world.verify(answer, 'e'.repeat(64), passing());
  assert.deepEqual([unknown.result.schemaVersion, unknown.result.reason], [1, 'unbound_plan']);
  const { admission: _a, ...input } = world.input(passing(), { run: newRun() });
  const { inventory: _i, ...admission } = world.world.admission({ approval: approval.digest });
  const result = await runVerification({
    admission,
    inventory: answer,
    execution: {
      ...input,
      // Obligations are handed to execution only once the approval has been checked.
      get obligations() {
        world.world.toy.write({ 'toy/src/alpha.ts': 'changed\n' });
        return world.obligations();
      },
    },
  });
  assert.equal(result.admission?.outcome, 'admitted');
  assert.deepEqual(result.execution, { outcome: 'refused', reason: 'tree_changed' });
  assert.deepEqual(
    [result.result.schemaVersion, result.result.reason, result.green],
    [1, 'stale_plan', null],
  );
  assert.equal(world.witnessed.length, 0);
});
