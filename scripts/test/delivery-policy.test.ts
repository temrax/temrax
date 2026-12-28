// One row per condition of a submission: with all of them good it is submitted, with exactly one
// bad it is not, and the decision names that reason and whose it is.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { EventBody, Handoff } from '../delivery-controller/model.ts';
import { LIMITS } from '../delivery-controller/night.ts';
import { decide, reduce } from '../delivery-controller/policy.ts';
import {
  BASE,
  decisionsAfter,
  evidence,
  GOOD,
  HANDOFF,
  HEAD,
  identified,
  LANDED,
  OLD_HEAD,
  pull,
  reasonsIn,
  ROWS,
  withoutRun,
} from './support/delivery-conditions.ts';

test('with every condition good the records are published first', () => {
  assert.deepEqual(decisionsAfter({}), [
    {
      kind: 'submit',
      target: '7:refs/heads/main',
      attempt: '10-1',
      pullRequest: 10,
      effect: 'publish_records',
      head: HEAD,
      base: BASE,
    },
  ]);
});

for (const [reasons, change, later] of ROWS)
  test(`not submitted: ${reasons}${later ? ' (by a later event)' : ''}`, () => {
    const decisions = decisionsAfter(change, later);
    assert.ok(!decisions.some(({ kind }) => kind === 'submit'));
    assert.equal(reasonsIn(decisions), reasons);
  });

test('an answer that could not be read is forgotten once the same run is read again', () => {
  const again = decisionsAfter({}, [withoutRun('unreadable'), evidence('ci', HEAD)]);
  assert.deepEqual(
    again.map(({ kind }) => kind),
    ['submit'],
  );
});

test('an entry of ours that landed with another head stops the target and counts nothing', () => {
  const effect = { effect: 'enqueue', attempt: '10-1' } as const;
  const later: EventBody[] = [
    { type: 'intent', ...effect, base: BASE },
    { type: 'result', ...effect, outcome: 'present' },
    pull({ state: 'merged', head: OLD_HEAD, landed: LANDED }),
  ];
  const decisions = decisionsAfter({}, later);
  assert.deepEqual(decisions, [
    {
      kind: 'hold',
      target: '7:refs/heads/main',
      missing: [{ reason: 'foreign_landing', detail: '#10', owner: 'repository_owner' }],
    },
    {
      kind: 'returned',
      target: '7:refs/heads/main',
      attempt: '10-1',
      pullRequest: 10,
      packageOwner: 'worker-1',
      reason: 'landed_with_another_head',
    },
  ]);
});

test('authorised priority goes first, then satisfied dependencies, then the order of handoffs', () => {
  const handoffs: Partial<Handoff>[] = [
    { pullRequest: 11, dependencies: [8] },
    { pullRequest: 12 },
    { pullRequest: 13 },
    { pullRequest: 14, priority: { value: 1, authorisedBy: 'architect-1' } },
    // Nobody gave this session a role, so its claim counts as none.
    { pullRequest: 15, priority: { value: 9, authorisedBy: 'architect-2' } },
  ];
  const bodies = handoffs.flatMap((changed): EventBody[] => {
    const { pullRequest = 0 } = changed;
    const checks = (['ci', 'queue_gate', 'review'] as const).map((fact): EventBody => {
      const about = { fact, pullRequest, subject: HEAD, run: 5, attempt: 1 };
      return { type: 'evidence', evidence: { ...about, result: 'green' } };
    });
    const attempt = `${pullRequest}-1`;
    const handoff = { ...HANDOFF, dependencies: [], ...changed, attempt };
    return [{ type: 'handoff', handoff }, pull({ pullRequest }), ...checks];
  });
  const granted: EventBody[] = [
    { type: 'limits', commit: BASE, limits: LIMITS },
    { type: 'session_authorised', session: 'architect-1', role: 'architect', by: 'owner' },
  ];
  // Three places in preparation, taken by those that lack only the work of a machine.
  assert.deepEqual(
    decide(reduce(identified([...bodies, GOOD.tip, ...granted]))).flatMap((decision) =>
      decision.kind === 'wait' ? [`${decision.pullRequest} ${decision.stock}`] : [],
    ),
    [
      '14 in_preparation',
      '12 in_preparation',
      '13 in_preparation',
      '15 handed_over',
      '11 handed_over',
    ],
  );
});
