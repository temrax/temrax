// When a verdict still counts (REQ-REVIEW-006): unchanged head and view and no base change to a file
// of the view; otherwise stale, with the delta the same role reviews. Each case with its twin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Verdict } from '@temrax/schema/governance';
import { verdictValidity } from '../src/index.ts';
import type { CurrentReview } from '../src/index.ts';

const verdict: Verdict = JSON.parse(
  readFileSync(
    new URL('../../schema/test/fixtures/governance-v1/verdict.json', import.meta.url),
    'utf8',
  ),
);
const { binding } = verdict;
const role = binding.assignment.role;
const alpha = 'packages/toy/src/alpha.ts';
const beta = 'packages/toy/src/beta.ts';
const alphaTest = 'packages/toy/test/alpha.test.ts';

/** The pull request as the verdict saw it. */
const unchanged: CurrentReview = {
  head: binding.head,
  base: binding.base,
  view: { sha256: binding.view.sha256, paths: [...binding.view.paths] },
  baseChanges: [],
  headChanges: [],
};
const now = (fields: Partial<CurrentReview>): CurrentReview => ({ ...unchanged, ...fields });
const otherHead = '8'.repeat(40);
const otherBase = '9'.repeat(40);
const otherView = 'a'.repeat(64);

test('an unchanged pull request keeps the verdict effective', () => {
  assert.deepEqual(verdictValidity(verdict, unchanged), { status: 'effective' });
});

test('the candidate changed after the verdict: stale, the same role reviews what changed', () => {
  assert.deepEqual(verdictValidity(verdict, now({ head: otherHead, headChanges: [beta, alpha] })), {
    status: 'stale',
    reasons: [{ code: 'head_changed', paths: [alpha, beta] }],
    delta: { role, paths: [alpha, beta] },
  });
  // A head that moved without a file change still needs a verdict bound to it.
  assert.deepEqual(verdictValidity(verdict, now({ head: otherHead })), {
    status: 'stale',
    reasons: [{ code: 'head_changed', paths: [] }],
    delta: { role, paths: [] },
  });
  // Head changes reported for an unchanged head decide nothing.
  assert.deepEqual(verdictValidity(verdict, now({ headChanges: [alpha] })), {
    status: 'effective',
  });
});

test('a base move inside the view is stale; a base move outside the view stays effective', () => {
  assert.deepEqual(
    verdictValidity(
      verdict,
      now({ base: otherBase, baseChanges: ['packages/toy/src/gamma.ts', beta, '.env'] }),
    ),
    {
      status: 'stale',
      reasons: [{ code: 'base_moved_in_view', paths: [beta] }],
      delta: { role, paths: [beta] },
    },
  );
  // A file the move adds, a withheld item and an untouched base: outside the view.
  assert.deepEqual(
    verdictValidity(
      verdict,
      now({ base: otherBase, baseChanges: ['.env', 'packages/toy/src/gamma.ts'] }),
    ),
    { status: 'effective' },
  );
  assert.deepEqual(verdictValidity(verdict, now({ base: otherBase })), { status: 'effective' });
  // Base changes reported for an unchanged base decide nothing.
  assert.deepEqual(verdictValidity(verdict, now({ baseChanges: [alpha] })), {
    status: 'effective',
  });
});

test('a view change is stale with the paths only one view holds, or the whole view', () => {
  const gamma = 'packages/toy/src/gamma.ts';
  assert.deepEqual(
    verdictValidity(
      verdict,
      now({ view: { sha256: otherView, paths: [alpha, alphaTest, gamma] } }),
    ),
    {
      status: 'stale',
      reasons: [{ code: 'view_changed', paths: [beta, gamma] }],
      delta: { role, paths: [beta, gamma] },
    },
  );
  // The same paths under another hash: only content or omissions changed.
  assert.deepEqual(
    verdictValidity(verdict, now({ view: { sha256: otherView, paths: binding.view.paths } })),
    {
      status: 'stale',
      reasons: [{ code: 'view_changed', paths: [alpha, beta, alphaTest] }],
      delta: { role, paths: [alpha, beta, alphaTest] },
    },
  );
  // Even with the same hash the rebuilt path list must match the record.
  assert.deepEqual(
    verdictValidity(verdict, now({ view: { sha256: binding.view.sha256, paths: [alpha] } })),
    {
      status: 'stale',
      reasons: [{ code: 'view_changed', paths: [beta, alphaTest] }],
      delta: { role, paths: [beta, alphaTest] },
    },
  );
});

test('every reason counts, in the order head, view, base; the delta is their sorted union', () => {
  assert.deepEqual(
    verdictValidity(verdict, {
      head: otherHead,
      base: otherBase,
      view: { sha256: otherView, paths: [alpha, beta] },
      baseChanges: [alpha],
      headChanges: ['packages/toy/src/delta.ts', alpha],
    }),
    {
      status: 'stale',
      reasons: [
        { code: 'head_changed', paths: [alpha, 'packages/toy/src/delta.ts'] },
        { code: 'view_changed', paths: [alphaTest] },
        { code: 'base_moved_in_view', paths: [alpha] },
      ],
      delta: { role, paths: [alpha, 'packages/toy/src/delta.ts', alphaTest] },
    },
  );
});
