// Claim 18: a run with no usable result or cases cannot be green; missing runner qualification
// blocks the obligation and the plan is retained; image evidence covers only the image obligation.
// Each refusal with its expected reason beside the valid twin that passes. This file holds the
// report cases and the adapter answers; the runner qualification, the steps without a report and the
// image evidence are in claim-18-2.test.ts. Helpers: support/claim-18-cases.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { executePlan } from '../src/index.ts';
import { ends, executionWorld, toyAdapter, toyReport } from './support/execution.ts';
import { green, allGreen, executed, resultOf, betaWith } from './support/claim-18-cases.ts';

test('an empty report, a missing report or a report without a passed case is never green', async (t) => {
  for (const script of [
    ends(0, toyReport({ passed: 0, failed: 0 })),
    ends(0, toyReport({ passed: 0, failed: 0, skipped: 4 })),
    ends(0),
    ends(0, 'not a toy report'),
  ]) {
    const { world, run, beta } = await betaWith(t, script);
    assert.equal(beta.outcome, 'blocked');
    assert.ok(beta.outcome === 'blocked' && beta.reason === 'no_results');
    assert.equal(run.verdict, 'blocked');
    assert.equal(run.reason, 'no_results');
    // Its step record says it did not pass; nothing is retried (no red evidence).
    assert.ok(beta.outcome === 'blocked' && beta.attempts.length === 1);
    const data = await world.store.get(beta.attempts[0]!.record!);
    assert.equal(
      parseVerifyRecord(Buffer.from(data!).toString('utf8'), 'step-record').outcome,
      'failed',
    );
  }
  // Twin: a report with passed cases and none failed satisfies the obligation.
  const { run, beta } = await betaWith(t, ends(0, green));
  assert.equal(beta.outcome, 'passed');
  assert.equal(run.verdict, 'passed');
});

test('a report naming failed cases is red even with exit code 0; exit code 1 is red with passed cases', async (t) => {
  for (const script of [
    ends(0, toyReport({ passed: 2, failed: 1 })),
    ends(1, toyReport({ passed: 3, failed: 0 })),
  ]) {
    const { run, beta } = await betaWith(t, [script, script] as never);
    assert.equal(beta.outcome, 'failed');
    assert.equal(run.verdict, 'failed');
  }
});

test('an answer the adapter refuses or cannot give is no usable result', async (t) => {
  for (const answer of [
    { outcome: 'refused', reason: 'tool_failed' },
    { outcome: 'invalid', reason: 'mismatched_answer' },
  ] as const) {
    const world = await executionWorld(t);
    const input = world.input(allGreen);
    const run = executed(
      await executePlan({
        ...input,
        adapter: toyAdapter(world.world.toy.repository, (step) =>
          step.id === world.stepOf('beta').id ? answer : null,
        ),
      }),
    );
    const beta = resultOf(run, world, 'beta');
    assert.ok(beta.outcome === 'blocked' && beta.reason === 'no_results');
  }
});
