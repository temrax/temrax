// Execution of an admitted plan: journal at start, step records with receipts on recorded
// completion, the outcome class of every dispatch, the retry rule (REQ-VERIFY-013), red evidence
// ending the run, helper, supervisor and slot failures never retried and never green.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { SlotRefusal } from '@temrax/slots';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { executePlan, loadJournal, readExecutionRecord, type ExecutionRun } from '../src/index.ts';
import {
  ends,
  executionWorld,
  groupsWithCriterion,
  toyHelper,
  toyHostDigest,
  toyReport,
  type ExecutionWorld,
} from './support/execution.ts';
import { toyGroups } from './support/world.ts';

const green = toyReport({ passed: 3, failed: 0 });
const red = toyReport({ passed: 2, failed: 1 });
const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };

async function bytes(world: ExecutionWorld, digest: string): Promise<string> {
  const data = await world.store.get(digest);
  assert.ok(data, `evidence ${digest} is stored`);
  return Buffer.from(data).toString('utf8');
}

function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed');
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}

const result = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;

const helperFailure = (outcome: 'policy_blocked' | 'helper_start_failed'): HelperFailureRecord => ({
  outcome,
  cause: {
    call: 'stream',
    executable: 'toy-helper/keeper',
    code: 'UNKNOWN',
    errno: -4094,
    status: null,
    signal: null,
    detail: null,
  },
  evidence: outcome === 'policy_blocked' ? 'recorded' : 'no_record',
  policy:
    outcome === 'policy_blocked'
      ? {
          log: 'Microsoft-Windows-CodeIntegrity/Operational',
          event: 3077,
          record: 4711,
          time: '2026-12-04T10:00:00.0000000Z',
          policyName: 'Toy policy',
          policyId: '{toy}',
          status: '0xc0e90002',
        }
      : null,
});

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

test('an unconfirmed end keeps its hold and job directory locked; a test step is not retried', async (t) => {
  const world = await executionWorld(t);
  const unconfirmed = {
    outcome: 'unconfirmed',
    reason: 'end_unconfirmed',
    helper: helperFailure('helper_start_failed'),
  } as const;
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, beta: () => unconfirmed, alpha: () => unconfirmed }),
    ),
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'interrupted');
  assert.deepEqual(run.locked, [world.acquired[0]!.acquisition]);
  // The hold is never released while its end is unconfirmed.
  assert.deepEqual(world.released, []);
  const journal = loadJournal(world.journalRoot, run.run);
  const last = journal.dispatches.at(-1)!.terminal!;
  assert.equal(last.entry, 'interrupted');
  const execution = readExecutionRecord(await bytes(world, last.execution));
  assert.equal(execution.outcome, 'end_unconfirmed');
  assert.equal(execution.jobDirectory, 'locked');
  assert.deepEqual(execution.failure, helperFailure('helper_start_failed'));
  assert.equal(world.witnessed.filter((call) => call.member !== 'build').length, 1);
});

test('anything else the slot API throws is an unconfirmed end, never a refusal to start', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, build: () => ({ throws: new Error('toy-fault') }) }),
    ),
  );
  const journal = loadJournal(world.journalRoot, run.run);
  const execution = readExecutionRecord(
    await bytes(world, journal.dispatches[0]!.terminal!.execution),
  );
  assert.equal(execution.outcome, 'end_unconfirmed');
  assert.equal(execution.jobDirectory, 'locked');
  assert.deepEqual(run.locked, [world.acquired[0]!.acquisition]);
});

test('a supervisor crash cleanup without an exit code is an interruption without a receipt', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({ ...allGreen, build: () => ({ outcome: 'crash_cleanup', cancel: null }) }),
    ),
  );
  assert.equal(run.reason, 'interrupted');
  const journal = loadJournal(world.journalRoot, run.run);
  const terminal = journal.dispatches[0]!.terminal!;
  assert.equal(terminal.entry, 'interrupted');
  const execution = readExecutionRecord(await bytes(world, terminal.execution));
  assert.equal(execution.outcome, 'ended');
  assert.equal(execution.exit, null);
});

test('a command that changes the bound tree leaves nothing to trust after it', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (checkout) =>
          writeFileSync(join(checkout, 'docs/toy.md'), 'changed by a step\n'),
        ),
      }),
    ),
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'stale_plan');
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  const journal = loadJournal(world.journalRoot, run.run);
  const terminal = journal.dispatches[0]!.terminal!;
  assert.equal(terminal.entry, 'end');
  assert.equal(readExecutionRecord(await bytes(world, terminal.execution)).tree, 'changed');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
});

test('stale outputs and reports are removed before the command; tracked ones are never touched', async (t) => {
  const world = await executionWorld(t);
  const checkout = world.world.toy.repository;
  mkdirSync(join(checkout, 'toy/dist'), { recursive: true });
  writeFileSync(join(checkout, 'toy/dist/stale.js'), 'stale\n');
  mkdirSync(join(checkout, '.toy-reports'), { recursive: true });
  writeFileSync(join(checkout, '.toy-reports/beta.json'), green);
  // The beta step writes no report: the stale green report must not count.
  const run = executed(await executePlan(world.input({ ...allGreen, beta: [ends(0), ends(0)] })));
  assert.equal(existsSync(join(checkout, 'toy/dist/stale.js')), false);
  const beta = result(run, world, 'beta');
  assert.ok(beta.outcome === 'blocked' && beta.reason === 'no_results');
  // A report path naming a tracked file blocks the obligation before any dispatch.
  const tracked = await executionWorld(t);
  const obligations = tracked.obligations((step) =>
    step.class === 'test' ? { report: { path: 'docs/toy.md', stdout: true } } : {},
  );
  const refused = executed(await executePlan(tracked.input(allGreen, { obligations })));
  assert.ok(
    refused.obligations
      .filter((entry) => entry.step !== tracked.stepOf('build').id)
      .every((entry) => entry.outcome === 'blocked' && entry.reason === 'output_unsafe'),
  );
  assert.equal(
    readFileSync(join(tracked.world.toy.repository, 'docs/toy.md'), 'utf8').startsWith('# Toy'),
    true,
  );
  assert.equal(tracked.witnessed.length, 1);
});

test('a report on standard output is saved at its path before the adapter reads it', async (t) => {
  const world = await executionWorld(t);
  const obligations = world.obligations((step) =>
    step.class === 'test'
      ? { report: { path: `.toy-reports/${step.members[0]!.split('/').at(-1)}.out`, stdout: true } }
      : {},
  );
  const stdoutReport = (async (call: { member: string }) => {
    void call;
    return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null };
  }) as never;
  // The command writes its report to stdout through the slot API's output callback.
  const input = world.input(
    { build: ends(0), alpha: stdoutReport, beta: stdoutReport },
    { obligations },
  );
  const slots = input.slots;
  const run = executed(
    await executePlan({
      ...input,
      slots: {
        ...slots,
        async acquire(request, options) {
          const hold = await slots.acquire(request, options);
          return {
            ...hold,
            async run(command, runOptions) {
              runOptions?.output?.('stdout', Buffer.from(green));
              runOptions?.output?.('stderr', Buffer.from('noise'));
              return hold.run(command, runOptions);
            },
          };
        },
      },
    }),
  );
  assert.equal(run.verdict, 'passed');
  const alpha = world.stepOf('alpha');
  assert.equal(
    readFileSync(
      join(world.world.toy.repository, `.toy-reports/${alpha.members[0]!.split('/').at(-1)}.out`),
      'utf8',
    ),
    green,
  );
});

test('a step that needs the exclusive window runs under the window, after the load steps', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-alpha'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, needs: { window: true, capture: false } })),
        }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const run = executed(await executePlan(world.input(allGreen)));
  assert.equal(run.verdict, 'passed');
  // The load hold is released before the window is requested; the window step runs last.
  assert.deepEqual(
    world.acquired.map((entry) => entry.request),
    ['load', 'exclusive'],
  );
  assert.deepEqual(
    world.released,
    world.acquired.map((entry) => entry.acquisition),
  );
  assert.equal(world.witnessed.at(-1)!.member, 'alpha');
  assert.equal(world.witnessed.at(-1)!.acquisition, world.acquired[1]!.acquisition);
});
