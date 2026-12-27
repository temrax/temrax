import assert from 'node:assert/strict';
import test from 'node:test';
import { planRound, type RoundWork } from '@temrax/review';
import { writeRoundGrant } from '@temrax/verify';
import { configOf } from '../../gate/test/support/world.ts';
import { view } from '../../review/test/support/world.ts';
import { toyRepository } from '../../verify/test/support/world.ts';
import { budgetedPlan } from '../src/review-grant.ts';

function policy(review = 'kept.ts', qa = 'qa.ts') {
  return configOf({
    version: 8,
    approvers: ['owner'],
    required: [{ role: 'review', paths: [review] }],
    extra: { qa: { required: [{ role: 'qa', paths: [qa] }] } },
  });
}

const path = 'kept.ts';
const digest = '3'.repeat(64);
function work(candidate: string): RoundWork {
  return {
    repository: 'org/example',
    pullRequest: 18,
    operation: 'review',
    role: 'review',
    order: 'b'.repeat(64),
    judged: [{ path, base: 'original', candidate }],
  };
}

function request(full: boolean) {
  return {
    view,
    rounds: 1,
    shortCheck: true,
    newest: {
      round: 1,
      digest,
      validity: {
        status: 'stale' as const,
        delta: { paths: [path] },
        ...(full ? { requiredPathsChanged: true as const } : {}),
      },
    },
  };
}

test('a required-list change needs all changed items even on the last ordinary round', () => {
  const plan = planRound({ ...request(true), rounds: 2 });
  assert.equal(plan.status, 'review');
  assert.equal(plan.shortCheck, false);
  assert.ok(plan.scope.includes('candidate:new.ts'));
  const ordinary = planRound({ ...request(false), rounds: 2 });
  assert.equal(ordinary.status, 'review');
  assert.equal(ordinary.shortCheck, true);
});

test('a full round cannot be replaced with an authorized delta', () => {
  assert.equal(
    planRound({
      ...request(true),
      authorized: true,
      budget: {
        units: 2,
        links: ['b'.repeat(64)],
        history: [digest],
        delta: [path],
      },
    }).status,
    'blocked',
  );
});

test('one delta permission stays bound to both required lists', async (t) => {
  const repo = toyRepository(t);
  const run = (config: ReturnType<typeof policy>, full = false) =>
    budgetedPlan(repo, config, request(full), work('second'), [{ ...work('first'), digest }], []);
  const initial = await run(policy());
  assert.equal(initial.plan.status, 'blocked');
  assert.ok(initial.exception);
  await writeRoundGrant(
    repo,
    {
      ...initial.exception.permission,
      account: 'owner',
      authorizedAt: '2026-12-20T06:00:00Z',
      claim: null,
    },
    'authorize',
  );
  assert.equal((await run(policy())).plan.status, 'review');
  const answers = [
    await run(policy('src/')),
    await run(policy(path, 'tests/')),
    await run(policy(), true),
  ];
  assert.deepEqual(
    answers.map(({ plan }) => plan.status),
    ['blocked', 'blocked', 'blocked'],
  );
  assert.ok(answers.every(({ exception }) => exception === undefined));
});
