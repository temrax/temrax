import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoundBudget, RoundWork } from '@temrax/review';
import { resolveConfig } from '@temrax/core/config';
import { writeRoundGrant, roundGrantRef } from '@temrax/verify';
import { toyRepository } from '../../verify/test/support/world.ts';
import { view } from '../../review/test/support/world.ts';
import { budgetedPlan, matchesGrant, permissionFor } from '../src/review-grant.ts';

const work: RoundWork = {
  repository: 'org/project',
  role: 'code-review',
  operation: 'review',
  pullRequest: 7,
  order: 'a'.repeat(64),
  judged: [{ path: 'f', base: 'old', candidate: 'new' }],
};
const budget: RoundBudget = {
  units: 3,
  links: ['b'.repeat(64)],
  delta: ['f'],
  history: ['1', '2'],
};

test('an extra round covers one exact delta, history, role, operation and base policy', () => {
  const grant = {
    ...permissionFor(work, budget, 2, false, []),
    account: 'reviewer',
    claim: null,
    authorizedAt: '2026-12-21T15:00:00Z',
  };
  const same = permissionFor(work, budget, 2, false, []);
  assert.equal(matchesGrant(grant, same, ['reviewer']), true);
  assert.equal(matchesGrant(grant, same, ['someone']), false);
  assert.equal(matchesGrant({ ...grant, claim: 'c'.repeat(64) }, same, ['reviewer']), false);
  for (const changed of [
    { repository: 'other/project' },
    { role: 'second' },
    { operation: 'role' as const },
    { order: 'new' },
    { pullRequest: 8 },
    { judged: [{ path: 'f', base: 'old', candidate: 'different' }] },
    { judged: [...work.judged, { path: 'g', base: null, candidate: 'x' }] },
  ])
    assert.equal(
      matchesGrant(grant, permissionFor({ ...work, ...changed }, budget, 2, false, []), [
        'reviewer',
      ]),
      false,
    );
  for (const change of [
    { history: ['1', '2', '3'] },
    { delta: ['f', 'g'] },
    { links: ['d'.repeat(64)] },
  ])
    assert.equal(
      matchesGrant(grant, permissionFor(work, { ...budget, ...change }, 2, false, []), [
        'reviewer',
      ]),
      false,
    );
  for (const other of [
    permissionFor(work, budget, 2, true, []),
    permissionFor(work, budget, 1, false, []),
    permissionFor(work, budget, 2, false, ['import']),
  ])
    assert.equal(matchesGrant(grant, other, ['reviewer']), false);
});

test('only the exact permission opens an exhausted plan and its scope stays narrow', async (t) => {
  const repo = toyRepository(t);
  const config = resolveConfig({
    project: JSON.stringify({ schemaVersion: 6, mergeGovernance: { approvers: ['reader'] } }),
  });
  const entry = (candidate: string) => ({ path: 'kept.ts', base: 'old', candidate });
  const current = { ...work, judged: [entry('second')] };
  const prior = { ...work, judged: [entry('first')], digest: '1'.repeat(64) };
  const input = {
    newest: {
      digest: prior.digest,
      round: 1,
      validity: { status: 'stale' as const, delta: { paths: ['kept.ts'] } },
    },
    view,
    rounds: 1,
    shortCheck: false,
  };
  const plan = (now: RoundWork = current, digest = prior.digest) =>
    budgetedPlan(repo, config, input, now, [{ ...prior, digest }], []);
  const initial = await plan();
  assert.equal(initial.plan.status, 'blocked');
  const permission = initial.exception!.permission;
  const grant = {
    ...permission,
    account: 'reader',
    authorizedAt: '2026-12-21T12:00:00Z',
    claim: null,
  };
  await writeRoundGrant(repo, grant, 'authorize');
  const open = (await plan()).plan;
  assert.equal(open.status, 'review');
  assert.deepEqual(open.scope, ['base:kept.ts', 'candidate:kept.ts']);
  assert.equal(open.shortCheck, true);
  const blocked = (answer: Awaited<ReturnType<typeof plan>>) => {
    assert.equal(answer.plan.status, 'blocked');
    assert.equal(answer.plan.reason.code, 'rounds_exhausted');
  };
  blocked(await plan(current, '2'.repeat(64)));
  for (const changed of [
    { order: 'b'.repeat(64) },
    { judged: [entry('third')] },
    { judged: [entry('second'), { path: 'new.ts', base: null, candidate: 'extra' }] },
    { judged: [entry('second'), { path: 'absent.ts', base: null, candidate: 'outside' }] },
  ]) {
    blocked(await plan({ ...current, ...changed }));
  }
  // Budgets are independent. The owner allows only one exception across them.
  for (const delta of [{ role: 'other' }, { operation: 'role' as const }]) {
    const answer = await budgetedPlan(
      repo,
      config,
      input,
      { ...current, ...delta },
      [{ ...prior, ...delta }],
      [],
    );
    blocked(answer);
    assert.equal(answer.exception, undefined);
  }
  await writeRoundGrant(repo, grant, 'claim');
  blocked(await plan());
  repo.run('update-ref', roundGrantRef, 'HEAD');
  blocked(await plan());
});
