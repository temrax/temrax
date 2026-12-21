// The queue decision: agreement with the local gate, stale views and change classification.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeGate, type VerifyRunJudgement } from '../src/index.ts';
import {
  bothReviews,
  codes,
  decisionCodes,
  NAME,
  PULL,
  queueWorld,
} from './support/queue-run-world.ts';

test('identical inputs give the local and the run decision the same record and digest', async (t) => {
  const world = await queueWorld(t, { mainMove: { 'docs/other.md': 'another delivery\n' } });
  await bothReviews(world);
  // The local gate judges its own merge commit of B and H: two parents, the same tree as Q.
  const merge = world.repository.mergeOf(world.base, world.head);
  assert.notEqual(merge, world.group);
  const local = await judgeGate({
    git: world.repository.git,
    subject: { repository: NAME, pullRequest: PULL, base: world.base, head: world.head, merge },
    contract: world.contract,
    green: null,
    verification: null,
    viewOf: world.input().viewOf,
  });
  assert.equal(local.status, 'decided');
  if (local.status !== 'decided') return;
  const run = await world.run();
  assert.equal(run.decision!.digest, local.digest);
  assert.deepEqual(run.decision!.record, local.decision);
  // Twin: a later blocking round is another input on both sides, and another digest on both.
  await world.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES', job: 'job-2' });
  const localAgain = await judgeGate({
    git: world.repository.git,
    subject: { repository: NAME, pullRequest: PULL, base: world.base, head: world.head, merge },
    contract: world.contract,
    green: null,
    verification: null,
    viewOf: world.input().viewOf,
  });
  const runAgain = await world.run();
  assert.equal(localAgain.status, 'decided');
  if (localAgain.status !== 'decided') return;
  assert.notEqual(localAgain.digest, local.digest);
  assert.equal(runAgain.decision!.digest, localAgain.digest);
});

test('a changed direct dependency blocks a queued verdict while an unrelated move preserves it', async (t) => {
  // The reviews were made on the base before another delivery moved main.
  const inside = await queueWorld(t, {
    delivery: { 'src/a.ts': "import {b} from './b.ts';\nexport const a=b;\n" },
    mainMove: { 'src/b.ts': 'export const b = 2;\n' },
  });
  await bothReviews(inside, { base: inside.before });
  assert.deepEqual(decisionCodes(await inside.run()), [
    ['first_review_missing', 'second-review'],
    ['record_stale', 'review'],
    ['record_stale', 'second-review'],
    ['verify_missing', null],
  ]);
  const outside = await queueWorld(t, { mainMove: { 'src/b.ts': 'export const b = 2;\n' } });
  await bothReviews(outside, { base: outside.before });
  assert.deepEqual(decisionCodes(await outside.run()), [['verify_missing', null]]);
});

test('a mixed rule change is judged and blocks, naming both sides; each side alone does not', async (t) => {
  const mixed = await queueWorld(t, {
    delivery: { 'scripts/ci/gate.ts': 'export {};\n', 'src/a.ts': 'export const a = 2;\n' },
  });
  await bothReviews(mixed);
  const answer = await mixed.run();
  assert.equal(answer.outcome, 'blocked');
  assert.deepEqual(answer.reasons, [
    { code: 'mixed_rule_change', detail: { rule: ['scripts/ci/gate.ts'], product: ['src/a.ts'] } },
  ]);
  assert.notEqual(answer.decision, null);

  const tool = await queueWorld(t, { delivery: { 'scripts/ci/gate.ts': 'export {};\n' } });
  const toolRun = await tool.run();
  assert.deepEqual(toolRun.content, { kind: 'rule', rule: ['scripts/ci/gate.ts'], product: [] });
  assert.ok(!codes(toolRun).includes('mixed_rule_change'));
  // Without the enforcing list the same script is product code: the list lives with the caller.
  const unlisted = await mixed.run({ enforcing: [] });
  assert.deepEqual(unlisted.content!.kind, 'product');
});

test('stage 1b: G’s judgement of V gives the run its verify input; a failed V leaves verify_missing', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const green = 'd'.repeat(64);
  const asked: unknown[] = [];
  const verified = (mode: 'observing' | 'required'): VerifyRunJudgement =>
    ({
      status: 'verified',
      digest: green,
      green: { mode, binding: { contract: world.contract } },
      steps: [],
      serverApproval: {},
    }) as unknown as VerifyRunJudgement;
  const answer = await world.run({
    serverVerify: async (subject) => {
      asked.push(subject);
      return verified('required');
    },
  });
  // The seam is asked once, for the bound subject.
  assert.deepEqual(asked, [
    {
      pullRequest: PULL,
      head: world.head,
      tree: world.repository.run('rev-parse', `${world.group}^{tree}`),
    },
  ]);
  assert.deepEqual(answer.verify, { status: 'verified', green });
  assert.deepEqual(decisionCodes(answer), []);
  assert.equal(answer.decision!.record.inputs.verify, green);
  // An observing V counts as observing, as a local green record does.
  const observing = await world.run({ serverVerify: async () => verified('observing') });
  assert.deepEqual(decisionCodes(observing), [['verify_observing', null]]);
  // Its twins: a failed, a refused and a stale judgement give verify_missing and name the cause.
  for (const judgement of [
    { status: 'failed' },
    { status: 'refused', code: 'plan_missing' },
    { status: 'confirmation_stale', detail: 'tree' },
  ] as const) {
    const failed = await world.run({ serverVerify: async () => judgement });
    assert.deepEqual(decisionCodes(failed), [['verify_missing', null]]);
    assert.deepEqual(failed.verify, judgement);
  }
  // Without the seam (no V planned) the run reports no judgement of V.
  assert.equal((await world.run()).verify, null);
});
