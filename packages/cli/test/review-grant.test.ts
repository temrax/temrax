import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoundBudget, RoundWork } from '@temrax/review';
import { matchesGrant, permissionFor } from '../src/review-grant.ts';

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
