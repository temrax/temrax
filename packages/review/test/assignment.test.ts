// The case pairs of the review assignment (claim 6; REQ-REVIEW-001 to -004, -014): each refusal
// with its structured reason, and the permitted twin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedItems } from '@temrax/router';
import { assignReview } from '../src/index.ts';
import type {
  Assigned,
  Assignment,
  AssignmentInput,
  BlockCode,
  DeclaredAuthor,
} from '../src/index.ts';
import {
  author,
  base,
  candidate,
  claudeAuthor,
  coAuthor,
  configOf,
  inputOf,
  otherCandidate,
  otherView,
  view,
  writer,
} from './support/world.ts';

function assertBlocked(result: Assignment, code: BlockCode): Record<string, unknown> {
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.equal(result.reason.code, code);
  return result.reason.detail as Record<string, unknown>;
}

function assertAssigned(result: Assignment): Assigned {
  assert.equal(result.status, 'assigned', JSON.stringify(result));
  return result;
}

const eligibleOf = (result: Assignment) =>
  assertAssigned(result).eligible.map((entry) => [entry.profile.id, entry.disclosure]);

const firstReviewRole = (list: readonly string[], familyMode?: 'single-family') =>
  configOf({ assignments: { review: list }, policies: { review: 'other-family' }, familyMode });

test('a reviewer from an author family is blocked; one from another family is assigned', () => {
  const detail = assertBlocked(
    assignReview(inputOf(), firstReviewRole(['opus'])),
    'no_eligible_profile',
  );
  assert.deepEqual(detail.skipped, [{ profile: 'opus', cause: 'family_shared' }]);
  assert.deepEqual(eligibleOf(assignReview(inputOf(), firstReviewRole(['opus', 'sol']))), [
    ['sol', null],
  ]);
});

test('a co-author or writer from the reviewer family blocks it like an author', () => {
  const config = firstReviewRole(['sol']);
  for (const extra of [coAuthor('gpt', 'gpt-6.2-astra'), writer('gpt', 'gpt-6.1-sol')]) {
    const entries = [claudeAuthor, extra];
    assertBlocked(
      assignReview(inputOf({ authors: { candidate, entries } }), config),
      'no_eligible_profile',
    );
  }
  const twin = [claudeAuthor, coAuthor('claude', 'claude-fable-5-2')];
  assert.deepEqual(
    eligibleOf(assignReview(inputOf({ authors: { candidate, entries: twin } }), config)),
    [['sol', null]],
  );
});

test('a second review skips the first review model while its list has another one', () => {
  const config = configOf({
    assignments: { second: ['opus', 'fable'] },
    policies: { second: 'other-model' },
  });
  const input = inputOf({
    role: 'second',
    firstReview: { family: 'claude', model: 'claude-opus-5-5' },
  });
  // Another model in the list: the first review's model skips, the author's family is allowed.
  assert.deepEqual(eligibleOf(assignReview(input, config)), [['fable', null]]);
});

test('a second review whose list holds only the first review model takes it', () => {
  const config = configOf({
    assignments: { second: ['sol', 'sol-high'] },
    policies: { second: 'other-model' },
  });
  const firstReview = { family: 'gpt', model: 'gpt-6.1-sol' };
  assert.deepEqual(eligibleOf(assignReview(inputOf({ role: 'second', firstReview }), config)), [
    ['sol', null],
    ['sol-high', null],
  ]);
  assertBlocked(assignReview(inputOf({ role: 'second' }), config), 'first_review_missing');
  assertBlocked(
    assignReview(inputOf({ role: 'second', firstReview: null }), config),
    'first_review_missing',
  );
});

test('a same-family reviewer is blocked unless the single-family mode is set explicitly', () => {
  assertBlocked(assignReview(inputOf(), firstReviewRole(['fable'])), 'no_eligible_profile');
  const marked = assignReview(inputOf(), firstReviewRole(['fable'], 'single-family'));
  assert.deepEqual(eligibleOf(marked), [['fable', 'same-family-review']]);
  assert.equal(assertAssigned(marked).familyMode, 'single-family');
});

test('the single-family mode never admits a model an author used, at any effort', () => {
  const detail = assertBlocked(
    assignReview(inputOf(), firstReviewRole(['opus'], 'single-family')),
    'no_eligible_profile',
  );
  assert.deepEqual(detail.skipped, [{ profile: 'opus', cause: 'model_shared' }]);
  const solAuthor = { candidate, entries: [author('gpt', 'gpt-6.1-sol')] };
  assertBlocked(
    assignReview(inputOf({ authors: solAuthor }), firstReviewRole(['sol-high'], 'single-family')),
    'no_eligible_profile',
  );
  assert.deepEqual(
    eligibleOf(
      assignReview(inputOf({ authors: solAuthor }), firstReviewRole(['astra'], 'single-family')),
    ),
    [['astra', 'same-family-review']],
  );
});

test('the single-family mode ranks other families first and marks only same-family entries', () => {
  assert.deepEqual(
    eligibleOf(assignReview(inputOf(), firstReviewRole(['fable', 'sol'], 'single-family'))),
    [
      ['sol', null],
      ['fable', 'same-family-review'],
    ],
  );
  assert.deepEqual(eligibleOf(assignReview(inputOf(), firstReviewRole(['fable', 'sol']))), [
    ['sol', null],
  ]);
});

test('with mixed author families the single-family mode admits no family of an author', () => {
  const entries = [claudeAuthor, coAuthor('gpt', 'gpt-6.1-sol')];
  const detail = assertBlocked(
    assignReview(
      inputOf({ authors: { candidate, entries } }),
      firstReviewRole(['fable', 'astra'], 'single-family'),
    ),
    'no_eligible_profile',
  );
  assert.deepEqual(detail.skipped, [
    { profile: 'fable', cause: 'family_shared' },
    { profile: 'astra', cause: 'family_shared' },
  ]);
});

test('image, QA and harness roles under the policy any take every entry', () => {
  const config = configOf({ assignments: { image: ['opus', 'sol'] }, policies: { image: 'any' } });
  assert.deepEqual(eligibleOf(assignReview(inputOf({ role: 'image' }), config)), [
    ['opus', null],
    ['sol', null],
  ]);
});

test('a role without a family policy is blocked, even when an override lists its profiles', () => {
  const config = configOf({
    assignments: { review: ['sol'] },
    policies: {},
    override: { review: ['sol'] },
  });
  assertBlocked(assignReview(inputOf(), config), 'role_without_policy');
  assertBlocked(
    assignReview(inputOf(), configOf({ policies: { review: 'other-family' } })),
    'role_unassigned',
  );
});

test('an override that lists only ineligible profiles is blocked; an eligible one is assigned', () => {
  const project = { assignments: { review: ['sol'] }, policies: { review: 'other-family' } };
  assertBlocked(
    assignReview(inputOf(), configOf({ ...project, override: { review: ['opus', 'fable'] } })),
    'no_eligible_profile',
  );
  assert.deepEqual(
    eligibleOf(assignReview(inputOf(), configOf({ ...project, override: { review: ['astra'] } }))),
    [['astra', null]],
  );
});

test('an omitted author is blocked; the declared author is assigned', () => {
  const config = firstReviewRole(['sol']);
  const withoutAuthor = { candidate, entries: [coAuthor('claude', 'claude-opus-5-5')] };
  assertBlocked(assignReview(inputOf({ authors: withoutAuthor }), config), 'author_missing');
  assertBlocked(
    assignReview(inputOf({ authors: { candidate, entries: [] } }), config),
    'invalid_input',
  );
  assertAssigned(assignReview(inputOf(), config));
});

test('an author of an unknown family, or a known model under another family, is blocked', () => {
  const config = firstReviewRole(['sol']);
  const misspelt = assertBlocked(
    assignReview(
      inputOf({ authors: { candidate, entries: [author('anthropic', 'claude-sonnet-5-5')] } }),
      config,
    ),
    'author_unknown',
  );
  assert.equal(misspelt.family, 'anthropic');
  assert.match(String(misspelt.remedy), /models/u);
  const mislabelled = assertBlocked(
    assignReview(
      inputOf({ authors: { candidate, entries: [author('gpt', 'claude-opus-5-5')] } }),
      config,
    ),
    'author_unknown',
  );
  assert.equal(mislabelled.model, 'claude-opus-5-5');
  // A model no profile has, under a known family, is a declared author like any other.
  assertAssigned(
    assignReview(
      inputOf({ authors: { candidate, entries: [author('claude', 'claude-sonnet-5-5')] } }),
      config,
    ),
  );
});

test('an author set declared for another candidate is blocked', () => {
  assertBlocked(
    assignReview(
      inputOf({ authors: { candidate: otherCandidate, entries: [claudeAuthor] } }),
      firstReviewRole(['sol']),
    ),
    'authors_unbound',
  );
});

test('the review may narrow the router view and never widen it', () => {
  const config = firstReviewRole(['sol']);
  const narrowed = assertAssigned(assignReview(inputOf({ scope: ['candidate:new.ts'] }), config));
  assert.deepEqual(narrowed.required, ['candidate:new.ts']);
  const detail = assertBlocked(
    assignReview(inputOf({ scope: ['candidate:new.ts', 'candidate:elsewhere.ts'] }), config),
    'view_widened',
  );
  assert.deepEqual(detail.items, ['candidate:elsewhere.ts']);
  assertBlocked(assignReview(inputOf({ view: otherView }), config), 'view_mismatch');
  assertBlocked(assignReview(inputOf({ view: { ...view } }), config), 'view_unbound');
});

test('an assignment carries the binding parts the verdict record takes', () => {
  const entries = [coAuthor('claude', 'claude-fable-5-2'), claudeAuthor, claudeAuthor];
  const assigned = assertAssigned(
    assignReview(inputOf({ authors: { candidate, entries } }), firstReviewRole(['sol'])),
  );
  assert.deepEqual(assigned.authors, [claudeAuthor, coAuthor('claude', 'claude-fable-5-2')]);
  assert.deepEqual(assigned.view, { sha256: view.sha256, paths: ['kept.ts', 'new.ts', 'old.ts'] });
  assert.deepEqual(assigned.required, changedItems(view));
  assert.equal(assigned.base, base);
  assert.equal(assigned.policy, 'other-family');
  assert.equal(assigned.familyMode, 'cross-family');
});

test('a configuration before version 5 and malformed inputs are blocked first', () => {
  assertBlocked(
    assignReview(inputOf(), configOf({ version: 4, assignments: { review: ['sol'] } })),
    'review_unconfigured',
  );
  const config = firstReviewRole(['sol']);
  for (const fields of [
    { base: 'HEAD' },
    { candidate: candidate.toUpperCase() },
    { diff: 'not-a-digest' },
    { authors: { candidate, entries: [{ ...claudeAuthor, family: 'Claude' }] } },
    { authors: { candidate, entries: [{ ...claudeAuthor, kind: 'reviewer' as 'author' }] } },
    { authors: { candidate, entries: Array.from({ length: 65 }, () => claudeAuthor) } },
    { scope: [42 as unknown as string] },
  ])
    assertBlocked(assignReview(inputOf(fields), config), 'invalid_input');
  // The policy is checked before any other input.
  assertBlocked(
    assignReview(inputOf({ role: 'unknown', base: 'HEAD' }), config),
    'role_without_policy',
  );
});

test('a hole in the author list or the scope is a malformed input, never a throw', () => {
  const config = firstReviewRole(['sol']);
  const entries = [claudeAuthor];
  entries.length = 2;
  assertBlocked(
    assignReview(inputOf({ authors: { candidate, entries } }), config),
    'invalid_input',
  );
  const scope = ['candidate:new.ts'];
  scope.length = 2;
  assertBlocked(assignReview(inputOf({ scope }), config), 'invalid_input');
});

// A list whose own iterator hides an element, or is no function at all.
function withIterator<T>(list: T[], iterator: unknown): T[] {
  Object.defineProperty(list, Symbol.iterator, { value: iterator });
  return list;
}

test('a list is read by index, never through an iterator the caller set', () => {
  const config = firstReviewRole(['sol']);
  const hiding = withIterator([claudeAuthor, null as unknown as DeclaredAuthor], function* () {
    yield claudeAuthor;
  });
  assertBlocked(
    assignReview(inputOf({ authors: { candidate, entries: hiding } }), config),
    'invalid_input',
  );
  const broken = withIterator([claudeAuthor], 1);
  assertAssigned(assignReview(inputOf({ authors: { candidate, entries: broken } }), config));
  const scope = withIterator(['candidate:new.ts', 7 as unknown as string], function* () {
    yield 'candidate:new.ts';
  });
  assertBlocked(assignReview(inputOf({ scope }), config), 'invalid_input');
});

test('an input that is no object has no role and is blocked, never a throw', () => {
  const config = firstReviewRole(['sol']);
  for (const input of [null, undefined, 'review', 42])
    assertBlocked(assignReview(input as unknown as AssignmentInput, config), 'role_without_policy');
});

test('each field of the input is read once, so a later read cannot change the answer', () => {
  const reads = new Map<string, number>();
  const counted = <T extends object>(target: T, prefix: string): T =>
    new Proxy(target, {
      get(object, key, receiver) {
        if (typeof key === 'string')
          reads.set(`${prefix}${key}`, (reads.get(`${prefix}${key}`) ?? 0) + 1);
        return Reflect.get(object, key, receiver);
      },
    });
  const authors = counted({ candidate, entries: [counted(claudeAuthor, 'author.')] }, 'authors.');
  const input = counted(inputOf({ authors, scope: ['candidate:new.ts'] }), '');
  assertAssigned(assignReview(input, firstReviewRole(['sol'])));
  const repeated = [...reads].filter(([, count]) => count > 1);
  assert.deepEqual(repeated, []);
});

test('a base configuration of version 6 assigns as version 5 does; version 4 is unconfigured', () => {
  const lists = { assignments: { review: ['sol'] } };
  assert.deepEqual(
    assignReview(inputOf(), configOf({ ...lists, version: 6 })),
    assignReview(inputOf(), configOf(lists)),
  );
  assertBlocked(assignReview(inputOf(), configOf({ ...lists, version: 4 })), 'review_unconfigured');
});
