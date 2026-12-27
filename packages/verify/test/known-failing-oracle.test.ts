// Expected identities and outcomes below are written by hand, independent of the runners.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { FailureCase } from '@temrax/schema/verify';
import { executePlan, readKnownFailures } from '../src/index.ts';
import { compareCases, matchesCases } from '../src/case-comparison.ts';
import { caseDiagnostics, observedCases } from '../src/case-observations.ts';
import { omittedSteps } from '../src/case-omission.ts';
import { approvalOf, decisions } from './support/approved.ts';
import { executionWorld, ends, toyReport } from './support/execution.ts';
import { approvedCases, configuration, exactInventory, names } from './support/failures.ts';

test('the exact base, account and named case must agree before any omission', async (t) => {
  const world = await executionWorld(t, { configuration });
  const beta = world.stepOf('beta');
  const approved = approvedCases(world, beta);
  const { base, ancestor } = world.world;
  const read = (commit: string, accounts: string[]) =>
    readKnownFailures(approved.store, approved.digest!, commit, accounts);
  assert.equal(await read(ancestor, ['toy-owner']), 'known_failing_base');
  assert.equal(await read(base, ['other']), 'approver_unlisted');
  const list = await read(base, ['Toy-Owner']);
  assert.ok(typeof list !== 'string');
  const first = list.failures[0]!;
  const inventory = exactInventory(world);
  const select = (rows: readonly FailureCase[]) => compareCases([beta], inventory, rows);
  const removed = { ...first, case: 'd'.repeat(64) };
  for (const stale of [removed, { ...first, member: 'test/other.ts' }]) {
    const subset = select([...list.failures, stale]);
    assert.deepEqual(subset?.unmatched, [stale]);
    assert.equal(subset?.exact.size, 0);
  }
  const outside = { ...first, step: 'e'.repeat(64) };
  const separate = select([...list.failures, outside]);
  assert.deepEqual(separate?.unmatched, [outside]);
  assert.equal(separate?.exact.has(beta.id), true);
  assert.equal(select([removed, ...list.failures.slice(1)])?.exact.size, 0);
  assert.equal(select(list.failures)?.exact.has(beta.id), true);
  // The same complete match is eligible only outside the aggregate and without a protection.
  const { plan, contract, scaffold } = world.world;
  const broad = approvalOf(scaffold, {
    decisions: decisions(scaffold).map((decision) =>
      decision.group === 'toy-beta' && decision.decision === 'run'
        ? { ...decision, reason: 'broad' }
        : decision,
    ),
  });
  const exact = separate!.exact;
  assert.deepEqual([...omittedSteps(exact, false, plan, contract, broad)], [beta.id]);
  assert.equal(omittedSteps(exact, true, plan, contract, broad).size, 0);
  assert.equal(omittedSteps(exact, false, plan, contract, approvalOf(scaffold)).size, 0);
  assert.equal(
    omittedSteps(exact, false, { ...plan, changed: beta.members }, contract, broad).size,
    0,
  );
  assert.equal(
    omittedSteps(exact, false, { ...plan, selection: 'unknown' }, contract, broad).size,
    0,
  );
  assert.equal(select([first])?.exact.size, 0);
  const incomplete = compareCases(
    [{ ...beta, members: [...beta.members, 'test/other.ts'] }],
    inventory,
    list.failures,
  );
  assert.equal(incomplete?.exact.size, 0);
  const unlisted = compareCases(
    [beta],
    {
      outcome: 'answered',
      output: { steps: [{ step: beta.id, outcome: 'not_listable', files: null }] },
    },
    list.failures,
  );
  assert.equal(unlisted?.exact.size, 0);

  const selection = select([first])!;
  const report = (outcomes: readonly ('passed' | 'failed' | 'skipped')[]) => ({
    cases: { total: 3, passed: 1, failed: 1, skipped: 1 },
    fingerprint: null,
    images: [],
    files: [
      {
        path: beta.members[0]!,
        testKind: 'unit',
        cases: 3,
        failed: 1,
        detail: names.map((id, i) => ({ id, outcome: outcomes[i]! })),
      },
    ],
  });
  const observe = (outcomes: Parameters<typeof report>[0]) =>
    observedCases(beta.id, report(outcomes), selection).map((row) => [row.case, row.observation]);
  assert.deepEqual(observe(['failed', 'passed', 'skipped']), [[names[0], 'expected']]);
  assert.deepEqual(observe(['passed', 'failed', 'skipped']), [
    [names[0], 'recovered'],
    [names[1], 'failed'],
  ]);
  assert.deepEqual(observe(['skipped', 'failed', 'passed']), [[names[1], 'failed']]);
  const wrong = report(['failed', 'passed', 'skipped']);
  wrong.files[0]!.detail[0]!.id = 'd'.repeat(64);
  assert.equal(matchesCases(selection, beta.id, wrong), false);
  assert.equal(matchesCases(unlisted!, beta.id, wrong), true);
  assert.deepEqual(observedCases(beta.id, wrong, unlisted!), [
    { ...first, observation: 'unmatched_case' },
    { ...removed, observation: 'failed' },
    { ...list.failures[1], observation: 'recovered' },
  ]);
  const ambiguous = { ...wrong, files: [{ ...wrong.files[0]!, detail: null }] };
  const unknown = compareCases(
    [beta],
    {
      outcome: 'answered',
      output: { steps: [{ step: beta.id, outcome: 'listed', files: ambiguous.files }] },
    },
    list.failures,
  );
  assert.ok(unknown);
  assert.equal(unknown.exact.size, 0);
  assert.equal(matchesCases(unknown, beta.id, ambiguous), true);
  assert.deepEqual(observedCases(beta.id, ambiguous, unknown), []);
  const diagnostic = caseDiagnostics(unknown, [{ step: beta.id, evidence: ambiguous }]);
  assert.deepEqual(diagnostic.detailUnavailable, [beta.id]);
  assert.deepEqual(
    diagnostic.observations,
    list.failures.map((row) => ({ ...row, observation: 'unmatched_case' })),
  );
  assert.equal(
    matchesCases(unknown, beta.id, { ...ambiguous, files: [{ ...ambiguous.files[0]!, cases: 2 }] }),
    false,
  );

  // A larger report is credible only for the checked surplus at that member.
  const surplus = { ...ambiguous.files[0]!, cases: 4 };
  const more = { ...ambiguous, cases: { total: 4, passed: 1, failed: 1, skipped: 2 } };
  assert.equal(matchesCases(selection, beta.id, { ...more, files: [surplus] }), false);
  assert.equal(
    matchesCases(selection, beta.id, { ...more, files: [{ ...surplus, unlistedNonPassing: 1 }] }),
    true,
  );
  const extra = { ...surplus, path: 'test/other.ts', cases: 1, failed: 0, unlistedNonPassing: 1 };
  assert.equal(
    matchesCases(selection, beta.id, { ...more, files: [...ambiguous.files, extra] }),
    false,
  );
  const scripts = {
    build: ends(0),
    alpha: ends(0, toyReport({ passed: 3, failed: 0 })),
    beta: ends(1, toyReport({ passed: 2, failed: 1 })),
  };
  const records = {
    basePlan: world.world.plan,
    contract: world.world.contract,
    approvals: world.world.store,
  };
  const foreign = await executePlan(
    world.input(scripts, { records, knownFailing: approvedCases(world, beta, { base: ancestor }) }),
  );
  assert.deepEqual(foreign, { outcome: 'refused', reason: 'known_failing_base' });
  assert.equal(world.witnessed.length, 0);
  const red = await executePlan(
    world.input(scripts, {
      records,
      knownFailing: approvedCases(world, beta, { failures: [first] }),
    }),
  );
  assert.equal(red.outcome, 'executed');
  assert.equal(red.verdict, 'failed');
  const result = red.obligations.find((entry) => entry.step === beta.id)!;
  assert.equal(result.outcome, 'failed');
  assert.deepEqual(result.cases, { total: 3, passed: 2, failed: 1, skipped: 0 });
  assert.deepEqual(red.observations, [{ ...first, observation: 'expected' }]);
});

test('matchesCases refuses when one of two listed files is missing without per-case ids', () => {
  const stepId = 'a'.repeat(64);
  const twoFiles = {
    id: stepId,
    label: 'two',
    class: 'test' as const,
    testKind: 'node',
    runner: 'node',
    members: ['test/a.test.ts', 'test/b.test.ts'],
    command: { tool: 'node', args: ['--test'], cwd: '.' },
    inputs: 'repository' as const,
    outputs: [],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  };
  const listed = [
    { path: 'test/a.test.ts', testKind: 'node', cases: 1, failed: 0, detail: null },
    { path: 'test/b.test.ts', testKind: 'node', cases: 1, failed: 0, detail: null },
  ];
  const selection = compareCases(
    [twoFiles],
    {
      outcome: 'answered',
      output: { steps: [{ step: stepId, outcome: 'listed', files: listed }] },
    },
    [],
  );
  assert.ok(selection);
  const missingOne = {
    cases: { total: 1, passed: 1, failed: 0, skipped: 0 },
    files: [listed[0]!],
    fingerprint: null,
    images: [],
  };
  const complete = {
    cases: { total: 2, passed: 2, failed: 0, skipped: 0 },
    files: listed,
    fingerprint: null,
    images: [],
  };
  assert.equal(matchesCases(selection, stepId, missingOne), false);
  assert.equal(matchesCases(selection, stepId, complete), true);
});
