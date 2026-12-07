// Claim 3: evidence is reused only for identical effective inputs. The execution witness is the
// toy slot API: every command a hold is asked to run is recorded, independently of the journal and
// the records. Each refusal with its reason beside the eligible twin that is reused without a fresh
// execution mark. Paths, digests and the grant are invented. This file: the grant, the eligible
// original, the tree and the declared scope; the other cases are in claim-3-inputs.test.ts,
// claim-3-inputs-2.test.ts, claim-3-links-reports.test.ts, claim-3-receipts.test.ts and
// claim-3-resume.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { executePlan, type ExecutionInput } from '../src/index.ts';
import { executionWorld } from './support/execution.ts';
import { toyGroups } from './support/world.ts';
import {
  allGreen,
  grant,
  runId,
  executed,
  reasonOf,
  reusedOf,
  callsOf,
  withReuse,
  readmit,
} from './support/reuse.ts';

test('an eligible original is reused without a fresh execution mark; the record names it', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  assert.equal(first.reuse.state, 'granted');
  assert.equal(world.witnessed.length, 3);
  assert.equal(reasonOf(first, world, 'beta'), 'no_original');
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(second.verdict, 'passed');
  // No command ran: the witness saw nothing new.
  assert.equal(world.witnessed.length, 3);
  for (const member of ['build', 'alpha', 'beta']) {
    const reused = reusedOf(second, world, member);
    assert.ok(reused, member);
    assert.equal(reused.run, runId(1));
    const record = parseVerifyRecord(
      Buffer.from((await world.store.get(reused.record))!).toString('utf8'),
      'step-record',
    );
    assert.equal(record.origin, 'reused');
    assert.equal(record.run, runId(2));
    assert.equal(record.original?.record, reused.original);
    assert.equal(record.original?.run, runId(1));
    assert.equal(record.original?.head, world.admission.binding.head);
  }
});

test('without a covering tier-3 grant nothing is reused, a resume included', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const cases: [Partial<ExecutionInput>, string][] = [
    [{ reuse: { grant: null, resume: null } }, 'tier_unqualified'],
    [{ reuse: { grant: null, resume: runId(1) } }, 'tier_unqualified'],
    [{ reuse: { grant: { ...grant, version: 2 }, resume: null } }, 'tier_unqualified'],
    [{ reuse: { grant: { ...grant, adapter: 'other-stack' }, resume: null } }, 'tier_unqualified'],
    [
      { reuse: { grant: { ...grant, evidence: 'not a digest' }, resume: null } },
      'tier_unqualified',
    ],
    [{ reuse: undefined }, 'not_requested'],
  ];
  let n = 2;
  for (const [overrides, state] of cases) {
    const before = world.witnessed.length;
    const run = executed(await executePlan(withReuse(world, allGreen, n++, overrides)));
    assert.equal(run.reuse.state, state);
    assert.equal(world.witnessed.length, before + 3);
    assert.ok(
      run.obligations.every((entry) => entry.outcome === 'passed' && entry.reused === null),
    );
  }
});

test("one changed byte anywhere in the tree refuses every original, outside a step's scope too", async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // Shared configuration outside the tests' declared scope (`toy/`) that a step may still read.
  const outside = await readmit(world, { 'docs/toy.md': '# Toy\n\nThe toy library!\n' });
  const second = executed(await executePlan(withReuse(world, allGreen, 2, {}, outside)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'inputs_changed', member);
  // One byte inside the scope.
  const inside = await readmit(world, { 'toy/src/alpha.ts': 'export const alpha = 5;\n' });
  const third = executed(await executePlan(withReuse(world, allGreen, 3, {}, inside)));
  for (const member of ['alpha', 'beta', 'build'])
    assert.equal(reasonOf(third, world, member), 'inputs_changed', member);
  assert.equal(callsOf(world, 'alpha'), 3);
  // Twin: the same head again reuses everything.
  const fourth = executed(await executePlan(withReuse(world, allGreen, 4, {}, inside)));
  assert.ok(fourth.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
});

test('a step without a declared scope still binds the whole tree', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? { group: group.group, steps: group.steps.map((step) => ({ ...step, inputs: [] })) }
      : group,
  );
  const world = await executionWorld(t, { groups });
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const changed = await readmit(world, { 'docs/toy.md': '# Toy\n\nAnother line.\n' });
  const second = executed(await executePlan(withReuse(world, allGreen, 2, {}, changed)));
  assert.equal(reasonOf(second, world, 'beta'), 'inputs_changed');
  const again = executed(await executePlan(withReuse(world, allGreen, 3, {}, changed)));
  assert.ok(again.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
});

test('same-name obligations with different members never share an original', async (t) => {
  // The alpha and beta steps have the same label and different members.
  const world = await executionWorld(t);
  assert.equal(world.stepOf('alpha').label, world.stepOf('beta').label);
  const obligations = world.obligations((step) =>
    step.id === world.stepOf('alpha').id
      ? { qualification: { outcome: 'blocked', reason: 'runner_unqualified' } }
      : {},
  );
  executed(await executePlan(withReuse(world, allGreen, 1, { obligations })));
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(reasonOf(second, world, 'alpha'), 'no_original');
  assert.equal(callsOf(world, 'alpha'), 1);
  assert.ok(reusedOf(second, world, 'beta'));
});

test("records that are not the binding's refuse before anything starts", async (t) => {
  const world = await executionWorld(t);
  const other = {
    ...world.world.plan,
    changed: [...world.world.plan.changed, 'docs/other.md'].sort(),
  };
  for (const records of [
    { basePlan: other, contract: world.world.contract, approvals: world.world.store },
    {
      basePlan: world.world.plan,
      contract: { ...world.world.contract, risks: [] },
      approvals: world.world.store,
    },
  ])
    assert.deepEqual(await executePlan(withReuse(world, allGreen, 1, { records })), {
      outcome: 'refused',
      reason: 'unbound_records',
    });
  assert.equal(world.witnessed.length, 0);
});
