// Counter-test of the review assignment: generated matrices of author sets, policies, family
// modes, first reviews, role lists, configurations, views, scopes and switch chains run
// `assignReview` and `checkUsedProfile` against an oracle written from
// docs/design/review-assignment.md alone.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { resolveConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { buildView, objectId } from '@temrax/router';
import type { Billing, GitObject, ReviewView, Switch } from '@temrax/router';
import { assignReview, checkUsedProfile } from '../src/index.ts';
import { expectAssignment, expectUse } from './support/assignment-oracle.ts';
import type {
  AssignmentFacts,
  AuthorFacts,
  ConfigFacts,
  EligibleEntry,
  ExpectedAssignment,
  FamilyMode,
  Policy,
  ProfileFacts,
  RoleList,
  ViewFacts,
} from './support/assignment-oracle.ts';

type Input = Parameters<typeof assignReview>[0];
type Assignment = ReturnType<typeof assignReview>;
type Assigned = Parameters<typeof checkUsedProfile>[0];
type Authors = readonly AuthorFacts[];
type ModeChoice = FamilyMode | 'unset';
type FirstReview = { readonly family: string; readonly model: string } | null | 'absent';

// Shared inputs are frozen: a function that changes its input fails instead of skewing later
// cases.
function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) frozen(child);
  }
  return value;
}

// An in-memory Git object store with flat trees: every object lives under the ID Git would give
// it.
type FileSpec = string | { readonly link: string };

function memoryStore(length: 40 | 64) {
  const objects = new Map<string, GitObject>();
  const put = (type: string, bytes: Uint8Array): string => {
    const id = objectId(type, bytes, length);
    objects.set(id, { type, bytes });
    return id;
  };
  const entry = (name: string, spec: FileSpec) => {
    const [mode, text]: [string, string] =
      typeof spec === 'string' ? ['100644', spec] : ['120000', spec.link];
    const id = put('blob', Buffer.from(text));
    return [Buffer.from(`${mode} ${name}`), Buffer.from([0]), Buffer.from(id, 'hex')];
  };
  const tree = (files: Readonly<Record<string, FileSpec>>) => {
    // ASCII names: code-unit order is the byte order Git sorts by.
    const names = Object.keys(files).sort();
    return put('tree', Buffer.concat(names.flatMap((name) => entry(name, files[name]!))));
  };
  const signature = 'Toy <toy@example.invalid> 0 +0000';
  const commitText = (treeId: string) =>
    [`tree ${treeId}`, `author ${signature}`, `committer ${signature}`, '', 'toy', ''].join('\n');
  return {
    read: async (id: string): Promise<GitObject> => {
      const object = objects.get(id);
      if (object === undefined) throw new Error('missing object');
      return object;
    },
    commit: (files: Readonly<Record<string, FileSpec>>): string =>
      put('commit', Buffer.from(commitText(tree(files)))),
  };
}

// The candidate modifies a.ts, adds b.ts, deletes c.ts and adds a link the view withholds.
const COMMON_FILES = { 'readme.md': 'readme\n', 'zeta.txt': 'z\n' };
const BASE_FILES = { ...COMMON_FILES, 'a.ts': 'a1\n', 'c.ts': 'c\n' };
const CANDIDATE_FILES = { ...COMMON_FILES, 'a.ts': 'a2\n', 'b.ts': 'b\n', link: { link: 'a.ts' } };
const security = { exclude: [], secretPatterns: [] };
const sha1Store = memoryStore(40);
const base = sha1Store.commit(BASE_FILES);
const candidate = sha1Store.commit(CANDIDATE_FILES);
const otherCommit = sha1Store.commit({ 'other.txt': 'other\n' });
const sha256Store = memoryStore(64);
const base256 = sha256Store.commit(BASE_FILES);
const candidate256 = sha256Store.commit(CANDIDATE_FILES);
const viewOf = (store: ReturnType<typeof memoryStore>, from: string, to: string) =>
  buildView({ objects: store, base: from, candidate: to, security });
const pairView = await viewOf(sha1Store, base, candidate);
const sha256View = await viewOf(sha256Store, base256, candidate256);
const viewToOther = await viewOf(sha1Store, base, otherCommit);
const viewFromOther = await viewOf(sha1Store, otherCommit, candidate);

function factsOf(view: ReviewView, routerBuilt = true): ViewFacts {
  const paths = (side: 'base' | 'candidate') => view.files[side].map((file) => file.path);
  return {
    routerBuilt,
    base: view.base,
    candidate: view.candidate,
    sha256: view.sha256,
    released: { base: paths('base'), candidate: paths('candidate') },
    omissions: view.omissions.map((omission) => omission.item),
    changes: view.changes.map((change) => ({
      path: change.path,
      base: change.base !== null,
      candidate: change.candidate !== null,
    })),
  };
}
const pairFacts = factsOf(pairView);

function profile(id: string, family: string, model: string, effort = 'high'): ProfileFacts {
  return { id, provider: `prov-${family}`, family, model, effort };
}
const PROFILES = frozen([
  profile('p-a1', 'alpha', 'alpha-1'),
  // The same model at another effort, which the note counts as the same model.
  profile('p-a1x', 'alpha', 'alpha-1', 'low'),
  profile('p-a2', 'alpha', 'alpha-2'),
  profile('p-b1', 'beta', 'beta-1'),
  profile('p-b2', 'beta', 'beta-2', 'medium'),
  profile('p-g1', 'gamma', 'gamma-1', 'xhigh'),
  // Configured, but in no role list: its family is known to the author check.
  profile('p-d1', 'delta', 'delta-1'),
]);
const OUTSIDE_PROFILE = 'p-d1';
const UNCONFIGURED_PROFILE = 'p-zz';
const ROLE = 'toy-review';
const OTHER_ROLE: RoleList = frozen({ role: 'qa-check', profiles: ['p-g1'] });
const OTHER_POLICY = frozen({ role: OTHER_ROLE.role, policy: 'any' } as const);
const FOREIGN_POLICIES = [OTHER_POLICY, { role: 'second-review', policy: 'other-model' } as const];
// The note's pair: a profile of the authors' family with another model, then another family.
const PAIR_LIST = frozen(['p-a2', 'p-b1']);
const DIFF = 'c0ffee00'.repeat(8);
const POLICIES: readonly Policy[] = ['other-family', 'other-model', 'any'];
const MODES: readonly ModeChoice[] = ['unset', 'cross-family', 'single-family'];

const listFor = (profiles: readonly string[]): RoleList => ({ role: ROLE, profiles });

function configOf(
  policy: Policy,
  mode: ModeChoice,
  profiles: readonly string[],
  changes: Partial<ConfigFacts> = {},
): ConfigFacts {
  return {
    version: 5,
    models: PROFILES,
    assignments: [OTHER_ROLE, listFor(profiles)],
    familyPolicy: [OTHER_POLICY, { role: ROLE, policy }],
    ...(mode === 'unset' ? {} : { familyMode: mode }),
    ...changes,
  };
}

const effectiveConfigs = new Map<string, EffectiveConfig>();
const layer = (version: number, fields: object) =>
  JSON.stringify({ schemaVersion: version, ...fields });

function effectiveConfig(facts: ConfigFacts): EffectiveConfig {
  const { version, models, assignments, overrideAssignments, familyPolicy, familyMode } = facts;
  const review = { familyPolicy, ...(familyMode === undefined ? {} : { familyMode }) };
  const sections = { router: { assignments }, models, ...(version < 5 ? {} : { review }) };
  const project = layer(version, sections);
  const override =
    overrideAssignments && layer(version, { router: { assignments: overrideAssignments } });
  const key = `${project}|${override}`;
  if (!effectiveConfigs.has(key)) effectiveConfigs.set(key, resolveConfig({ project, override }));
  return effectiveConfigs.get(key)!;
}

interface Case {
  readonly label: string;
  readonly config: ConfigFacts;
  readonly base: string;
  readonly candidate: string;
  readonly diff: string;
  readonly view: unknown;
  readonly facts: ViewFacts;
  readonly scope?: readonly unknown[];
  readonly authorsCandidate: string;
  readonly entries: Authors;
  readonly firstReview: FirstReview;
}

function author(kind: string, family: string, model: string): AuthorFacts {
  return { kind, family, model };
}
// Entries written as "kind family model", for parts without a space.
const entries = (...specs: string[]): AuthorFacts[] =>
  specs.map((spec) => {
    const [kind = '', family = '', model = ''] = spec.split(' ');
    return author(kind, family, model);
  });
const ONE_ALPHA = frozen(entries('author alpha alpha-1'));

function pairCase(label: string, config: ConfigFacts, changes: Partial<Case> = {}): Case {
  const pair = { base, candidate, diff: DIFF, view: pairView, facts: pairFacts };
  const declared = { authorsCandidate: candidate, entries: ONE_ALPHA, firstReview: null };
  return { label, config, ...pair, ...declared, ...changes };
}

// The same input for the function and the oracle; only the view differs: the object itself, or
// its facts.
function assignmentInput<View>(c: Case, view: View) {
  return {
    role: ROLE,
    base: c.base,
    candidate: c.candidate,
    diff: c.diff,
    view,
    authors: { candidate: c.authorsCandidate, entries: c.entries },
    ...(c.scope === undefined ? {} : { scope: c.scope }),
    ...(c.firstReview === 'absent' ? {} : { firstReview: c.firstReview }),
  };
}
const realInput = (c: Case) => assignmentInput(c, c.view) as unknown as Input;
const oracleInput = (c: Case): AssignmentFacts => assignmentInput(c, c.facts);

function shapeOfActual(actual: Assignment): unknown {
  if (actual.status === 'blocked') return { status: 'blocked', code: actual.reason.code };
  return {
    status: 'assigned',
    role: actual.role,
    policy: actual.policy,
    familyMode: actual.familyMode,
    eligible: actual.eligible.map((entry) => [entry.profile.id, entry.disclosure]),
    authors: actual.authors.map(({ kind, family, model }) => ({ kind, family, model })),
    view: { sha256: actual.view.sha256, paths: [...actual.view.paths] },
    required: [...actual.required],
    base: actual.base,
    candidate: actual.candidate,
    diff: actual.diff,
  };
}

function shapeOfExpected(expected: ExpectedAssignment): unknown {
  return expected.status === 'blocked' ? { status: 'blocked', code: expected.code } : expected;
}

interface Judged {
  readonly actual: Assignment | null;
  readonly expected: ExpectedAssignment;
  readonly miss: string | null;
}

function judge(c: Case): Judged {
  const expected = expectAssignment(c.config, oracleInput(c));
  const config = effectiveConfig(c.config);
  let actual: Assignment;
  try {
    actual = assignReview(realInput(c), config);
  } catch (error) {
    return { actual: null, expected, miss: `${c.label}: threw ${String(error)}` };
  }
  const [got, want] = [shapeOfActual(actual), shapeOfExpected(expected)];
  if (!isDeepStrictEqual(got, want)) {
    const miss = `${c.label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`;
    return { actual, expected, miss };
  }
  if (expected.status === 'blocked' && expected.code === 'author_unknown') {
    const detail = actual.status === 'blocked' ? (JSON.stringify(actual.reason.detail) ?? '') : '';
    if (!expected.names.some((name) => detail.includes(name)))
      return { actual, expected, miss: `${c.label}: the detail names no offender: ${detail}` };
  }
  return { actual, expected, miss: null };
}

function checkAll(misses: readonly (string | null)[]): void {
  const found = misses.filter((miss) => miss !== null);
  assert.ok(misses.length > 0, 'the matrix is empty');
  const first = found.slice(0, 10).join('\n');
  assert.equal(found.length, 0, `${found.length} of ${misses.length} cases disagree:\n${first}`);
}

const manyEntries = (count: number): AuthorFacts[] => [
  ...ONE_ALPHA,
  ...Array.from({ length: count - 1 }, (_, index) =>
    author('writer', 'alpha', `alpha-extra-${String(index).padStart(2, '0')}`),
  ),
];
const BELL = String.fromCharCode(7);
const TAB = String.fromCharCode(9);
const LINE_FEED = String.fromCharCode(10);
const DELETE = String.fromCharCode(127);
const ELSEWHERE = 'declared for another candidate';
const DUPLICATES = ['author', 'writer', 'author', 'co-author', 'writer'];
function withCoAuthor(family: string, model: string): AuthorFacts[] {
  return [...ONE_ALPHA, author('co-author', family, model)];
}

const AUTHOR_SETS: Readonly<Record<string, Authors>> = frozen({
  'one alpha author': ONE_ALPHA,
  'alpha author, alpha writer': entries('author alpha alpha-1', 'writer alpha alpha-2'),
  'alpha author of an unprofiled model': entries('author alpha alpha-3'),
  'beta co-author and author': entries('co-author beta beta-1', 'author beta beta-1'),
  'alpha author, beta co-author': entries('author alpha alpha-1', 'co-author beta beta-2'),
  'three families': entries('author beta beta-2', 'writer gamma gamma-1', 'writer alpha alpha-2'),
  duplicates: entries(...DUPLICATES.map((kind) => `${kind} alpha alpha-1`)),
  unsorted: entries('writer gamma gamma-1', 'co-author beta beta-1', 'author gamma gamma-9'),
  'delta author, in no role list': entries('author delta delta-1'),
  '64 entries': manyEntries(64),
  'no entries': [],
  '65 entries': manyEntries(65),
  'no author kind': entries('co-author alpha alpha-1', 'writer beta beta-1'),
  'misspelt family, unknown model': entries('author alpah alpha-9'),
  'co-author of a misspelt family': entries('author alpha alpha-1', 'co-author alpah alpha-9'),
  'known model, wrong family': entries('author beta alpha-1'),
  'writer with a model of another family': entries('author gamma gamma-1', 'writer gamma beta-2'),
  [ELSEWHERE]: ONE_ALPHA,
  'kind outside the three': entries('author alpha alpha-1', 'reviewer beta beta-1'),
  'family outside the form': entries('author Alpha alpha-1'),
  'empty model': [author('author', 'alpha', '')],
  'model with a control character': [author('author', 'alpha', `alpha${BELL}1`)],
  'kind in upper case': entries('author alpha alpha-1', 'Author alpha alpha-2'),
  'family of 64 characters': withCoAuthor('a'.repeat(64), 'alpha-2'),
  'family of 65 characters': withCoAuthor('a'.repeat(65), 'alpha-2'),
  'family starting with a digit': entries('author 1alpha alpha-1'),
  'family with a dot': entries('author alpha.x alpha-1'),
  'family with an underscore': withCoAuthor('alpha_x', 'alpha-2'),
  'model of 256 characters': withCoAuthor('alpha', 'm'.repeat(256)),
  'model of 257 characters': withCoAuthor('alpha', 'm'.repeat(257)),
  'model with spaces and capitals': withCoAuthor('alpha', 'Alpha Model 3'),
  'model with a tab': withCoAuthor('alpha', `alpha${TAB}3`),
  'model with a line feed': withCoAuthor('alpha', `alpha${LINE_FEED}3`),
  'model with a delete character': withCoAuthor('alpha', `alpha${DELETE}3`),
});

const ROLE_LISTS: readonly (readonly string[])[] = frozen([
  PAIR_LIST,
  ['p-b1', 'p-a2'],
  ['p-a1', 'p-a1x'],
  ['p-a1', 'p-a1x', 'p-a2', 'p-b1', 'p-b2', 'p-g1'],
  ['p-g1', 'p-b2', 'p-b1', 'p-a2', 'p-a1x', 'p-a1'],
  ['p-a2', 'p-a1', 'p-b2'],
  ['p-b2', 'p-b1'],
]);

const FIRST_REVIEWS: Readonly<Record<string, FirstReview>> = frozen({
  absent: 'absent' as const,
  null: null,
  'alpha/alpha-1': { family: 'alpha', model: 'alpha-1' },
  'gamma/alpha-1': { family: 'gamma', model: 'alpha-1' },
  'beta/beta-2': { family: 'beta', model: 'beta-2' },
  'delta/delta-1, in no list': { family: 'delta', model: 'delta-1' },
});

function mainCases(): Case[] {
  const cases: Case[] = [];
  for (const list of ROLE_LISTS)
    for (const [setName, setEntries] of Object.entries(AUTHOR_SETS))
      for (const policy of POLICIES)
        for (const mode of MODES)
          for (const [firstName, firstReview] of Object.entries(FIRST_REVIEWS)) {
            const label = `[${list.join(' ')}] ${setName} | ${policy} ${mode} | first ${firstName}`;
            const authorsCandidate = setName === ELSEWHERE ? otherCommit : candidate;
            const changes = { entries: setEntries, authorsCandidate, firstReview };
            cases.push(pairCase(label, configOf(policy, mode, list), changes));
          }
  return cases;
}

type End = readonly [profile: string, billing: Billing];
const api = (id: string): End => [id, 'api'];
const subscription = (id: string): End => [id, 'subscription'];

const endOf = ([profile, billing]: End) => ({ profile, billing });

function hop(kind: Switch['kind'], from: End, to: End): Switch {
  const reason = kind === 'billing' ? 'credit_exhausted' : 'unavailable';
  return { kind, reason, from: endOf(from), to: endOf(to) };
}

test('the oracle states the example pair of the note in both modes', () => {
  const eligibleIn = (mode: FamilyMode) => {
    const config = configOf('other-family', mode, PAIR_LIST);
    const expected = expectAssignment(config, oracleInput(pairCase('', config)));
    return expected.status === 'assigned' ? expected.eligible : expected.code;
  };
  const marked = [
    ['p-b1', null],
    ['p-a2', 'same-family-review'],
  ];
  assert.deepEqual(eligibleIn('single-family'), marked);
  assert.deepEqual(eligibleIn('cross-family'), [['p-b1', null]]);
});

test('assignReview matches the oracle on authors, policies, modes, first reviews and lists', () => {
  const judged = mainCases().map((c) => judge(c));
  const outcomes = new Set(
    judged.map(({ expected }) => (expected.status === 'blocked' ? expected.code : 'assigned')),
  );
  const expectedOutcomes = ['assigned', 'invalid_input', 'authors_unbound', 'author_missing'];
  expectedOutcomes.push('author_unknown', 'first_review_missing', 'no_eligible_profile');
  for (const code of expectedOutcomes) assert.ok(outcomes.has(code), `never expects ${code}`);
  const marked = judged.some(
    ({ expected }) =>
      expected.status === 'assigned' && expected.eligible.some(([, mark]) => mark !== null),
  );
  assert.ok(marked, 'the matrix never expects a marked entry');
  checkAll(judged.map(({ miss }) => miss));
});

type Chain = { readonly label: string; readonly requested: string; readonly switches: Switch[] };

function chainsOver(ids: readonly string[]): Chain[] {
  const chains: Chain[] = [];
  const add = (label: string, requested: string, ...switches: Switch[]) =>
    chains.push({ label, requested, switches: frozen(switches) });
  for (const requested of ids) {
    const billing = hop('billing', api(requested), subscription(requested));
    add(`${requested} without a switch`, requested);
    add(`${requested} with a billing switch`, requested, billing);
    for (const target of ids.filter((id) => id !== requested)) {
      const via = `${requested} to ${target}`;
      const model = hop('model', api(requested), api(target));
      const back = hop('model', api(target), api(requested));
      const subscribed = hop('model', subscription(requested), subscription(target));
      const fromTarget = hop('model', subscription(target), subscription(requested));
      const targetBilling = hop('billing', api(target), subscription(target));
      add(`${via}: model switch`, requested, model);
      add(`${via}: billing, then model switch`, requested, billing, subscribed);
      add(`${via}: model, then billing switch`, requested, model, targetBilling);
      add(`${via}: model switch and back`, requested, model, back);
      const moving = hop('billing', api(requested), subscription(target));
      add(`${via}: billing switch that changes the profile`, requested, moving);
      add(`${via}: chain that starts at the target`, requested, back);
      add(`${via}: second switch from another profile`, requested, billing, fromTarget);
      add(`${via}: second switch from another billing`, requested, model, fromTarget);
    }
  }
  return chains;
}

function usedShape(id: string, disclosure: unknown): unknown {
  const { provider, family, model, effort } = PROFILES.find((entry) => entry.id === id)!;
  return { status: 'eligible', used: { id, provider, family, model, effort }, disclosure };
}

function shapeOfUse(used: ReturnType<typeof checkUsedProfile>): unknown {
  return used.status === 'blocked'
    ? { status: 'blocked', code: used.reason.code }
    : usedShape(used.used.id, used.disclosure);
}

// One assignment per distinct role list and eligible list, with the profile IDs its chains use.
type Sample = readonly [Assigned, readonly EligibleEntry[], readonly string[]];

function samplesOfAssigned(): Map<string, Sample> {
  const samples = new Map<string, Sample>();
  for (const c of mainCases()) {
    const { actual, expected, miss } = judge(c);
    if (miss !== null || actual === null || actual.status !== 'assigned') continue;
    if (expected.status !== 'assigned') continue;
    const { profiles } = c.config.assignments.find((entry) => entry.role === ROLE)!;
    const key = JSON.stringify([profiles, expected.eligible]);
    const ids = [...profiles, OUTSIDE_PROFILE, UNCONFIGURED_PROFILE];
    if (!samples.has(key)) samples.set(key, [actual as Assigned, expected.eligible, ids]);
  }
  return samples;
}

test('checkUsedProfile matches the oracle on switch chains over every distinct assignment', () => {
  const misses: (string | null)[] = [];
  const codes = new Set<string>();
  for (const [assigned, eligible, ids] of samplesOfAssigned().values())
    for (const { label, requested, switches } of chainsOver(ids)) {
      const expected = expectUse(eligible, requested, switches);
      codes.add(expected.status === 'blocked' ? expected.code : 'eligible');
      const want =
        expected.status === 'blocked' ? expected : usedShape(expected.id, expected.disclosure);
      let got: unknown;
      try {
        got = shapeOfUse(checkUsedProfile(assigned, { requested, switches }));
      } catch (error) {
        got = `threw ${String(error)}`;
      }
      const detail = `\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`;
      const miss = `eligible ${JSON.stringify(eligible)}, ${label}${detail}`;
      misses.push(isDeepStrictEqual(got, want) ? null : miss);
    }
  const all = ['eligible', 'fallback_ineligible', 'requested_ineligible', 'switch_chain_invalid'];
  assert.deepEqual([...codes].sort(), all);
  checkAll(misses);
});

// Each variant changes the version-5 configuration of the note's pair; an override replaces the
// project's role lists whole.
type ConfigChange = (policy: Policy) => Partial<ConfigFacts>;
const PAIR_OVERRIDE = [OTHER_ROLE, listFor(PAIR_LIST)];
const CONFIG_VARIANTS: Readonly<Record<string, ConfigChange>> = {
  'version 5': () => ({}),
  'version 4': () => ({ version: 4 }),
  'version 4 without the role': () => ({ version: 4, assignments: [OTHER_ROLE] }),
  'no policy entry': () => ({ familyPolicy: FOREIGN_POLICIES }),
  'no policy entry, the override lists the role': () => ({
    familyPolicy: FOREIGN_POLICIES,
    assignments: [OTHER_ROLE],
    overrideAssignments: PAIR_OVERRIDE,
  }),
  'no policy entry, no role list': () => ({ familyPolicy: FOREIGN_POLICIES, assignments: [] }),
  'no role list': () => ({ assignments: [OTHER_ROLE] }),
  'no role lists at all': () => ({ assignments: [] }),
  'the override drops the role': () => ({ overrideAssignments: [OTHER_ROLE] }),
  'the override adds the role': () => ({
    assignments: [OTHER_ROLE],
    overrideAssignments: [listFor(['p-g1', 'p-a2'])],
  }),
  'the override replaces the list': () => ({
    assignments: [listFor(['p-a1', 'p-a2']), OTHER_ROLE],
    overrideAssignments: [OTHER_ROLE, listFor(['p-b2', 'p-a2', 'p-g1'])],
  }),
  'the override lists only alpha profiles': () => ({
    assignments: [listFor(['p-b1', 'p-g1'])],
    overrideAssignments: [listFor(['p-a1', 'p-a1x', 'p-a2'])],
  }),
  'the policy entry last of three': (policy) => ({
    familyPolicy: [...FOREIGN_POLICIES, { role: ROLE, policy }],
  }),
};

const VARIANT_AUTHORS: readonly Authors[] = frozen([
  ONE_ALPHA,
  entries('author alpha alpha-1', 'co-author beta beta-2'),
  entries('author beta beta-1', 'co-author beta beta-1'),
  entries('author delta delta-1'),
]);

test('versions, policy entries, role lists and overrides decide as the note says', () => {
  const misses: (string | null)[] = [];
  for (const [name, changesFor] of Object.entries(CONFIG_VARIANTS))
    for (const policy of POLICIES)
      for (const mode of MODES)
        for (const [index, authors] of VARIANT_AUTHORS.entries())
          for (const firstReview of [{ family: 'alpha', model: 'alpha-1' }, null]) {
            const config = configOf(policy, mode, PAIR_LIST, changesFor(policy));
            const label = `${name} | ${policy} ${mode} | authors ${index} | first ${!!firstReview}`;
            misses.push(judge(pairCase(label, config, { entries: authors, firstReview })).miss);
          }
  checkAll(misses);
});

// The commit pair, diff and view a caller passes; the authors are declared for its candidate.
type Ends = Partial<{ readonly base: string; readonly candidate: string; readonly diff: string }>;

function bindingChoices() {
  const pair = { base, candidate, diff: DIFF };
  const sha256Pair = { base: base256, candidate: candidate256 };
  const unbound = (facts: ViewFacts) => ({ ...facts, routerBuilt: false });
  function choice(name: string, ends: Ends, view: unknown = pairView, facts = pairFacts) {
    return { name, view, facts, ...pair, ...ends };
  }
  const otherClone = structuredClone(viewToOther);
  return [
    choice('the view of the pair', {}),
    choice('a SHA-256 view', sha256Pair, sha256View, factsOf(sha256View)),
    choice('a SHA-256 pair against a SHA-1 view', sha256Pair),
    choice('a view to another commit', {}, viewToOther, factsOf(viewToOther)),
    choice('a view from another commit', {}, viewFromOther, factsOf(viewFromOther)),
    choice('a clone of the view', {}, structuredClone(pairView), unbound(pairFacts)),
    choice('a spread copy of the view', {}, { ...pairView }, unbound(pairFacts)),
    choice('a clone of a view to another commit', {}, otherClone, unbound(factsOf(otherClone))),
    choice('a plain object naming the pair', {}, { base, candidate }, unbound(pairFacts)),
    choice('base in upper case', { base: base.toUpperCase() }),
    choice('candidate in upper case', { candidate: candidate.toUpperCase() }),
    choice('a SHA-256 base with a SHA-1 candidate', { base: base256 }),
    choice('a base one digit short', { base: base.slice(1) }),
    choice('a base that is not hexadecimal', { base: `g${base.slice(1)}` }),
    choice('a diff of 40 digits', { diff: DIFF.slice(24) }),
    choice('a diff in upper case', { diff: DIFF.toUpperCase() }),
    choice('a diff of 65 digits', { diff: `${DIFF}0` }),
  ];
}

const SCOPES: Readonly<Record<string, readonly unknown[] | undefined>> = frozen({
  absent: undefined,
  empty: [],
  'an added file': ['candidate:b.ts'],
  'an unchanged file and an omission': ['base:readme.md', 'candidate:link'],
  'both sides of a change, candidate first': ['candidate:a.ts', 'base:a.ts'],
  'a deleted file on the candidate side': ['candidate:c.ts'],
  'an added file on the base side': ['base:b.ts'],
  'a path without a side': ['a.ts'],
  'a file named as a directory': ['candidate:link/'],
  'a file of another commit': ['candidate:b.ts', 'candidate:other.txt'],
  'a number': [42],
  'null after an item': ['candidate:b.ts', null],
  'a list': [['candidate:b.ts']],
});

test('pair, diff and view forms, unbound, mismatched and widened views, and scopes decide', () => {
  const misses: (string | null)[] = [];
  const firstReview = { family: 'beta', model: 'beta-1' };
  for (const { name, ...binding } of bindingChoices())
    for (const [scopeName, scope] of Object.entries(SCOPES))
      for (const policy of POLICIES) {
        const config = configOf(policy, 'unset', PAIR_LIST);
        const label = `${name} | scope ${scopeName} | ${policy}`;
        const changes = { ...binding, authorsCandidate: binding.candidate, scope, firstReview };
        misses.push(judge(frozen(pairCase(label, config, changes))).miss);
      }
  checkAll(misses);
});

// A fault is the code its check gives, the check's place in the note's order, and a change that
// makes that check fail. The faults apply in list order, so an unbound view copies a mismatched
// one.
type Fault = readonly [code: string, rank: number, apply: (c: Case) => Case];
type PolicyEntry = ConfigFacts['familyPolicy'][number];
type ConfigFix = (config: ConfigFacts) => Partial<ConfigFacts>;

const changingConfig = (fix: ConfigFix) => (c: Case) => ({
  ...c,
  config: { ...c.config, ...fix(c.config) },
});
const adding = (spec: string) => (c: Case) => ({ ...c, entries: [...c.entries, ...entries(spec)] });
const notOwnRole = (entry: { readonly role: string }) => entry.role !== ROLE;
const asSecondReview = (entry: PolicyEntry): PolicyEntry =>
  entry.role === ROLE ? { role: ROLE, policy: 'other-model' } : entry;
const dropOwnPolicy = changingConfig((f) => ({ familyPolicy: f.familyPolicy.filter(notOwnRole) }));
const dropOwnList = changingConfig((f) => ({ assignments: f.assignments.filter(notOwnRole) }));
const askSecond = changingConfig((f) => ({ familyPolicy: f.familyPolicy.map(asSecondReview) }));
const allWriters = (c: Case) => ({
  ...c,
  entries: c.entries.map((e) => ({ ...e, kind: 'writer' })),
});
const unbind = (c: Case) => ({
  ...c,
  view: structuredClone(c.view as ReviewView),
  facts: { ...c.facts, routerBuilt: false },
});

const FAULTS: readonly Fault[] = [
  ['review_unconfigured', 1, changingConfig(() => ({ version: 4 }))],
  ['role_without_policy', 2, dropOwnPolicy],
  ['role_unassigned', 3, dropOwnList],
  ['invalid_input', 4, (c) => ({ ...c, diff: 'not-a-digest' })],
  ['view_mismatch', 6, (c) => ({ ...c, view: viewToOther, facts: factsOf(viewToOther) })],
  ['view_unbound', 5, unbind],
  ['view_widened', 7, (c) => ({ ...c, scope: ['candidate:nowhere.txt'] })],
  ['authors_unbound', 8, (c) => ({ ...c, authorsCandidate: otherCommit })],
  ['author_missing', 9, allWriters],
  ['author_unknown', 10, adding('writer alpah alpha-9')],
  ['first_review_missing', 11, askSecond],
  ['no_eligible_profile', 12, adding('co-author beta beta-1')],
];

test('of several failing checks the earliest in the note decides, for every fault subset', () => {
  const start = pairCase('', configOf('other-family', 'unset', PAIR_LIST));
  const misses: (string | null)[] = [];
  const oracleMisses: string[] = [];
  for (let mask = 0; mask < 2 ** FAULTS.length; mask += 1) {
    const applied = FAULTS.filter((_, index) => (mask & (1 << index)) !== 0);
    const faulty = applied.reduce((c, [, , apply]) => apply(c), start);
    const [earliest = 'assigned'] = [...applied].sort((a, b) => a[1] - b[1]).map(([code]) => code);
    const label = applied.map(([code]) => code).join(' + ') || 'no fault';
    const judged = judge(frozen({ ...faulty, label }));
    const oracleCode = judged.expected.status === 'blocked' ? judged.expected.code : 'assigned';
    if (oracleCode !== earliest) oracleMisses.push(`${label}: the oracle gives ${oracleCode}`);
    misses.push(judged.miss);
  }
  assert.deepEqual(oracleMisses, []);
  checkAll(misses);
});
