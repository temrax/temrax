// The family rule on a recorded use (REQ-GATE-003, claim 6): each ineligible use with its cause,
// and the eligible twin. The rule is the assignment's; the use is judged against the base
// configuration.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eligibleUse } from '../src/index.ts';
import type { RecordedUse, UseEligibility } from '../src/index.ts';
import { author, claudeAuthor, coAuthor, configOf, profiles } from './support/world.ts';

const used = (id: keyof typeof profiles): RecordedUse['used'] => ({ ...profiles[id] });

function useOf(fields: Partial<RecordedUse> = {}): RecordedUse {
  return {
    role: 'review',
    authors: [claudeAuthor],
    used: used('sol'),
    firstReviews: [],
    ...fields,
  };
}

const firstReviewRole = (list: readonly string[], familyMode?: 'single-family') =>
  configOf({ assignments: { review: list }, policies: { review: 'other-family' }, familyMode });

const secondRole = (list: readonly string[]) =>
  configOf({ assignments: { second: list }, policies: { second: 'other-model' } });

const eligible = (disclosure: 'same-family-review' | null = null): UseEligibility => ({
  status: 'eligible',
  disclosure,
});
const ineligible = (cause: string): UseEligibility =>
  ({ status: 'ineligible', cause }) as UseEligibility;

test('a use from an author family is ineligible; one from another family is eligible', () => {
  const config = firstReviewRole(['opus', 'sol']);
  assert.deepEqual(eligibleUse(useOf({ used: used('opus') }), config), ineligible('family_shared'));
  assert.deepEqual(eligibleUse(useOf(), config), eligible());
});

test('a co-author from the reviewer family makes the use ineligible', () => {
  const config = firstReviewRole(['sol']);
  const authors = [claudeAuthor, coAuthor('gpt', 'gpt-6.2-astra')];
  assert.deepEqual(eligibleUse(useOf({ authors }), config), ineligible('family_shared'));
  assert.deepEqual(eligibleUse(useOf({ authors: [claudeAuthor] }), config), eligible());
});

test('a same-family use counts only under the explicit single-family mode, disclosed', () => {
  const list = ['opus', 'fable'];
  const use = useOf({ used: used('fable') });
  assert.deepEqual(eligibleUse(use, firstReviewRole(list)), ineligible('family_shared'));
  assert.deepEqual(
    eligibleUse(use, firstReviewRole(list, 'single-family')),
    eligible('same-family-review'),
  );
  // An author's own model stays ineligible in the mode.
  assert.deepEqual(
    eligibleUse(useOf({ used: used('opus') }), firstReviewRole(list, 'single-family')),
    ineligible('model_shared'),
  );
});

test('a used profile outside the base role list, or named with other fields, is unlisted', () => {
  const config = firstReviewRole(['sol']);
  assert.deepEqual(
    eligibleUse(useOf({ used: used('astra') }), config),
    ineligible('profile_unlisted'),
  );
  const renamed = { ...used('sol'), model: 'gpt-6.2-astra' };
  assert.deepEqual(eligibleUse(useOf({ used: renamed }), config), ineligible('profile_unlisted'));
  const otherFamily = { ...used('sol'), family: 'other' };
  assert.deepEqual(
    eligibleUse(useOf({ used: otherFamily }), config),
    ineligible('profile_unlisted'),
  );
  // The effort is ignored, as in the assignment.
  assert.deepEqual(
    eligibleUse(useOf({ used: { ...used('sol'), effort: 'low' } }), config),
    eligible(),
  );
});

test('an override list does not count: the base list decides', () => {
  const config = configOf({
    assignments: { review: ['sol'] },
    policies: { review: 'other-family' },
    override: { review: ['astra'] },
  });
  // The resolver applies the override, so the list holds astra only; the gate passes a base
  // configuration resolved without one, where the same use is eligible.
  assert.deepEqual(eligibleUse(useOf(), config), ineligible('profile_unlisted'));
  assert.deepEqual(eligibleUse(useOf(), firstReviewRole(['sol'])), eligible());
});

test('a second review is judged against every first review', () => {
  const config = secondRole(['opus', 'fable']);
  const firstOpus = { family: 'claude', model: 'claude-opus-5-5' };
  const firstFable = { family: 'claude', model: 'claude-fable-5-2' };
  const fable = useOf({ role: 'second', used: used('fable') });
  assert.deepEqual(eligibleUse({ ...fable, firstReviews: [firstOpus] }, config), eligible());
  assert.deepEqual(
    eligibleUse({ ...fable, firstReviews: [firstOpus, firstFable] }, config),
    ineligible('first_review_model'),
  );
  assert.deepEqual(
    eligibleUse({ ...fable, firstReviews: [] }, config),
    ineligible('first_review_missing'),
  );
  // When every entry has the first review's model, all are eligible.
  const single = secondRole(['opus']);
  assert.deepEqual(
    eligibleUse(
      { ...useOf({ role: 'second', used: used('opus') }), firstReviews: [firstOpus] },
      single,
    ),
    eligible(),
  );
});

test('the role must have a policy and a list, and the configuration version 5', () => {
  assert.deepEqual(
    eligibleUse(useOf(), configOf({ assignments: { review: ['sol'] } })),
    ineligible('role_without_policy'),
  );
  assert.deepEqual(
    eligibleUse(useOf(), configOf({ policies: { review: 'other-family' } })),
    ineligible('role_unassigned'),
  );
  assert.deepEqual(
    eligibleUse(useOf(), configOf({ assignments: { review: ['sol'] }, version: 4 })),
    ineligible('review_unconfigured'),
  );
  assert.deepEqual(eligibleUse(useOf(), firstReviewRole(['sol'])), eligible());
});

test('the authors must hold an author, and every family and model must be known', () => {
  const config = firstReviewRole(['sol']);
  assert.deepEqual(
    eligibleUse(useOf({ authors: [coAuthor('claude', 'claude-opus-5-5')] }), config),
    ineligible('author_missing'),
  );
  // A misspelt family never passes as another family.
  assert.deepEqual(
    eligibleUse(useOf({ authors: [author('claud', 'claude-opus-5-5')] }), config),
    ineligible('author_unknown'),
  );
  assert.deepEqual(
    eligibleUse(useOf({ authors: [author('claude', 'gpt-6.1-sol')] }), config),
    ineligible('author_unknown'),
  );
  assert.deepEqual(eligibleUse(useOf({ authors: [claudeAuthor] }), config), eligible());
});

test('an any role accepts every listed profile, the authors family included', () => {
  const config = configOf({ assignments: { qa: ['opus'] }, policies: { qa: 'any' } });
  assert.deepEqual(eligibleUse(useOf({ role: 'qa', used: used('opus') }), config), eligible());
});

test('a base configuration of version 6 judges a use as version 5 does; version 4 is unconfigured', () => {
  const lists = { assignments: { review: ['opus', 'sol'] }, policies: { review: 'other-family' } };
  assert.deepEqual(eligibleUse(useOf(), configOf({ ...lists, version: 6 })), eligible());
  assert.deepEqual(eligibleUse(useOf(), configOf(lists)), eligible());
  assert.deepEqual(
    eligibleUse(useOf(), configOf({ ...lists, version: 4 })),
    ineligible('review_unconfigured'),
  );
});
