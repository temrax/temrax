// REQ-VERIFY-012: before merge a known-failing step runs only when a criterion, a consumer of the
// change (an `affected` group), a risk class or a changed test protects it. REQ-VERIFY-010: a resume
// reruns only what has no usable original in the named run. Values are invented.
import { verificationWorld } from './support/verification.ts';
import { configuration, approvedCases } from './support/failures.ts';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { GroupDecision } from '@temrax/schema/verify';
import {
  admitPlan,
  executePlan,
  type AdmittedPlan,
  type ExecutionInput,
  type ExecutionRun,
  type ReuseGrant,
} from '../src/index.ts';
import {
  ends,
  executionWorld,
  groupsWithCriterion,
  toyReport,
  type ExecutionWorld,
} from './support/execution.ts';
import { toyGroups } from './support/world.ts';

const green = toyReport({ passed: 3, failed: 0 });
const red = toyReport({ passed: 2, failed: 1 });
const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };
const grant: ReuseGrant = { adapter: 'toy-stack', version: 1, evidence: 'f'.repeat(64) };
const runId = (n: number) => n.toString(16).padStart(32, '0');

function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed', JSON.stringify(run));
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}
const outcomeOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!.outcome;

const records = (world: ExecutionWorld) => ({
  basePlan: world.world.plan,
  contract: world.world.contract,
  approvals: world.world.store,
});

function decisionsFor(world: ExecutionWorld, reason: GroupDecision['reason']) {
  const evidence = [{ path: 'docs/toy.md', line: 3 }];
  return world.world.scaffold.groups.map((group): GroupDecision =>
    group.group === 'toy-beta'
      ? ({ group: group.group, decision: 'run', reason, evidence } as GroupDecision)
      : {
          group: group.group,
          decision: 'run',
          reason: group.fixed ? 'fixed' : 'risk',
          evidence,
        },
  );
}

/** The plan admitted again under an approval that runs the beta group for the given reason. */
async function approvedFor(world: ExecutionWorld, reason: GroupDecision['reason']) {
  const approval = await world.world.approve({ decisions: decisionsFor(world, reason) });
  const admitted = await admitPlan(world.world.admission({ approval }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  return admitted as AdmittedPlan;
}

test('an unprotected known failure is omitted and the obligation stays uncovered', async (t) => {
  const world = await verificationWorld(t, { configuration, verify: { effectLevel: 'observing' } });
  const known = approvedCases(world, world.stepOf('beta'));
  const approval = await world.approveCounted(known.inventory, {
    decisions: decisionsFor(world, 'broad'),
  });
  const verification = await world.verify(
    known.inventory,
    approval.digest,
    allGreen,
    undefined,
    undefined,
    { records: records(world), knownFailing: known },
  );
  assert.deepEqual(
    [
      verification.result.verdict,
      verification.result.gateValid,
      verification.blocks,
      verification.green,
    ],
    ['blocked', null, false, null],
  );
  assert.equal(verification.execution?.outcome, 'executed');
  const run = verification.execution;
  assert.equal(outcomeOf(run, world, 'beta'), 'known_failing');
  assert.equal(world.witnessed.filter((call) => call.member === 'beta').length, 0);
  assert.equal(outcomeOf(run, world, 'alpha'), 'passed');
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'uncovered');
});

test('a known-failing step runs when a consumer, risk class or criterion protects it', async (t) => {
  // A consumer of the change: the beta group runs as `affected`.
  const consumer = await executionWorld(t, { configuration });
  const affected = await approvedFor(consumer, 'affected');
  const byConsumer = executed(
    await executePlan(
      consumer.input(
        { ...allGreen, beta: [ends(1, red), ends(1, red)] },
        {
          admission: affected,
          records: records(consumer),
          knownFailing: approvedCases(consumer, consumer.stepOf('beta')),
        },
      ),
    ),
  );
  assert.equal(outcomeOf(byConsumer, consumer, 'beta'), 'failed');
  assert.equal(byConsumer.verdict, 'failed');
  // A risk class the contract names: the alpha step covers it.
  const risk = await executionWorld(t, { configuration });
  const byRisk = executed(
    await executePlan(
      risk.input(allGreen, {
        records: records(risk),
        knownFailing: approvedCases(risk, risk.stepOf('alpha')),
      }),
    ),
  );
  assert.equal(outcomeOf(byRisk, risk, 'alpha'), 'passed');
  // A criterion bound to the beta step, under an approval that runs it only broadly.
  const criterion = await executionWorld(t, {
    configuration,
    groups: groupsWithCriterion(toyGroups()),
  });
  const broad = await approvedFor(criterion, 'broad');
  const byCriterion = executed(
    await executePlan(
      criterion.input(allGreen, {
        admission: broad,
        records: records(criterion),
        knownFailing: approvedCases(criterion, criterion.stepOf('beta')),
      }),
    ),
  );
  assert.equal(outcomeOf(byCriterion, criterion, 'beta'), 'passed');
});

test("known-failing steps need the plan's own records", async (t) => {
  const world = await executionWorld(t, { configuration });
  assert.deepEqual(
    await executePlan(
      world.input(allGreen, { knownFailing: approvedCases(world, world.stepOf('beta')) }),
    ),
    { outcome: 'refused', reason: 'unbound_records' },
  );
  assert.equal(world.witnessed.length, 0);
});

test('a resume reruns exactly what has no usable original in the named run', async (t) => {
  const world = await executionWorld(t, { configuration });
  const withGrant = (n: number, overrides: Partial<ExecutionInput> = {}) =>
    world.input(allGreen, {
      run: runId(n),
      records: records(world),
      reuse: { grant, resume: n === 1 ? null : runId(1) },
      ...overrides,
    });
  // Run 1: the beta test is red twice and ends the run.
  const first = executed(
    await executePlan(
      world.input(
        { ...allGreen, beta: ends(1, red) },
        { run: runId(1), records: records(world), reuse: { grant, resume: null } },
      ),
    ),
  );
  // The hand-written list: every step that did not pass in run 1.
  const expected = first.obligations
    .filter((entry) => entry.outcome !== 'passed')
    .map((entry) => entry.step)
    .sort();
  assert.ok(expected.includes(world.stepOf('beta').id));
  // The reports of run 1 are in the evidence store; the checkout starts clean again.
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const before = world.witnessed.length;
  const second = executed(await executePlan(withGrant(2)));
  const rerun = second.obligations
    .filter((entry) => entry.outcome === 'passed' && entry.reused === null)
    .map((entry) => entry.step)
    .sort();
  assert.deepEqual(rerun, expected);
  assert.equal(world.witnessed.length - before, expected.length);
  assert.equal(second.verdict, 'passed');
});
