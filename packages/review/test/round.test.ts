// The round plan of one role on one pull request: round 1, no re-roll on an effective record, the
// delta review by the same role after a stale one, the short check and the round limit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { changedItems } from '@temrax/router';
import { planRound, scopeBlock, scopedPrompt } from '../src/index.ts';
import type { NewestRecord } from '../src/index.ts';
import { view } from './support/world.ts';

const DIGEST = 'd'.repeat(64);
const stale = (round: number, paths: string[]): NewestRecord => ({
  round,
  digest: DIGEST,
  validity: { status: 'stale', delta: { paths } },
});
const CHANGED = [...changedItems(view)].sort();

test('without a record the first round reviews every changed item', () => {
  assert.deepEqual(planRound({ newest: null, view, rounds: 2, shortCheck: true }), {
    status: 'review',
    round: 1,
    scope: CHANGED,
    delta: [],
    shortCheck: false,
  });
  assert.deepEqual(CHANGED, [
    'base:kept.ts',
    'base:old.ts',
    'candidate:kept.ts',
    'candidate:new.ts',
  ]);
});

test('an effective newest record runs no job, whatever its round; a stale one opens the next round', () => {
  for (const round of [1, 2, 10])
    assert.deepEqual(
      planRound({
        newest: { round, digest: DIGEST, validity: { status: 'effective' } },
        view,
        rounds: 2,
        shortCheck: true,
      }),
      { status: 'current', round, digest: DIGEST },
    );
  const next = planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true });
  assert.equal(next.status, 'review');
  assert.equal(next.status === 'review' && next.round, 2);
});

test('a round below the last takes the delta and every changed item; the last under short check the delta alone', () => {
  // Round 2 of 3: not the last, so the full changed scope stays.
  assert.deepEqual(planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true }), {
    status: 'review',
    round: 2,
    scope: CHANGED,
    delta: ['new.ts'],
    shortCheck: false,
  });
  // Round 2 of 2 with short check: the delta's view items alone.
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts', 'kept.ts']), view, rounds: 2, shortCheck: true }),
    {
      status: 'review',
      round: 2,
      scope: ['base:kept.ts', 'candidate:kept.ts', 'candidate:new.ts'],
      delta: ['kept.ts', 'new.ts'],
      shortCheck: true,
    },
  );
  // Its twin without short check: delta and every changed item.
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts']), view, rounds: 2, shortCheck: false }),
    {
      status: 'review',
      round: 2,
      scope: CHANGED,
      delta: ['new.ts'],
      shortCheck: false,
    },
  );
});

test('a delta with no path in the view falls back to every changed item', () => {
  assert.deepEqual(
    planRound({ newest: stale(1, ['gone.ts']), view, rounds: 2, shortCheck: true }),
    {
      status: 'review',
      round: 2,
      scope: CHANGED,
      delta: ['gone.ts'],
      shortCheck: false,
    },
  );
  // A delta path in the view on one side only takes that side.
  const plan = planRound({
    newest: stale(1, ['old.ts', 'gone.ts']),
    view,
    rounds: 2,
    shortCheck: true,
  });
  assert.equal(plan.status, 'review');
  assert.deepEqual(plan.scope, ['base:old.ts']);
  const prompt = scopeBlock('review', plan, 2);
  assert.match(prompt, /- old\.ts\n/u);
  assert.doesNotMatch(prompt, /gone\.ts/u);
});

test('a round above the limit is rounds_exhausted without a job; the last round itself still runs', () => {
  assert.deepEqual(planRound({ newest: stale(2, ['new.ts']), view, rounds: 2, shortCheck: true }), {
    status: 'blocked',
    reason: { code: 'rounds_exhausted', detail: { rounds: 2, round: 3 } },
  });
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts']), view, rounds: 1, shortCheck: false }),
    {
      status: 'blocked',
      reason: { code: 'rounds_exhausted', detail: { rounds: 1, round: 2 } },
    },
  );
  assert.equal(
    planRound({ newest: stale(9, ['new.ts']), view, rounds: 10, shortCheck: true }).status,
    'review',
  );
});

test('the scope block names role, round, limit, delta and scope, and follows the caller prompt', () => {
  const plan = planRound({ newest: stale(1, ['new.ts']), view, rounds: 2, shortCheck: true });
  assert.equal(plan.status, 'review');
  if (plan.status !== 'review') return;
  const block = scopeBlock('review-of-claude', plan, 2);
  assert.equal(
    block,
    [
      '## Review scope',
      '',
      'Role: review-of-claude. Round 2 of 2. This is a short check: review only the fixes since round 1.',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      'Required items of the view:',
      '- candidate:new.ts',
      '',
    ].join('\n'),
  );
  assert.equal(scopedPrompt('Review it.', block), `Review it.\n\n${block}`);
  assert.equal(scopedPrompt('Review it.\n', block), `Review it.\n\n${block}`);
  const first = planRound({ newest: null, view, rounds: 2, shortCheck: true });
  if (first.status !== 'review') throw new Error('unreachable');
  assert.match(
    scopeBlock('r', first, 2),
    /^## Review scope\n\nRole: r\. Round 1 of 2\. This is the first review of the change\.\n\nRequired items/u,
  );
  const middle = planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true });
  if (middle.status !== 'review') throw new Error('unreachable');
  assert.match(scopeBlock('r', middle, 3), /review the change again, at least the delta\./u);
});
