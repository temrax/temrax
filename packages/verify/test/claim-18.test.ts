// Claim 18: a run with no usable result or cases cannot be green; missing runner qualification
// blocks the obligation and the plan is retained; image evidence covers only the image obligation.
// Each refusal with its expected reason beside the valid twin that passes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { executePlan, type ExecutionRun } from '../src/index.ts';
import {
  ends,
  executionWorld,
  toyAdapter,
  toyReport,
  type ExecutionWorld,
  type Script,
} from './support/execution.ts';
import { testStep, toyGroups } from './support/world.ts';

const green = toyReport({ passed: 3, failed: 0 });
const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };

function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed');
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}
const resultOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;

async function betaWith(t: test.TestContext, script: Script) {
  const world = await executionWorld(t);
  const run = executed(await executePlan(world.input({ ...allGreen, beta: script })));
  return { world, run, beta: resultOf(run, world, 'beta') };
}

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

test('an unqualified runner blocks its obligation alone; the plan and the other obligations stay', async (t) => {
  for (const reason of ['runner_unqualified', 'capture_unproven', 'window_required'] as const) {
    const world = await executionWorld(t);
    const obligations = world.obligations((step) =>
      step.id === world.stepOf('beta').id ? { qualification: { outcome: 'blocked', reason } } : {},
    );
    const run = executed(await executePlan(world.input(allGreen, { obligations })));
    const beta = resultOf(run, world, 'beta');
    assert.ok(beta.outcome === 'blocked' && beta.reason === reason);
    assert.ok(beta.outcome === 'blocked' && beta.attempts.length === 0);
    // Never dispatched; the other obligations ran and passed.
    assert.equal(world.witnessed.filter((call) => call.member === 'beta').length, 0);
    assert.equal(resultOf(run, world, 'alpha').outcome, 'passed');
    assert.equal(resultOf(run, world, 'build').outcome, 'passed');
    assert.equal(run.verdict, 'blocked');
    assert.equal(
      run.reason,
      reason === 'window_required' ? 'window_missing' : 'runner_unqualified',
    );
  }
  // Twin: the qualified runner's obligation runs and passes.
  const world = await executionWorld(t);
  const run = executed(await executePlan(world.input(allGreen)));
  assert.equal(resultOf(run, world, 'beta').outcome, 'passed');
});

test('a test step without a report source is never dispatched and never green', async (t) => {
  const world = await executionWorld(t);
  const obligations = world.obligations((step) =>
    step.id === world.stepOf('beta').id ? { report: null } : {},
  );
  const run = executed(await executePlan(world.input(allGreen, { obligations })));
  const beta = resultOf(run, world, 'beta');
  assert.ok(beta.outcome === 'blocked' && beta.reason === 'no_results');
  assert.equal(world.witnessed.filter((call) => call.member === 'beta').length, 0);
});

test('a plan of build steps alone has no cases and is not green', async (t) => {
  const world = await executionWorld(t, { groups: [toyGroups()[0]!] });
  const run = executed(await executePlan(world.input({ build: ends(0) })));
  assert.deepEqual(
    run.obligations.map((entry) => entry.outcome),
    ['passed'],
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'no_results');
});

test('image evidence covers only the image obligation of a spec with image and functional cases', async (t) => {
  const image = testStep('toy/test/beta.test.ts', {
    label: 'toy-image',
    command: { tool: 'node', args: ['--test', 'toy/test/beta.test.ts', 'toy-image'], cwd: '.' },
    needs: { window: false, capture: true },
  });
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta' ? { group: group.group, steps: [...group.steps, image] } : group,
  );
  const imageId = (world: ExecutionWorld) =>
    world.admission.steps.find((step) => step.needs.capture)!.id;
  const run = async (capture: boolean) => {
    const world = await executionWorld(t, { groups });
    const obligations = world.obligations((step) =>
      step.needs.capture ? { report: { path: '.toy-reports/toy-image.json', stdout: false } } : {},
    );
    const input = world.input({ ...allGreen, 'toy-image': ends(0, green) }, { obligations });
    const result = executed(
      await executePlan({
        ...input,
        // The adapter's capture evidence for the image step: present, or absent.
        adapter: toyAdapter(world.world.toy.repository, (step) =>
          step.needs.capture && !capture
            ? {
                outcome: 'answered',
                output: {
                  step: step.id,
                  cases: { total: 3, passed: 3, failed: 0, skipped: 0 },
                  files: [{ path: step.members[0]!, testKind: 'unit', cases: 3, failed: 0 }],
                  fingerprint: null,
                  images: [],
                },
              }
            : null,
        ),
      }),
    );
    return { world, result };
  };
  // Without capture evidence the image obligation is not satisfied; the functional one is.
  const without = await run(false);
  const imageResult = without.result.obligations.find(
    (entry) => entry.step === imageId(without.world),
  )!;
  assert.ok(imageResult.outcome === 'blocked' && imageResult.reason === 'no_results');
  assert.equal(resultOf(without.result, without.world, 'beta').outcome, 'passed');
  assert.equal(without.result.verdict, 'blocked');
  // Twin: with its capture evidence the image obligation passes too.
  const withCapture = await run(true);
  assert.equal(
    withCapture.result.obligations.find((entry) => entry.step === imageId(withCapture.world))!
      .outcome,
    'passed',
  );
  assert.equal(withCapture.result.verdict, 'passed');
});
