// Execution of an admitted plan: journal at start, step records with receipts on recorded
// completion, the outcome class of every dispatch, the retry rule (REQ-VERIFY-013), red evidence
// ending the run, helper, supervisor and slot failures never retried and never green.
// This file holds the journal, the retry rule, red evidence and the failures the slot API answers
// with; unconfirmed ends, stale outputs and stopped jobs are in execution-2.test.ts and the foreign
// files, tool files, links and ignore files in execution-3.test.ts. Fixtures: support/execution-cases.ts.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { SlotRefusal } from '@temrax/slots';
import { executePlan, loadJournal, readExecutionRecord } from '../src/index.ts';
import {
  ends,
  executionWorld,
  groupsWithCriterion,
  toyHelper,
  toyHostDigest,
  type ExecutionWorld,
} from './support/execution.ts';
import { toyGroups } from './support/world.ts';
import {
  green,
  red,
  allGreen,
  bytes,
  executed,
  result,
  helperFailure,
} from './support/execution-cases.ts';

test('a passing plan journals each dispatch at start and records a receipt on completion', async (t) => {
  const world = await executionWorld(t);
  const run = executed(await executePlan(world.input(allGreen)));
  assert.equal(run.verdict, 'passed');
  assert.equal(run.reason, null);
  assert.deepEqual(
    run.obligations.map((entry) => entry.outcome),
    ['passed', 'passed', 'passed'],
  );
  // Build first, then the tests; one load hold for the run, released at the end.
  assert.equal(world.witnessed[0]!.member, 'build');
  assert.equal(world.acquired.length, 1);
  assert.deepEqual(world.released, [world.acquired[0]!.acquisition]);
  const journal = loadJournal(world.journalRoot, run.run);
  assert.equal(journal.torn, false);
  assert.equal(journal.dispatches.length, 3);
  for (const [index, entry] of journal.dispatches.entries()) {
    assert.equal(entry.sequence, index + 1);
    assert.equal(entry.terminal?.entry, 'end');
    const dispatch = parseVerifyRecord(await bytes(world, entry.dispatch), 'dispatch');
    assert.equal(dispatch.sequence, entry.sequence);
    assert.deepEqual(dispatch.binding, world.admission.binding);
    assert.equal(dispatch.approval, world.admission.approval);
    assert.equal(dispatch.attempt, 1);
    if (entry.terminal?.entry !== 'end') continue;
    const record = parseVerifyRecord(await bytes(world, entry.terminal.record), 'step-record');
    assert.equal(record.origin, 'fresh');
    assert.equal(record.outcome, 'passed');
    assert.equal(record.receipt?.dispatch, entry.dispatch);
    const execution = readExecutionRecord(await bytes(world, entry.terminal.execution));
    assert.equal(execution.outcome, 'ended');
    assert.equal(execution.dispatch, entry.dispatch);
    assert.equal(execution.jobDirectory, 'free');
    assert.equal(execution.tree, 'intact');
    assert.deepEqual(execution.environment, {
      platform: 'linux',
      arch: 'x64',
      host: toyHostDigest,
      helper: toyHelper,
      policy: null,
    });
    if (record.class === 'test') {
      assert.deepEqual(record.receipt?.cases, { total: 3, passed: 3, failed: 0, skipped: 0 });
      assert.equal(await bytes(world, record.receipt!.report!), green);
    } else assert.equal(record.receipt?.cases, null);
  }
});

test('nothing starts when the obligations, the profile, the tree or the journal place do not fit', async (t) => {
  const world = await executionWorld(t);
  const obligations = world.obligations();
  const cases: [string, Parameters<ExecutionWorld['input']>[1]][] = [
    ['unbound_obligations', { obligations: obligations.slice(1) }],
    ['unbound_obligations', { obligations: [...obligations, obligations[0]!] }],
    [
      'unbound_obligations',
      {
        obligations: obligations.map((entry, index) =>
          index === 0 ? { ...entry, step: { ...entry.step, label: 'renamed' } } : entry,
        ),
      },
    ],
    ['profile_mismatch', { environment: { TOY_PROFILE: 'toy-profile-2' } }],
    ['profile_mismatch', { environment: {} }],
    ['journal_inside_checkout', { journal: join(world.world.toy.repository, '.journal') }],
  ];
  for (const [reason, overrides] of cases) {
    const run = await executePlan(world.input(allGreen, overrides));
    assert.deepEqual(run, { outcome: 'refused', reason });
  }
  writeFileSync(join(world.world.toy.repository, 'toy/src/alpha.ts'), 'export const alpha = 5;\n');
  assert.deepEqual(await executePlan(world.input(allGreen)), {
    outcome: 'refused',
    reason: 'tree_changed',
  });
  assert.equal(world.witnessed.length, 0);
  assert.equal(existsSync(world.journalRoot), false);
});

test('a failing test runs once more; the journal keeps both attempts (REQ-VERIFY-013)', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(world.input({ ...allGreen, beta: [ends(1, red), ends(0, green)] })),
  );
  assert.equal(run.verdict, 'passed');
  const beta = result(run, world, 'beta');
  assert.equal(beta.outcome, 'passed');
  assert.ok('attempts' in beta);
  assert.deepEqual(
    beta.attempts.map((attempt) => attempt.attempt),
    [1, 2],
  );
  const journal = loadJournal(world.journalRoot, run.run);
  assert.equal(journal.dispatches.length, 4);
  const records = await Promise.all(
    beta.attempts.map(async (attempt) =>
      parseVerifyRecord(await bytes(world, attempt.record!), 'step-record'),
    ),
  );
  assert.deepEqual(
    records.map((record) => [record.attempt, record.outcome]),
    [
      [1, 'failed'],
      [2, 'passed'],
    ],
  );
});

test('a failure twice is red and ends the run at once; later obligations never start', async (t) => {
  const world = await executionWorld(t);
  const order = world.admission.steps
    .filter((step) => step.class === 'test')
    .map((step) => step.id)
    .sort();
  const first = order[0] === world.stepOf('alpha').id ? 'alpha' : 'beta';
  const second = first === 'alpha' ? 'beta' : 'alpha';
  const run = executed(
    await executePlan(world.input({ ...allGreen, beta: ends(1, red), alpha: ends(1, red) })),
  );
  assert.equal(run.verdict, 'failed');
  assert.equal(run.reason, 'red_evidence');
  assert.equal(result(run, world, first).outcome, 'failed');
  assert.equal(result(run, world, second).outcome, 'not_run');
  assert.equal(world.witnessed.filter((call) => call.member === second).length, 0);
});

test('a failure bound to a risk class or a criterion blocks without a retry', async (t) => {
  // The alpha step covers the contract's risk class.
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(world.input({ ...allGreen, alpha: [ends(1, red), ends(0, green)] })),
  );
  assert.equal(result(run, world, 'alpha').outcome, 'failed');
  assert.equal(world.witnessed.filter((call) => call.member === 'alpha').length, 1);
  // Twin: the same failure of the beta step without a risk class or criterion is retried.
  const twin = await executionWorld(t);
  const retried = executed(
    await executePlan(twin.input({ ...allGreen, beta: [ends(1, red), ends(0, green)] })),
  );
  assert.equal(result(retried, twin, 'beta').outcome, 'passed');
  // A criterion-bound beta step is not retried either.
  const criterion = await executionWorld(t, { groups: groupsWithCriterion(toyGroups()) });
  const bound = executed(
    await executePlan(criterion.input({ ...allGreen, beta: [ends(1, red), ends(0, green)] })),
  );
  assert.equal(result(bound, criterion, 'beta').outcome, 'failed');
  assert.equal(criterion.witnessed.filter((call) => call.member === 'beta').length, 1);
});

test('a non-test step that fails is red without a retry', async (t) => {
  const world = await executionWorld(t);
  const run = executed(await executePlan(world.input({ ...allGreen, build: [ends(2), ends(0)] })));
  assert.equal(run.verdict, 'failed');
  assert.equal(result(run, world, 'build').outcome, 'failed');
  assert.equal(world.witnessed.length, 1);
});

for (const [name, answer, outcome] of [
  [
    'a policy block the slot API refuses with',
    { throws: new SlotRefusal('policy_blocked', helperFailure('policy_blocked')) },
    'policy_blocked',
  ],
  [
    'a failed helper start the slot API refuses with',
    { throws: new SlotRefusal('helper_start_failed', helperFailure('helper_start_failed')) },
    'helper_start_failed',
  ],
  [
    'a launch that failed on its helper',
    { outcome: 'launch_failed', cancel: null, helper: helperFailure('helper_start_failed') },
    'helper_start_failed',
  ],
  [
    'a launch the slot API refused',
    { throws: new SlotRefusal('deadline_passed') },
    'launch_refused',
  ],
  [
    'a launch that failed without a helper failure',
    { outcome: 'launch_failed', cancel: null },
    'launch_refused',
  ],
] as const) {
  test(`${name} is never retried and never green; the run stops`, async (t) => {
    const world = await executionWorld(t);
    const run = executed(
      await executePlan(world.input({ ...allGreen, build: () => answer as never })),
    );
    assert.equal(run.verdict, 'blocked');
    assert.equal(run.reason, 'interrupted');
    const build = result(run, world, 'build');
    assert.equal(build.outcome, 'blocked');
    assert.ok(build.outcome === 'blocked' && build.reason === 'interrupted');
    assert.equal(world.witnessed.length, 1);
    assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
    const journal = loadJournal(world.journalRoot, run.run);
    assert.equal(journal.dispatches.length, 1);
    const terminal = journal.dispatches[0]!.terminal;
    assert.equal(terminal?.entry, 'interrupted');
    const execution = readExecutionRecord(await bytes(world, terminal!.execution));
    assert.equal(execution.outcome, outcome);
    assert.equal(execution.jobDirectory, 'free');
    assert.equal(execution.exit, null);
    if (outcome === 'launch_refused') assert.equal(execution.failure, null);
    else assert.deepEqual(execution.failure, helperFailure(outcome));
    assert.deepEqual(run.locked, []);
  });
}
