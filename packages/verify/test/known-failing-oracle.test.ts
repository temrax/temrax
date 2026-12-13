// Expected identities and outcomes below are written by hand, independent of the runners.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { FailureCase } from '@temrax/schema/verify';
import { executePlan, readKnownFailures } from '../src/index.ts';
import { selectCases, observedCases, matchesCases } from '../src/known-failing.ts';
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
  const select = (rows: readonly FailureCase[], aggregate = false) =>
    selectCases([beta], inventory, rows, aggregate);
  assert.equal(select([{ ...first, case: 'd'.repeat(64) }]), null);
  assert.equal(select([{ ...first, member: 'test/other.ts' }]), null);
  assert.equal(select(list.failures)?.omit.has(beta.id), true);
  assert.equal(select(list.failures, true)?.omit.size, 0);
  assert.equal(select([first])?.omit.size, 0);
  const incomplete = selectCases(
    [{ ...beta, members: [...beta.members, 'test/other.ts'] }],
    inventory,
    list.failures,
    false,
  );
  assert.equal(incomplete?.omit.size, 0);
  const unlisted = selectCases(
    [beta],
    {
      outcome: 'answered',
      output: { steps: [{ step: beta.id, outcome: 'not_listable', files: null }] },
    },
    list.failures,
    false,
  );
  assert.equal(unlisted?.omit.size, 0);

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
  assert.equal(matchesCases(unlisted!, beta.id, wrong), false);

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
