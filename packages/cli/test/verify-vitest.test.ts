// Recorded Vitest reports through the v2 reader and the verification decision.
// The scripted slot writes the JUnit bytes. Both runs use one plan and journal.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { stackAdapter } from '@temrax/core/evidence';
import { readVitestEvidence, vitestRunner } from '@temrax/runner-vitest';
import { stackRequestDigest } from '@temrax/schema/stack-protocol';
import { checkGreenRecord, proposeFailures, sha256 } from '@temrax/verify';
import { ends } from '../../verify/test/support/execution.ts';
import { approvedCases, configuration } from '../../verify/test/support/failures.ts';
import { newRun, verificationWorld } from '../../verify/test/support/verification.ts';
import { testStep } from '../../verify/test/support/world.ts';

test('a load error stays red and an extra skip preserves the listed pass without a refresh', async (t) => {
  const member = 'toy/test/alpha.test.ts';
  const other = 'toy/test/beta.test.ts';
  const draft = testStep(member, {
    members: [member, other],
    testKind: 'vitest',
    runner: 'vitest',
  });
  const world = await verificationWorld(t, {
    configuration,
    verify: { effectLevel: 'required' },
    groups: [{ group: 'toy-alpha', steps: [draft] }],
  });
  const { toy, plan, contract, store, base, head } = world.world;
  const root = toy.repository;
  const step = world.stepOf('alpha');
  const file = join(root, member).split('\\').join('/');
  const listing = Buffer.from(JSON.stringify([{ file, name: 'one' }]));
  const files = vitestRunner({ root }).inventory(listing, step, true);
  const inventory = {
    outcome: 'answered' as const,
    output: { steps: [{ step: step.id, outcome: 'listed' as const, files }] },
  };
  const approval = await world.approveCounted(inventory);
  const prior = approvedCases(world, step, {
    failures: [{ step: step.id, member, case: files[0]!.detail![0]!.id }],
  });
  const pass = `<testcase classname="${member}" name="one"/>`;
  const skip = `<testcase classname="${member}" name="later"><skipped/></testcase>`;
  const load = `<testsuite name="${other}"><testcase classname="${other}" name="${other}"><failure/></testcase></testsuite>`;
  const assertion = (title: string, status: string) => ({
    title,
    status,
    ancestorTitles: [],
    failureMessages: [],
  });
  for (const failed of [true, false]) {
    const suite = `<testsuite name="${member}">${pass}${failed ? '' : skip}</testsuite>`;
    const xml = `<testsuites>${suite}${failed ? load : ''}</testsuites>`;
    const assertionResults = [assertion('one', 'passed')];
    if (!failed) assertionResults.push(assertion('later', 'skipped'));
    const results = Buffer.from(
      JSON.stringify({ testResults: [{ name: file, assertionResults }] }),
    );
    const exit = failed ? 1 : 0;
    const input = { step, root, listing, report: Buffer.from(xml), results, exit };
    const expected = { total: 2, passed: 1, failed: failed ? 1 : 0, skipped: failed ? 0 : 1 };
    const ordinary = readVitestEvidence(input);
    const exact = readVitestEvidence({ ...input, exact: true });
    assert.deepEqual(ordinary.cases, expected);
    assert.deepEqual(exact.cases, expected);
    assert.deepEqual(
      exact.files.map((row) => [row.path, row.detail, row.unlistedNonPassing]),
      failed
        ? [
            [member, null, undefined],
            [other, null, 1],
          ]
        : [[member, null, 1]],
    );
    const adapter = stackAdapter(
      {
        async exchange(request) {
          return JSON.stringify({
            protocol: 'temrax-stack',
            version: 2,
            operation: 'evidence',
            request: stackRequestDigest(request),
            outcome: 'answered',
            output: { step: step.id, reportDigest: sha256(xml), ...exact },
          });
        },
      },
      world.admission.binding.tree,
    );
    const run = newRun();
    const verified = await world.verify(
      inventory,
      approval.digest,
      { alpha: ends(exit, xml) },
      plan,
      run,
      {
        adapter,
        records: { basePlan: plan, contract, approvals: store },
        knownFailing: { ...prior, aggregate: true },
      },
    );
    assert.equal(verified.execution?.outcome, 'executed');
    assert.deepEqual(verified.execution.observations, []);
    assert.deepEqual(verified.execution.detailUnavailable, [step.id]);
    assert.deepEqual(
      [verified.result.verdict, verified.result.gateValid, verified.result.counts.cases],
      [failed ? 'failed' : 'passed', !failed, 2],
    );
    const window = { run, since: base, candidate: head, merges: [head], running: 'toy' };
    assert.equal(proposeFailures(window, verified), null);
    if (failed) assert.equal(verified.green, null);
    else {
      assert.ok(verified.green);
      const sources = { store, evidence: world.store, journal: world.journalRoot };
      const checked = await checkGreenRecord(sources, verified.green);
      assert.equal(checked.outcome, 'valid');
    }
  }
});
