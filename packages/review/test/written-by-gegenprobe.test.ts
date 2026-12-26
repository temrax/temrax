// Counter-test of `review.writtenBy`: who reviews whose work. Generated tables of author sets,
// entries, policies and family modes run `assignReview` and `eligibleUse` against an oracle that
// was written from the acceptance text alone. A second table holds the configurations the reader
// must refuse, each beside an accepted twin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { assignReview, eligibleUse } from '../src/index.ts';
import type { DeclaredAuthor, RecordedUse } from '../src/index.ts';
import type { FamilyMode } from './support/assignment-oracle.ts';
import { author, candidate, coAuthor, inputOf, writer } from './support/world.ts';
import { chosenList, expectReview, isSameList, outcomesOf } from './support/written-by-oracle.ts';
import type { ReviewFacts, WrittenByFacts } from './support/written-by-oracle.ts';

const ROLE = 'review';
const OTHER_ROLE = 'second';

const profile = (id: string, family: string, model: string, effort = 'high') => ({
  ...{ id, provider: `prov-${family}`, family, model, effort },
});
const PROFILES = [
  profile('p-a1', 'alpha', 'alpha-1'),
  // The same model at another effort counts as the same model.
  profile('p-a1x', 'alpha', 'alpha-1', 'low'),
  profile('p-a2', 'alpha', 'alpha-2'),
  profile('p-b1', 'beta', 'beta-1'),
  profile('p-b2', 'beta', 'beta-2'),
  profile('p-b3', 'beta', 'beta-3'),
  profile('p-g1', 'gamma', 'gamma-1'),
  profile('p-g2', 'gamma', 'gamma-2'),
];

const family = (name: string, ...profiles: string[]): WrittenByFacts => ({
  ...{ role: ROLE, family: name, profiles },
});
const model = (name: string, ...profiles: string[]): WrittenByFacts => ({
  ...{ role: ROLE, model: name, profiles },
});
const forOtherRole = (entry: WrittenByFacts): WrittenByFacts => ({ ...entry, role: OTHER_ROLE });

const alpha1 = author('alpha', 'alpha-1');
const beta1 = author('beta', 'beta-1');
const gamma1 = author('gamma', 'gamma-1');

const AUTHOR_SETS: Readonly<Record<string, readonly DeclaredAuthor[]>> = {
  'one author': [alpha1],
  'one author, another model of the family': [author('alpha', 'alpha-2')],
  'one author of a model without a profile': [author('alpha', 'alpha-9')],
  'a model that differs in case only': [author('alpha', 'Alpha-1')],
  'a model whose name only begins like it': [author('alpha', 'alpha-10')],
  'a model named like another family': [author('alpha', 'beta')],
  'a model named like a property of every object': [author('alpha', 'constructor')],
  'one author of the family few entries name': [gamma1],
  'two models of one family': [alpha1, author('alpha', 'alpha-2')],
  'two models of one family, turned round': [author('alpha', 'alpha-2'), alpha1],
  'two families': [alpha1, beta1],
  'two families, turned round': [beta1, alpha1],
  'three families': [beta1, gamma1, author('alpha', 'alpha-2')],
  duplicates: [alpha1, alpha1, coAuthor('alpha', 'alpha-1'), alpha1],
  'a co-author of another family': [alpha1, coAuthor('beta', 'beta-1')],
  'a writer of another family first': [writer('beta', 'beta-2'), alpha1],
  'a co-author with another model of the family': [author('alpha', 'alpha-2'), alpha1].map(
    (entry, index) => (index === 1 ? coAuthor(entry.family, entry.model) : entry),
  ),
  'co-author and writer only': [coAuthor('alpha', 'alpha-1'), writer('alpha', 'alpha-2')],
  'a co-author and a writer of another family': [
    alpha1,
    coAuthor('beta', 'beta-1'),
    writer('beta', 'beta-2'),
  ],
  'an unknown family': [alpha1, author('alpah', 'alpha-9')],
  'a model under the wrong family': [author('beta', 'alpha-1')],
};

const RING = [family('alpha', 'p-b1'), family('beta', 'p-g1'), family('gamma', 'p-a1')];
const ENTRY_SETS: Readonly<
  Record<string, (general: readonly string[]) => readonly WrittenByFacts[]>
> = {
  none: () => [],
  'family only': () => [family('alpha', 'p-g1', 'p-b2')],
  'model only': () => [model('alpha-1', 'p-b2', 'p-g1')],
  'family, then model': () => [family('alpha', 'p-g1', 'p-b1'), model('alpha-1', 'p-b2')],
  'model, then family': () => [model('alpha-1', 'p-b2'), family('alpha', 'p-g1', 'p-b1')],
  'two models and their family': () => [
    model('alpha-2', 'p-g2', 'p-b1'),
    family('alpha', 'p-b3'),
    model('alpha-1', 'p-g2', 'p-b1'),
  ],
  'another role only': () => RING.map(forOtherRole),
  'another role and this one': () => [
    forOtherRole(model('alpha-1', 'p-b3')),
    forOtherRole(family('alpha', 'p-b3')),
    family('alpha', 'p-g2'),
  ],
  'two families with the same list': () => [
    family('alpha', 'p-g1', 'p-b2', 'p-a2'),
    family('beta', 'p-g1', 'p-b2', 'p-a2'),
  ],
  'two families, the same profiles in another order': () => [
    family('alpha', 'p-g2', 'p-g1'),
    family('beta', 'p-g1', 'p-g2'),
  ],
  'a list that begins like the other one': () => [
    family('alpha', 'p-g2'),
    family('beta', 'p-g2', 'p-g1'),
  ],
  'equal to the general list': (general) => [family('alpha', ...general)],
  'the general list turned round': (general) => [family('alpha', ...general.toReversed())],
  'only the family of the author': () => [family('alpha', 'p-a1x', 'p-a2')],
  'only the model of the author': () => [model('alpha-1', 'p-a1x', 'p-a1')],
  'only the others of a work': () => [family('beta', 'p-g2'), model('beta-2', 'p-a2')],
  'a ring': () => RING,
};

const GENERAL_LISTS = [
  ['p-b1', 'p-a2', 'p-g1'],
  ['p-a1', 'p-b3'],
];
const FAMILY_MODES: readonly FamilyMode[] = ['cross-family', 'single-family'];
const afterFirst = (name: string, reviewed: string) => ({
  policy: 'other-model' as const,
  firstReview: { family: name, model: reviewed },
});
const POLICIES: readonly Pick<ReviewFacts, 'policy' | 'firstReview'>[] = [
  { policy: 'other-family', firstReview: null },
  { policy: 'other-model', firstReview: null },
  afterFirst('beta', 'beta-1'),
  afterFirst('alpha', 'alpha-1'),
  afterFirst('gamma', 'gamma-1'),
  afterFirst('alpha', 'alpha-9'),
  { policy: 'any', firstReview: null },
];

interface Case extends ReviewFacts {
  readonly label: string;
  readonly authors: readonly DeclaredAuthor[];
}

function casesOver(entrySets: readonly string[], generals = GENERAL_LISTS): Case[] {
  const cases: Case[] = [];
  for (const general of generals)
    for (const entrySet of entrySets)
      for (const familyMode of FAMILY_MODES)
        for (const rule of POLICIES)
          for (const [authorSet, authors] of Object.entries(AUTHOR_SETS)) {
            const first = rule.firstReview?.model ?? 'none';
            const label = `[${general}] ${entrySet} | ${authorSet} | ${rule.policy} ${familyMode} | first ${first}`;
            const lists = { general, writtenBy: ENTRY_SETS[entrySet]!(general) };
            const facts = { role: ROLE, models: PROFILES, familyMode, authors, ...rule, ...lists };
            cases.push({ label, ...facts });
          }
  return cases;
}
const allCases = casesOver(Object.keys(ENTRY_SETS));

const json = JSON.stringify;
const resolved = new Map<string, EffectiveConfig>();

function configFrom(project: object, override?: object): EffectiveConfig {
  const texts = { project: json(project), override: override && json(override) };
  const key = json(texts);
  if (!resolved.has(key)) resolved.set(key, resolveConfig(texts));
  return resolved.get(key)!;
}

const assignmentsOf = (general: readonly string[]) => [
  { role: OTHER_ROLE, profiles: ['p-g2', 'p-a1'] },
  { role: ROLE, profiles: general },
];

type ProjectFacts = Pick<ReviewFacts, 'general' | 'policy' | 'familyMode'> &
  Partial<Pick<ReviewFacts, 'writtenBy'>>;

const projectOf = ({ general, policy, familyMode, writtenBy = [] }: ProjectFacts) => ({
  schemaVersion: 10,
  models: PROFILES,
  router: { assignments: assignmentsOf(general) },
  review: {
    familyPolicy: [
      { role: OTHER_ROLE, policy: 'any' },
      { role: ROLE, policy },
    ],
    familyMode,
    ...(writtenBy.length === 0 ? {} : { writtenBy }),
  },
});
const configOf = (facts: ProjectFacts) => configFrom(projectOf(facts));

const assign = ({ authors, firstReview }: Case, config: EffectiveConfig) =>
  assignReview(inputOf({ authors: { candidate, entries: authors }, firstReview }), config);

function shapeOfAnswer(answer: ReturnType<typeof assignReview>): unknown {
  if (answer.status === 'assigned')
    return { eligible: answer.eligible.map((entry) => [entry.profile.id, entry.disclosure]) };
  const { code, detail } = answer.reason;
  return code === 'no_eligible_profile' ? { code, skipped: detail.skipped } : { code };
}

function shapeOfExpected(facts: ReviewFacts): unknown {
  const expected = expectReview(facts);
  if (expected.status === 'assigned') return { eligible: expected.eligible };
  const { code, skipped } = expected;
  return code === 'no_eligible_profile' ? { code, skipped } : { code };
}

const missOf = (label: string, got: unknown, want: unknown): string[] =>
  isDeepStrictEqual(got, want) ? [] : [`${label}\n  got  ${json(got)}\n  want ${json(want)}`];

function assertNoMiss(misses: readonly string[], compared: number): void {
  assert.ok(compared > 0, 'the table is empty');
  const first = misses.slice(0, 10).join('\n');
  assert.equal(misses.length, 0, `${misses.length} of ${compared} disagree:\n${first}`);
}

test('the table reaches every outcome the acceptance text tells apart', (t) => {
  const counts: Record<string, number> = {
    ...{ author_missing: 0, author_unknown: 0, first_review_missing: 0, no_eligible_profile: 0 },
  };
  for (const c of allCases)
    for (const outcome of outcomesOf(c)) counts[outcome] = (counts[outcome] ?? 0) + 1;
  t.diagnostic(`${allCases.length} cases: ${json(counts)}`);
  assert.equal(Object.keys(counts).length, 15, json(counts));
  for (const [outcome, count] of Object.entries(counts))
    assert.ok(count >= 40, `only ${count} cases reach: ${outcome}`);
});

test('assignReview takes the list the authors choose, and only that list', () => {
  const misses: string[] = [];
  for (const c of allCases) {
    const answer = assign(c, configOf(c));
    misses.push(...missOf(c.label, shapeOfAnswer(answer), shapeOfExpected(c)));
    // Everything after the choice stays: the answer is the one for the chosen list as the general
    // list of a project without the field.
    if (answer.status !== 'assigned') continue;
    const { general, policy, familyMode } = { ...c, general: chosenList(c) };
    const twin = assign(c, configOf({ general, policy, familyMode }));
    misses.push(...missOf(`${c.label}, whole answer`, answer, twin));
  }
  assertNoMiss(misses, allCases.length);
});

test('eligibleUse accepts a stored use exactly when the assignment offers its profile', () => {
  const misses: string[] = [];
  let accepted = 0;
  for (const c of allCases) {
    const expected = expectReview(c);
    const config = configOf(c);
    const authorsChoose = expected.status === 'assigned' || expected.code === 'no_eligible_profile';
    for (const used of PROFILES) {
      const offer =
        expected.status === 'assigned' && expected.eligible.find(([id]) => id === used.id);
      const cause = expected.skipped.find((entry) => entry.profile === used.id)?.cause;
      const firstReviews = c.firstReview === null ? [] : [c.firstReview];
      const got = eligibleUse({ role: ROLE, authors: c.authors, used, firstReviews }, config);
      const want = offer
        ? { status: 'eligible', disclosure: offer[1] }
        : { status: 'ineligible', cause: cause ?? 'profile_unlisted' };
      if (offer) accepted += 1;
      // Without a choice the text gives no order of the causes, only the refusal.
      const compared = authorsChoose
        ? missOf(`${c.label} | used ${used.id}`, got, want)
        : missOf(`${c.label} | used ${used.id}`, got.status, want.status);
      misses.push(...compared);
    }
  }
  assert.ok(accepted >= 1000, `only ${accepted} uses are eligible`);
  assertNoMiss(misses, allCases.length * PROFILES.length);
});

test('entries of another role leave every answer as it is without the field', () => {
  const cases = casesOver(['another role only']);
  const misses: string[] = [];
  for (const c of cases) {
    const [config, without] = [configOf(c), configOf({ ...c, writtenBy: [] })];
    const got = assign(c, config);
    const want = assign(c, without);
    misses.push(
      ...missOf(c.label, got, want),
      ...missOf(`${c.label}, text`, json(got), json(want)),
    );
    // The same for a stored verdict, the cause of a refusal included.
    const firstReviews = c.firstReview === null ? [] : [c.firstReview];
    for (const used of PROFILES) {
      const use = { role: ROLE, authors: c.authors, used, firstReviews };
      const what = `${c.label} | stored ${used.id}`;
      misses.push(...missOf(what, eligibleUse(use, config), eligibleUse(use, without)));
    }
  }
  assertNoMiss(misses, cases.length);
});

test('a per-run override replaces the general list and no entry', () => {
  const overriding = ['p-g2', 'p-b2', 'p-a1'];
  const override = { schemaVersion: 10, router: { assignments: assignmentsOf(overriding) } };
  const misses: string[] = [];
  let kept = 0;
  let replaced = 0;
  for (const c of allCases) {
    const facts = { ...c, general: overriding };
    if (isSameList(chosenList(facts), chosenList(c))) kept += 1;
    else replaced += 1;
    const answer = assign(c, configFrom(projectOf(c), override));
    misses.push(...missOf(c.label, shapeOfAnswer(answer), shapeOfExpected(facts)));
  }
  assert.ok(kept >= 1000 && replaced >= 1000, `kept ${kept}, replaced ${replaced}`);
  assertNoMiss(misses, allCases.length);
});

test('the whole example of the order chooses the reviewers it names', () => {
  const project = {
    ...projectOf({ general: ['p-g2'], policy: 'other-family', familyMode: 'cross-family' }),
    review: {
      familyPolicy: [
        { role: ROLE, policy: 'other-family' },
        { role: OTHER_ROLE, policy: 'other-model' },
      ],
      writtenBy: [
        family('alpha', 'p-b2', 'p-g1'),
        model('beta-1', 'p-a1', 'p-g1'),
        family('beta', 'p-a1', 'p-a2', 'p-g1'),
        family('gamma', 'p-a1', 'p-a2', 'p-g1'),
        forOtherRole(family('alpha', 'p-a1', 'p-b2', 'p-b3')),
        forOtherRole(family('beta', 'p-b2', 'p-a1', 'p-b3')),
        forOtherRole(family('gamma', 'p-b2', 'p-a1', 'p-b3')),
      ],
    },
  };
  // Written by, reviewers, model of the first review, second reviewers.
  for (const [work, first, firstModel, then] of [
    [alpha1, ['p-b2', 'p-g1'], ['beta', 'beta-2'], ['p-a1', 'p-b3']],
    [alpha1, ['p-b2', 'p-g1'], ['gamma', 'gamma-1'], ['p-a1', 'p-b2', 'p-b3']],
    [beta1, ['p-a1', 'p-g1'], ['alpha', 'alpha-1'], ['p-b2', 'p-b3']],
    [author('beta', 'beta-2'), ['p-a1', 'p-a2', 'p-g1'], ['alpha', 'alpha-1'], ['p-b2', 'p-b3']],
    [beta1, ['p-a1', 'p-g1'], ['alpha', 'alpha-2'], ['p-b2', 'p-a1', 'p-b3']],
    [gamma1, ['p-a1', 'p-a2'], ['alpha', 'alpha-2'], ['p-b2', 'p-a1', 'p-b3']],
    [gamma1, ['p-a1', 'p-a2'], ['alpha', 'alpha-1'], ['p-b2', 'p-b3']],
  ] as const) {
    const authors = { candidate, entries: [work] };
    const firstReview = { family: firstModel[0], model: firstModel[1] };
    const reviewers = (role: string) =>
      shapeOfAnswer(assignReview(inputOf({ role, authors, firstReview }), configFrom(project)));
    const unmarked = (ids: readonly string[]) => ({ eligible: ids.map((id) => [id, null]) });
    assert.deepEqual(reviewers(ROLE), unmarked(first), work.model);
    assert.deepEqual(reviewers(OTHER_ROLE), unmarked(then), work.model);
  }
});

test('a stored verdict follows its own list only', () => {
  const facts = { policy: 'other-family', familyMode: 'cross-family' } as const;
  const own = family('alpha', 'p-b1', 'p-g1');
  const rest = [family('beta', 'p-g1'), model('alpha-2', 'p-g2')];
  const use = (authors: RecordedUse['authors']): RecordedUse => ({
    ...{ role: ROLE, authors, used: PROFILES.find(({ id }) => id === 'p-b1')!, firstReviews: [] },
  });
  const judged = (writtenBy: WrittenByFacts[], general = ['p-g2'], authors = [alpha1]) =>
    eligibleUse(use(authors), configOf({ ...facts, general, writtenBy }));
  const eligible = { status: 'eligible', disclosure: null };
  const unlisted = { status: 'ineligible', cause: 'profile_unlisted' };

  assert.deepEqual(judged([own, ...rest]), eligible);
  for (const others of [
    [],
    [rest[1]!],
    [family('beta', 'p-a1'), model('alpha-2', 'p-b2')],
    [...rest, family('gamma', 'p-a1'), model('beta-1', 'p-a2')],
    [...rest, forOtherRole(family('alpha', 'p-g2')), forOtherRole(model('alpha-1', 'p-g2'))],
  ])
    assert.deepEqual(judged([...others, own]), eligible, json(others));

  // The general list has the profile, and still only the own list decides.
  assert.deepEqual(judged([family('alpha', 'p-g1'), ...rest], ['p-b1']), unlisted);
  assert.deepEqual(judged([own, model('alpha-1', 'p-g1'), ...rest], ['p-b1']), unlisted);
  // Without its entry the work leads to the general list.
  assert.deepEqual(judged(rest), unlisted);
  assert.deepEqual(judged(rest, ['p-b1']), eligible);
  // Two authors that lead to different lists choose the general one.
  const both = [alpha1, author('alpha', 'alpha-2')];
  assert.deepEqual(judged([own, ...rest], ['p-g2'], both), unlisted);
  assert.deepEqual(judged([own, ...rest], ['p-b1'], both), eligible);
});

const PROJECT = projectOf({
  ...{ general: ['p-b1'], policy: 'other-family', familyMode: 'cross-family' },
});
const withEntries = (...writtenBy: object[]) => ({
  ...PROJECT,
  review: { ...PROJECT.review, writtenBy },
});
const refusalOf = (project: object, override?: object): string => {
  try {
    resolveConfig({ project: json(project), override: override && json(override) });
    return 'accepted';
  } catch (error) {
    assert.ok(error instanceof ConfigRefusal, String(error));
    return error.code;
  }
};

const ENTRY = family('alpha', 'p-b1', 'p-g1');
const MODEL_ENTRY = model('alpha-1', 'p-b1', 'p-g1');
const NAMELESS = { role: ROLE, profiles: ['p-b1'] };
type EntryRow = readonly [reason: string, refused: readonly object[], twin: readonly object[]];

const INVALID_ENTRIES: readonly EntryRow[] = [
  ['neither family nor model', [NAMELESS], [{ ...NAMELESS, family: 'alpha' }]],
  ['both family and model', [{ ...ENTRY, model: 'alpha-1' }], [ENTRY, MODEL_ENTRY]],
  [
    'one family twice for a role',
    [ENTRY, family('alpha', 'p-g2')],
    [ENTRY, family('beta', 'p-g2'), forOtherRole(ENTRY)],
  ],
  [
    'one model twice for a role',
    [MODEL_ENTRY, ENTRY, model('alpha-1', 'p-g2')],
    [MODEL_ENTRY, ENTRY, model('alpha-2', 'p-g2'), forOtherRole(MODEL_ENTRY)],
  ],
  [
    'a profile twice in an entry',
    [family('alpha', 'p-b1', 'p-g1', 'p-b1')],
    [family('alpha', 'p-b1', 'p-g1', 'p-b2')],
  ],
  ['no profile', [family('alpha')], [family('alpha', 'p-b1')]],
];
const DANGLING_ENTRIES: readonly EntryRow[] = [
  ['a profile outside models', [family('alpha', 'p-b1', 'p-z1')], [family('alpha', 'p-b1')]],
  ['a family of no profile', [family('delta', 'p-b1')], [family('gamma', 'p-b1')]],
  ['a model of no profile', [model('alpha-9', 'p-b1')], [model('alpha-2', 'p-b1')]],
  ['a model in other letters', [model('Alpha-1', 'p-b1')], [model('alpha-1', 'p-b1')]],
  ['a model named as a family', [family('alpha-1', 'p-b1')], [model('alpha-1', 'p-b1')]],
  ['a family named as a model', [model('alpha', 'p-b1')], [family('alpha', 'p-b1')]],
];

const USED = withEntries(ENTRY);
const needing = (role: string) => ({ required: [{ role, paths: 'repository' }] });
const reviewNeeding = (role: string) => ({ review: { ...USED.review, ...needing(role) } });
const reviewSecondBy = (role: string) => ({
  review: { ...USED.review, ...needing(OTHER_ROLE), second: { role } },
});
const withoutRole = <T extends { role: string }>(list: readonly T[]) =>
  list.filter(({ role }) => role !== ROLE);
const noList = { router: { assignments: withoutRole(PROJECT.router.assignments) } };
const noPolicy = {
  review: { ...USED.review, familyPolicy: withoutRole(PROJECT.review.familyPolicy) },
};
// The sections that differ from the project with the one entry for `ROLE`.
const ROLE_ROWS: readonly (readonly [reason: string, refused: object, twin: object])[] = [
  ['a role without a general list', noList, {}],
  ['a role without a family policy', noPolicy, {}],
  ['a role that writes', { work: { roles: [ROLE] } }, { work: { roles: [OTHER_ROLE] } }],
  [
    'a role that only plans tests',
    { qa: needing(ROLE), ...reviewNeeding(OTHER_ROLE) },
    { qa: needing(ROLE), ...reviewNeeding(ROLE) },
  ],
  [
    'a role that plans tests beside another second review',
    { qa: needing(ROLE), ...reviewSecondBy(OTHER_ROLE) },
    { qa: needing(ROLE), ...reviewSecondBy(ROLE) },
  ],
];

test('the reader refuses an entry outside its form and accepts its twin', () => {
  for (const [reason, refused, twin] of INVALID_ENTRIES) {
    assert.equal(refusalOf(withEntries(...twin)), 'accepted', reason);
    assert.equal(refusalOf(withEntries(...refused)), 'invalid_document', reason);
  }
});

test('the reader refuses an entry that names what the project lacks and accepts its twin', () => {
  for (const [reason, refused, twin] of DANGLING_ENTRIES) {
    assert.equal(refusalOf(withEntries(...twin)), 'accepted', reason);
    assert.equal(refusalOf(withEntries(...refused)), 'invalid_reference', reason);
  }
});

test('the reader refuses an entry for a role that cannot ask who wrote and accepts its twin', () => {
  for (const [reason, refused, twin] of ROLE_ROWS) {
    assert.equal(refusalOf({ ...USED, ...twin }), 'accepted', reason);
    assert.equal(refusalOf({ ...USED, ...refused }), 'invalid_reference', reason);
  }
});

test('versions 1 to 9 refuse the field and read the same project without it', () => {
  for (const schemaVersion of [1, 2, 3, 4]) {
    assert.equal(refusalOf({ schemaVersion }), 'accepted');
    const review = { writtenBy: [ENTRY] };
    assert.equal(refusalOf({ schemaVersion, review }), 'invalid_document');
  }
  for (const schemaVersion of [5, 6, 7, 8, 9]) {
    assert.equal(refusalOf({ ...PROJECT, schemaVersion }), 'accepted');
    assert.equal(refusalOf({ ...USED, schemaVersion }), 'invalid_document');
  }
  assert.equal(refusalOf(USED), 'accepted');
});

test('a per-run override cannot name the entries', () => {
  const router = { assignments: assignmentsOf(['p-g1']) };
  const override = { schemaVersion: 10, router };
  assert.equal(refusalOf(USED, override), 'accepted');
  const review = { writtenBy: [family('alpha', 'p-g2')] };
  assert.equal(refusalOf(USED, { ...override, review }), 'protected_override');
  // Nor can it bring the general list that an entry needs in the project itself.
  assert.equal(refusalOf({ ...USED, ...noList }, override), 'invalid_reference');
});
