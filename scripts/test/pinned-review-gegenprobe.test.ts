// Counter-test of the review starter's decisions: every scenario of an oracle a separate author wrote
// from `docs/design/review-starter.md` alone runs against the real starter functions, and the two
// answers are compared. Configurations are JSON texts, parsed afresh for each side, as the starter
// reads them from the base. Nothing is started and nothing is written.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  authorFamily,
  choosePath,
  chooseRole,
  repositoryNameOf,
  reviewPathFailure,
  StarterRefusal,
} from '../pinned-review.ts';
import {
  oracleFailure,
  oracleFamily,
  oraclePath,
  oracleRepositoryName,
  oracleRole,
  type ReviewAuthor,
  type StarterPath,
} from './support/review-starter-oracle.ts';

const PIN_COMMIT = 'a'.repeat(40);
const SHOWN_DIFFERENCES = 25;

// Comparison.

type Refused = { readonly refused: string };
type Threw = { readonly threw: string };

/** The implementation's answer, its refusal code, or what else it threw. */
function answerOf<T>(run: () => T): T | Refused | Threw {
  try {
    return run();
  } catch (error) {
    if (error instanceof StarterRefusal) return { refused: error.code };
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

interface Judged<S> {
  readonly describe: (scenario: S) => string;
  readonly expected: (scenario: S) => unknown;
  readonly actual: (scenario: S) => unknown;
}

/** One line per scenario on which the implementation and the oracle differ. */
function differencesOf<S>(scenarios: readonly S[], judged: Judged<S>): readonly string[] {
  const differences: string[] = [];
  for (const scenario of scenarios) {
    const expected = judged.expected(scenario);
    const actual = judged.actual(scenario);
    if (!isDeepStrictEqual(actual, expected)) {
      differences.push(
        `${judged.describe(scenario)}\n    oracle ${JSON.stringify(expected)}\n    actual ${JSON.stringify(actual)}`,
      );
    }
  }
  return differences;
}

function assertNoDifference(differences: readonly string[], compared: number): void {
  assert.equal(
    differences.length,
    0,
    `${differences.length} of ${compared} scenarios differ from the oracle; the first:\n${differences
      .slice(0, SHOWN_DIFFERENCES)
      .join('\n')}`,
  );
}

/** How many scenarios the oracle gives each answer, keyed by the answer's JSON text. */
function oracleAnswerCounts<S>(
  scenarios: readonly S[],
  expected: (scenario: S) => unknown,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const scenario of scenarios) {
    const answer = JSON.stringify(expected(scenario));
    counts.set(answer, (counts.get(answer) ?? 0) + 1);
  }
  return counts;
}

/** The scenarios reach each of `answers`: no row of the note goes unexercised. */
function assertReached(counts: ReadonlyMap<string, number>, answers: readonly unknown[]): void {
  for (const answer of answers) {
    const text = JSON.stringify(answer);
    assert.ok(counts.has(text), `no scenario where the oracle answers ${text}`);
  }
}

function distinct<S>(scenarios: readonly S[], key: (scenario: S) => string): readonly S[] {
  const byKey = new Map<string, S>();
  for (const scenario of scenarios)
    if (!byKey.has(key(scenario))) byKey.set(key(scenario), scenario);
  return [...byKey.values()];
}

/** Every list of up to `longest` entries drawn from `pool`, repetitions and every order included. */
function listsFrom<T>(pool: readonly T[], longest: number): readonly (readonly T[])[] {
  let lists: (readonly T[])[] = [[]];
  let ofLength: (readonly T[])[] = [[]];
  for (let length = 1; length <= longest; length += 1) {
    ofLength = ofLength.flatMap((list) => pool.map((entry) => [...list, entry]));
    lists = [...lists, ...ofLength];
  }
  return lists;
}

// choosePath: the decision table and the paragraph under it.

interface PathScenario {
  readonly configText: string;
  readonly pinTag: string;
}

function stageRecord(component: unknown, stage: unknown): Record<string, unknown> {
  return { component, stage, date: '2026-01-01', evidence: 'invented', decision: 'invented' };
}

/** `stage` values of a `review` record; undefined drops the key from the JSON text. */
const REVIEW_STAGES: readonly unknown[] = [
  'observing',
  'required',
  'built',
  'accepted',
  'suspended',
  undefined,
  'Observing',
  'REQUIRED',
  ' observing',
  'required ',
  'observing\n',
  'requi red',
  'observe',
  '',
  'none',
  null,
  5,
  true,
  ['required'],
  { stage: 'observing' },
];

/** Entries of the stage plan that are no `review` record. */
const FOREIGN_ENTRIES: readonly unknown[] = [
  stageRecord('router', 'required'),
  stageRecord('gate', 'observing'),
  stageRecord('slots', 'required'),
  stageRecord('Review', 'required'),
  stageRecord(' review', 'observing'),
  stageRecord('review ', 'required'),
  stageRecord('reviews', 'required'),
  stageRecord(undefined, 'required'),
  stageRecord(null, 'observing'),
  stageRecord(['review'], 'required'),
  null,
  'review',
  'required',
  7,
  ['review', 'required'],
];

const PLAN_ENTRIES: readonly unknown[] = [
  ...REVIEW_STAGES.map((stage) => stageRecord('review', stage)),
  ...FOREIGN_ENTRIES,
];

const REQUIRED_REVIEW = stageRecord('review', 'required');
const OBSERVING_REVIEW = stageRecord('review', 'observing');

/** Longer plans: several `review` records, the last one deciding. */
const LONGER_PLANS: readonly (readonly unknown[])[] = [
  [REQUIRED_REVIEW, stageRecord('review', 'built'), stageRecord('gate', 'required')],
  [stageRecord('review', 'built'), stageRecord('router', 'required'), OBSERVING_REVIEW],
  [OBSERVING_REVIEW, stageRecord('review', 'Required'), stageRecord('slots', 'required')],
  [REQUIRED_REVIEW, stageRecord('review', null), null],
  [REQUIRED_REVIEW, REQUIRED_REVIEW, REQUIRED_REVIEW],
  [REQUIRED_REVIEW, OBSERVING_REVIEW, stageRecord('review', 'accepted'), REQUIRED_REVIEW],
  [REQUIRED_REVIEW, stageRecord('review', 'suspended'), stageRecord('Review', 'required')],
  [...Array.from({ length: 40 }, () => stageRecord('router', 'required')), REQUIRED_REVIEW],
  [REQUIRED_REVIEW, ...Array.from({ length: 40 }, () => stageRecord('gate', 'observing'))],
];

/** `schemaVersion` values; undefined drops the key from the JSON text. */
const SCHEMA_VERSIONS: readonly unknown[] = [
  5,
  '5',
  4,
  6,
  7,
  1000,
  5.5,
  50,
  -5,
  0,
  null,
  undefined,
  true,
  [5],
  { major: 5 },
  '5.0',
  ' 5',
];

const ALL_PINS: readonly string[] = [
  ...Array.from({ length: 12 }, (_, index) => `pin-${index + 1}`),
  'pin-17',
  'pin-70',
  'pin-71',
  'pin-79',
  'pin-80',
  'pin-99',
  'pin-100',
  'pin-700',
  'pin-777',
  'pin-1000',
  'pin-99999',
  'pin-100000',
  'pin-700000',
  'pin-999999',
];

/** The pins at the edges of the table's rows, and ones that sort before `pin-8` as text. */
const EDGE_PINS: readonly string[] = ['pin-1', 'pin-7', 'pin-8', 'pin-10', 'pin-70', 'pin-80'];

function configWithPlan(schemaVersion: unknown, plan: unknown): string {
  return JSON.stringify({ schemaVersion, delivery: { stages: plan } });
}

/** Configurations whose stage plan names the review path, but not where the note reads it. */
function malformedConfigs(schemaVersion: unknown): readonly unknown[] {
  const plan = [REQUIRED_REVIEW];
  const withDelivery = (delivery: unknown) => ({ schemaVersion, delivery });
  const withStages = (stages: unknown) => withDelivery({ stages });
  return [
    null,
    5,
    'config',
    true,
    [],
    [withStages(plan)],
    { schemaVersion },
    withDelivery(null),
    withDelivery(5),
    withDelivery('delivery'),
    withDelivery(true),
    withDelivery([]),
    withDelivery([{ stages: plan }]),
    withDelivery(plan),
    withDelivery({}),
    withStages(null),
    withStages(5),
    withStages('required'),
    withStages(true),
    withStages({}),
    withStages(REQUIRED_REVIEW),
    withStages({ 0: REQUIRED_REVIEW, length: 1 }),
    withStages({ review: 'required' }),
    { schemaVersion, stages: plan, delivery: {} },
    withDelivery({ stage: plan }),
    withDelivery({ Stages: plan }),
    withDelivery({ stages: [], review: { stages: plan } }),
    { schemaVersion, review: { stage: 'required' } },
  ];
}

/** JSON texts the parser turns into the number 5 or into a configuration with an earlier key. */
const RAW_CONFIG_TEXTS: readonly string[] = [
  '{"schemaVersion":5.0,"delivery":{"stages":[{"component":"review","stage":"required"}]}}',
  '{"schemaVersion":5e0,"delivery":{"stages":[{"component":"review","stage":"observing"}]}}',
  '{"schemaVersion":50e-1,"delivery":{"stages":[{"component":"review","stage":"required"}]}}',
  '{"schemaVersion":4,"schemaVersion":5,"delivery":{"stages":[{"component":"review","stage":"required"}]}}',
  '{"schemaVersion":5,"delivery":{"stages":[{"component":"review","stage":"built","stage":"required"}]}}',
  '{"schemaVersion":5,"delivery":{"stages":[{"component":"gate","component":"review","stage":"observing"}]}}',
];

function pathScenariosOf(): readonly PathScenario[] {
  const plans = [...listsFrom(PLAN_ENTRIES, 2), ...LONGER_PLANS];
  const decisivePlans = [
    [],
    [REQUIRED_REVIEW],
    [OBSERVING_REVIEW],
    [stageRecord('review', 'built')],
  ];
  const scenarios: PathScenario[] = [];
  for (const schemaVersion of SCHEMA_VERSIONS) {
    for (const plan of plans)
      for (const pinTag of EDGE_PINS)
        scenarios.push({ configText: configWithPlan(schemaVersion, plan), pinTag });
    for (const plan of decisivePlans)
      for (const pinTag of ALL_PINS)
        scenarios.push({ configText: configWithPlan(schemaVersion, plan), pinTag });
    for (const config of malformedConfigs(schemaVersion))
      for (const pinTag of ALL_PINS) scenarios.push({ configText: JSON.stringify(config), pinTag });
  }
  for (const configText of RAW_CONFIG_TEXTS)
    for (const pinTag of ALL_PINS) scenarios.push({ configText, pinTag });
  return distinct(scenarios, (scenario) => `${scenario.pinTag} ${scenario.configText}`);
}

function actualPath(scenario: PathScenario): unknown {
  return answerOf(() => ({
    path: choosePath(JSON.parse(scenario.configText), { tag: scenario.pinTag, commit: PIN_COMMIT })
      .path,
  }));
}

const pathScenarios = pathScenariosOf();

function expectedPath(scenario: PathScenario): unknown {
  return oraclePath(JSON.parse(scenario.configText), scenario.pinTag);
}

test(`choosePath takes the oracle's path on all ${pathScenarios.length} scenarios`, (t) => {
  const counts = oracleAnswerCounts(pathScenarios, expectedPath);
  t.diagnostic(`choosePath scenarios compared: ${pathScenarios.length}`);
  t.diagnostic(`oracle answers: ${JSON.stringify(Object.fromEntries(counts))}`);
  assertReached(counts, [
    { path: 'route' },
    { refused: 'review_unconfigured' },
    { refused: 'pin_without_review' },
    { path: 'review' },
  ]);
  const differences = differencesOf(pathScenarios, {
    describe: (scenario) => `pin ${scenario.pinTag}, configuration ${scenario.configText}`,
    expected: expectedPath,
    actual: actualPath,
  });
  assertNoDifference(differences, pathScenarios.length);
});

// authorFamily: "The authors file".

interface FamilyScenario {
  readonly configText: string;
  readonly author: ReviewAuthor;
}

const AUTHORS: readonly ReviewAuthor[] = ['claude', 'codex', 'antigravity'];

/** Model profile entries: zero to three of them form the `models` list. */
const MODEL_ENTRIES: readonly unknown[] = [
  { provider: 'anthropic', family: 'claude' },
  { provider: 'openai', family: 'gpt' },
  { provider: 'google', family: 'gemini' },
  { provider: 'google', family: 'other' },
  { provider: 'anthropic', family: 'f', model: 'model-a' },
  { provider: 'anthropic', family: 'f', model: 'model-b' },
  { provider: 'anthropic', family: 'g' },
  { provider: 'openai', family: 'h' },
  { provider: 'openai', family: 'f' },
  { provider: 'other', family: 'g' },
  { provider: 'other', family: 7 },
  { provider: 'anthropic', family: 7 },
  { provider: 'openai', family: null },
  { provider: 'anthropic' },
  { provider: 'openai', family: ['h'] },
  { provider: 'Anthropic', family: 'h' },
  { provider: 'openai ', family: 'g' },
  { family: 'g' },
  { provider: null, family: 'g' },
  { provider: ['openai'], family: 'g' },
  { provider: 'anthropic', family: 'F' },
  { provider: 'openai', family: '' },
  null,
  'anthropic',
  3,
  ['openai', 'h'],
];

const PROFILE_LIST = [
  { provider: 'anthropic', family: 'f' },
  { provider: 'openai', family: 'h' },
];

/** Configurations without a `models` list where the note reads it. */
const CONFIGS_WITHOUT_MODEL_LIST: readonly unknown[] = [
  null,
  5,
  'models',
  true,
  [],
  [{ models: PROFILE_LIST }],
  {},
  { models: null },
  { models: 5 },
  { models: 'anthropic' },
  { models: true },
  { models: {} },
  { profiles: PROFILE_LIST },
  { Models: PROFILE_LIST },
  { delivery: { models: PROFILE_LIST } },
];

function familyScenariosOf(): readonly FamilyScenario[] {
  const configs = [
    ...listsFrom(MODEL_ENTRIES, 3).map((models) => ({ schemaVersion: 5, models })),
    ...CONFIGS_WITHOUT_MODEL_LIST,
  ];
  return configs.flatMap((config) =>
    AUTHORS.map((author) => ({ configText: JSON.stringify(config), author })),
  );
}

const familyScenarios = familyScenariosOf();

function expectedFamily(scenario: FamilyScenario): unknown {
  return oracleFamily(JSON.parse(scenario.configText), scenario.author);
}

test(`authorFamily names the oracle's family on all ${familyScenarios.length} scenarios`, (t) => {
  const counts = oracleAnswerCounts(familyScenarios, expectedFamily);
  t.diagnostic(`authorFamily scenarios compared: ${familyScenarios.length}`);
  t.diagnostic(`oracle answers: ${JSON.stringify(Object.fromEntries(counts))}`);
  assertReached(counts, [
    { refused: 'author_family_unknown' },
    { family: 'claude' },
    { family: 'gpt' },
    { family: 'gemini' },
  ]);
  const differences = differencesOf(familyScenarios, {
    describe: (scenario) => `author ${scenario.author}, configuration ${scenario.configText}`,
    expected: expectedFamily,
    actual: (scenario) =>
      answerOf(() => ({ family: authorFamily(JSON.parse(scenario.configText), scenario.author) })),
  });
  assertNoDifference(differences, familyScenarios.length);
});

// repositoryNameOf: the `origin` bullet of "The review path".

interface OriginParts {
  readonly lead: string;
  readonly scheme: string;
  readonly host: string;
  readonly separator: string;
  readonly owner: string;
  readonly between: string;
  readonly name: string;
  readonly suffix: string;
  readonly slash: string;
  readonly tail: string;
  readonly trail: string;
}

type Domains<T> = { readonly [K in keyof T]: readonly T[K][] };

const PLAIN_ORIGIN: OriginParts = {
  lead: '',
  scheme: 'https://',
  host: 'github.com',
  separator: '/',
  owner: 'example-org',
  between: '/',
  name: 'example-repo',
  suffix: '',
  slash: '',
  tail: '',
  trail: '',
};

/** White space the note trims: blanks, tabs and line breaks. */
const WHITE_SPACE: readonly string[] = ['', ' ', '\t', '\n', '\r\n', ' \t \n'];

const ORIGIN_DOMAINS: Domains<OriginParts> = {
  lead: WHITE_SPACE,
  scheme: [
    'https://',
    'ssh://git@',
    'git@',
    'http://',
    'ssh://',
    'git://',
    'HTTPS://',
    'Git@',
    'SSH://git@',
    'file://',
    '',
    'https://git@',
    'ssh://user@',
    'user@',
    'git+ssh://git@',
    'https:/',
    'https:',
    '//',
  ],
  host: [
    'github.com',
    'GitHub.com',
    'GITHUB.COM',
    'gitlab.com',
    'github.com.',
    'www.github.com',
    'api.github.com',
    'github.co',
    'git-hub.com',
    'example.org',
    'githubXcom',
    'github',
    'github.com:443',
    'gi thub.com',
    '',
    'github_com',
    'localhost',
  ],
  separator: ['/', ':', '//', '::', '', '\\', ':/', '/:'],
  owner: [
    'example-org',
    'o',
    'O',
    'Example.Org_1',
    '0',
    '-',
    '_',
    '.',
    '..',
    'org.git',
    '',
    'example org',
    'example@org',
    'example~org',
    'example%20org',
    'example+org',
    'ex\u00e4mple-org',
    '.git',
  ],
  between: ['/', '', '//', ':', '\\'],
  name: [
    'example-repo',
    'r',
    'R',
    'repo.name',
    'r_1',
    '-',
    '_',
    '.',
    '..',
    'repo.GIT',
    'repo.gi',
    'repo.gitx',
    'git',
    '',
    'example repo',
    'repo?x',
    'repo#x',
    'repo+x',
    'rep\u00f6',
    '.git',
    'repo.git',
    '.git.git',
  ],
  suffix: ['', '.git', '.GIT', '.Git', '.gitt', '.git.git'],
  slash: ['', '/', '//', '\\'],
  tail: ['', '/extra', '/tree/main', '?ref=main', '#readme', ':22', '/.git', ' extra', '\nmore'],
  trail: WHITE_SPACE,
};

/** Whole origins chosen by hand, on top of the generated ones. */
const PICKED_ORIGINS: readonly string[] = [
  'https://github.com/example-org/example-repo.git',
  'git@github.com:example-org/example-repo.git',
  'ssh://git@github.com/example-org/example-repo.git',
  'ssh://git@github.com:example-org/example-repo',
  'https://github.com:example-org/example-repo',
  'git@github.com/example-org/example-repo',
  'ssh://git@github.com:22/example-org/example-repo',
  // Built at run time: a URL with credentials in the source would withhold this file from reviews.
  ['https://user', 'invented@github.com/example-org/example-repo'].join(':'),
  'https://github.com/example-org/example-repo/',
  'https://github.com/example-org/example-repo.git/',
  'https://github.com/example-org/example-repo/.git',
  'https://github.com/example-org',
  'https://github.com/example-org/',
  'https://github.com/',
  'https://github.com',
  'github.com/example-org/example-repo',
  'example-org/example-repo',
  '',
  '   ',
  '\n',
  'https://github.com/example-org/example-repo\n',
  ' \t git@GITHUB.com:example-org/example-repo.git \r\n',
  'https://github.com/example-org/example-repo https://github.com/example-org/other',
  'https://github.com/example-org/example-repo\nhttps://github.com/example-org/other',
  'https://github.com/example-org/example-repo.git.',
  'https://github.com/Example-Org/Example-Repo',
  'https://github.com/-/-',
  'https://github.com/./.',
  'https://github.com/../..',
  'https://github.com/example-org/..git',
  'git@github.com:example-org/example-repo.git/',
  'git@github.com::example-org/example-repo',
  'https://github.com/example-org/example-repo.git.x',
  // "One trailing `.git` is not part of the name as long as a name remains"
  'https://github.com/example-org/.git',
  'https://github.com/example-org/.git/',
  'git@github.com:example-org/.git',
  'ssh://git@github.com/example-org/.git/',
  'https://github.com/example-org/.git.git',
  'https://github.com/example-org/.git.git.git',
  'https://github.com/example-org/repo.git.git',
  'git@github.com:example-org/repo.git.git/',
  'https://github.com/example-org/repo.git.git.git',
  'https://github.com/.git/.git',
  'https://github.com/.git/repo.git',
  'https://github.com/example-org/.GIT',
  'https://github.com/example-org/x.git',
  'https://github.com/example-org/.gitx',
  'https://github.com/example-org/.git//',
  'https://github.com/example-org//.git',
  // "Owner and name are ASCII letters, digits, `_`, `.` and `-`, at least one character each."
  'https://github.com/ex\u00e4mple-org/example-repo',
  'https://github.com/example-org/rep\u00f6',
  'https://github.com/example-org/rep\u00f6.git',
  'git@github.com:\u00c9XAMPLE/example-repo',
  'https://github.com/example-org/repo\u0131',
  'https://github.com/example-org/repo\uff41',
  'https://github.com/example-org/repo\u0660',
];

function originText(parts: OriginParts): string {
  return [
    parts.lead,
    parts.scheme,
    parts.host,
    parts.separator,
    parts.owner,
    parts.between,
    parts.name,
    parts.suffix,
    parts.slash,
    parts.tail,
    parts.trail,
  ].join('');
}

type Change<T> = (record: T) => T;

function changesByField<T extends object>(domains: Domains<T>): readonly (readonly Change<T>[])[] {
  return (Object.keys(domains) as (keyof T)[]).map((field) =>
    domains[field].map((value) => (record: T): T => ({ ...record, [field]: value })),
  );
}

/** The baseline with every value of one field, and every pair of values of two fields, set. */
function pairsFrom<T extends object>(baseline: T, domains: Domains<T>): readonly T[] {
  const changes = changesByField(domains);
  return changes.flatMap((fieldChanges, index) =>
    changes
      .slice(index + 1)
      .flatMap((otherChanges) =>
        fieldChanges.flatMap((change) => otherChanges.map((other) => other(change(baseline)))),
      ),
  );
}

/** The baseline with every combination of the values of `fields` set. */
function crossFrom<T extends object>(
  baseline: T,
  domains: Domains<T>,
  fields: readonly (keyof T)[],
): readonly T[] {
  return fields.reduce<readonly T[]>(
    (records, field) =>
      records.flatMap((record) => domains[field].map((value) => ({ ...record, [field]: value }))),
    [baseline],
  );
}

/** Generated and picked origins. */
function originScenariosOf(): readonly string[] {
  return distinct(
    [
      ...pairsFrom(PLAIN_ORIGIN, ORIGIN_DOMAINS).map(originText),
      ...crossFrom(PLAIN_ORIGIN, ORIGIN_DOMAINS, ['scheme', 'host', 'separator']).map(originText),
      ...crossFrom(PLAIN_ORIGIN, ORIGIN_DOMAINS, ['lead', 'suffix', 'slash', 'tail', 'trail']).map(
        originText,
      ),
      ...crossFrom(PLAIN_ORIGIN, ORIGIN_DOMAINS, ['owner', 'name', 'suffix']).map(originText),
      ...PICKED_ORIGINS,
    ],
    (url) => url,
  );
}

const originScenarios = originScenariosOf();

test(`repositoryNameOf reads the oracle's owner/name on all ${originScenarios.length} scenarios`, (t) => {
  const counts = oracleAnswerCounts(originScenarios, oracleRepositoryName);
  t.diagnostic(
    `origins the oracle refuses: ${counts.get(JSON.stringify({ refused: 'origin_not_github' }))}`,
  );
  assertReached(counts, [
    { refused: 'origin_not_github' },
    { name: 'example-org/example-repo' },
    { name: 'example-org/example-repo.GIT' },
    { name: '../..' },
    { name: 'example-org/.git' },
    { name: 'example-org/repo.git' },
    { name: 'example-org/.git.git' },
    { name: '.git/repo' },
  ]);
  const differences = differencesOf(originScenarios, {
    describe: (url) => `origin ${JSON.stringify(url)}`,
    expected: oracleRepositoryName,
    actual: (url) => answerOf(() => ({ name: repositoryNameOf(url) })),
  });
  t.diagnostic(`repositoryNameOf scenarios compared: ${originScenarios.length}`);
  assertNoDifference(differences, originScenarios.length);
});

// reviewPathFailure: "No silent fallback".

interface FailureScenario {
  readonly path: StarterPath;
  readonly check: boolean;
  readonly exit: number;
}

const PATHS: readonly StarterPath[] = ['route', 'review'];
const CHECKS: readonly boolean[] = [false, true];
const EXITS: readonly number[] = [
  ...Array.from({ length: 601 }, (_, index) => index - 300),
  1000,
  65535,
  2 ** 31 - 1,
  -(2 ** 31),
];

const failureScenarios: readonly FailureScenario[] = PATHS.flatMap((path) =>
  CHECKS.flatMap((check) => EXITS.map((exit) => ({ path, check, exit }))),
);

function expectedFailure(scenario: FailureScenario): unknown {
  return oracleFailure(scenario.path, scenario.check, scenario.exit);
}

test(`reviewPathFailure marks the oracle's failures on all ${failureScenarios.length} scenarios`, (t) => {
  assertReached(oracleAnswerCounts(failureScenarios, expectedFailure), [
    null,
    'review_path_failed',
  ]);
  const differences = differencesOf(failureScenarios, {
    describe: (scenario) => JSON.stringify(scenario),
    expected: expectedFailure,
    actual: (scenario) =>
      answerOf(() => reviewPathFailure(scenario.path, scenario.check, scenario.exit)),
  });
  t.diagnostic(`reviewPathFailure scenarios compared: ${failureScenarios.length}`);
  assertNoDifference(differences, failureScenarios.length);
});

// chooseRole: "The role".

interface RoleScenario {
  readonly configText: string;
  readonly author: ReviewAuthor;
  readonly path: StarterPath;
}

interface Assignment {
  readonly role: string;
  readonly profiles: readonly string[];
}

/** Model profiles; a Claude author's family is `claude`, a Codex author's `gpt`, unless varied. */
const CLAUDE_MODEL = { id: 'a1', provider: 'anthropic', family: 'claude' };
const GPT_MODEL = { id: 'o1', provider: 'openai', family: 'gpt' };
const GOOGLE_MODEL = { id: 'g1', provider: 'google', family: 'gemini' };
const THIRD_MODEL = { id: 'x1', provider: 'other', family: 'third' };
const SECOND_CLAUDE_MODEL = { id: 'a2', provider: 'anthropic', family: 'claude' };
const SECOND_GPT_MODEL = { id: 'o2', provider: 'openai', family: 'gpt' };
const NUMBERED_GPT_MODEL = { id: 5, provider: 'openai', family: 'gpt' };
/** Model profiles that take the `id` of another provider's model. */
const GPT_ID_OF_CLAUDE = { id: 'o1', provider: 'anthropic', family: 'claude' };
const CLAUDE_ID_OF_GPT = { id: 'a1', provider: 'openai', family: 'gpt' };

/** `models` lists crossed with every assignment; undefined drops the key from the JSON text. */
const MODEL_LISTS: readonly unknown[] = [
  [CLAUDE_MODEL, GOOGLE_MODEL, GPT_MODEL],
  [CLAUDE_MODEL, GPT_MODEL],
  [CLAUDE_MODEL, GPT_MODEL, THIRD_MODEL, SECOND_CLAUDE_MODEL, SECOND_GPT_MODEL, NUMBERED_GPT_MODEL],
  [CLAUDE_MODEL, GPT_MODEL, { ...THIRD_MODEL, family: 'claude' }, SECOND_GPT_MODEL],
  [CLAUDE_MODEL, { ...GPT_MODEL, family: 'claude' }, THIRD_MODEL],
  [{ ...CLAUDE_MODEL, family: 'shared' }, { ...GPT_MODEL, family: 'shared' }, THIRD_MODEL],
  [GPT_ID_OF_CLAUDE, CLAUDE_ID_OF_GPT, CLAUDE_MODEL, GPT_MODEL, THIRD_MODEL],
  [CLAUDE_MODEL, GPT_MODEL, THIRD_MODEL, GPT_ID_OF_CLAUDE, CLAUDE_ID_OF_GPT],
  [CLAUDE_MODEL, THIRD_MODEL],
  [GPT_MODEL, THIRD_MODEL],
  [CLAUDE_MODEL, { id: 'o1', provider: 'openai' }, THIRD_MODEL],
  undefined,
  [null, 'a1', ['o1'], 7, CLAUDE_MODEL, GPT_MODEL, THIRD_MODEL],
];

/** The assignments of a configuration under which every author passes on both paths. */
const ALLOWED_ASSIGNMENTS: readonly Assignment[] = [
  { role: 'review-of-antigravity', profiles: ['o1'] },
  { role: 'review', profiles: ['a1', 'o1'] },
  { role: 'review-of-claude', profiles: ['o1'] },
  { role: 'review-of-codex', profiles: ['a1'] },
];

/** `profiles` of the varied role's assignment; undefined drops the key from the JSON text. */
const PROFILE_VARIANTS: readonly unknown[] = [
  ['g1'],
  ['o1', 'g1', 'a1'],
  ['g1', 'a1'],
  ['a1', 'o1'],
  ['o1', 'a1'],
  ['o1'],
  ['a1'],
  ['x1'],
  ['o1', 'x1'],
  ['a1', 'x1'],
  ['a1', 'o1', 'x1'],
  ['o2'],
  ['a1', 'o2'],
  ['o1', 'zz'],
  ['zz', 'a1', 'o1'],
  ['o1', 'o1'],
  ['O1'],
  ['o1 '],
  [5],
  [null],
  [['o1']],
  [{ id: 'o1' }],
  [],
  undefined,
  null,
  'o1',
  { 0: 'o1', length: 1 },
];

function assignment(role: unknown, profiles: unknown): Record<string, unknown> {
  return { role, profiles };
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** An assignment list with the varied role's `profiles` set, given the other roles' assignments. */
type AssignmentPattern = (
  varied: Assignment,
  profiles: unknown,
  others: readonly Assignment[],
) => readonly unknown[];

const ASSIGNMENT_PATTERNS: readonly AssignmentPattern[] = [
  (varied, profiles, others) => [assignment(varied.role, profiles), ...others],
  (varied, profiles, others) => [...others, assignment(varied.role, profiles)],
  // "Its first entry that is an object with that `role`" decides, before or after an allowed one.
  (varied, profiles, others) => [assignment(varied.role, profiles), ...others, varied],
  (varied, profiles, others) => [varied, assignment(varied.role, profiles), ...others],
  // Entries that are no objects or name no such role come first.
  (varied, profiles, others) => [
    null,
    varied.role,
    [varied.role],
    7,
    { ...varied, role: capitalized(varied.role) },
    assignment(`${varied.role} `, []),
    { profiles: varied.profiles },
    { ...varied, role: [varied.role] },
    { Role: varied.role, profiles: varied.profiles },
    ...others,
    assignment(varied.role, profiles),
  ],
];

/** Each role's assignment missing, or in each pattern with each `profiles` variant. */
function variedAssignmentLists(): readonly unknown[] {
  return ALLOWED_ASSIGNMENTS.flatMap((varied) => {
    const others = ALLOWED_ASSIGNMENTS.filter((other) => other !== varied);
    return [
      others,
      ...ASSIGNMENT_PATTERNS.flatMap((pattern) =>
        PROFILE_VARIANTS.map((profiles) => pattern(varied, profiles, others)),
      ),
    ];
  });
}

/** Lists that hold no assignment where the note reads it. */
const LISTS_WITHOUT_ASSIGNMENT: readonly unknown[] = [
  [],
  [ALLOWED_ASSIGNMENTS],
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({ role, Profiles: profiles })),
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({ role, profile: profiles })),
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({ name: role, profiles })),
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({ role, profiles: profiles.join(',') })),
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({
    role,
    profiles: profiles.map((id) => ({ id })),
  })),
  ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => ({ role: role.toUpperCase(), profiles })),
];

/** `router` values without an `assignments` list; undefined drops the key from the JSON text. */
const ROUTERS_WITHOUT_LIST: readonly unknown[] = [
  undefined,
  null,
  'router',
  7,
  true,
  [],
  [{ assignments: ALLOWED_ASSIGNMENTS }],
  {},
  { assignments: null },
  { assignments: 'review' },
  { assignments: 7 },
  { assignments: {} },
  { assignments: ALLOWED_ASSIGNMENTS[0] },
  {
    assignments: Object.fromEntries(
      ALLOWED_ASSIGNMENTS.map(({ role, profiles }) => [role, { profiles }]),
    ),
  },
  { assignments: { ...ALLOWED_ASSIGNMENTS, length: ALLOWED_ASSIGNMENTS.length } },
  { Assignments: ALLOWED_ASSIGNMENTS },
  { assignment: ALLOWED_ASSIGNMENTS },
  { roles: ALLOWED_ASSIGNMENTS },
];

function routersOf(): readonly unknown[] {
  return [
    ...ROUTERS_WITHOUT_LIST,
    ...[...LISTS_WITHOUT_ASSIGNMENT, ...variedAssignmentLists()].map((assignments) => ({
      assignments,
    })),
  ];
}

const OTHER_FAMILY_ENTRY = { role: 'review', policy: 'other-family' };
const CROSS_FAMILY_REVIEW = { familyPolicy: [OTHER_FAMILY_ENTRY] };
const CROSS_FAMILY_MODE_REVIEW = { familyPolicy: [OTHER_FAMILY_ENTRY], familyMode: 'cross-family' };
const SINGLE_FAMILY_REVIEW = { familyPolicy: [OTHER_FAMILY_ENTRY], familyMode: 'single-family' };
const ANY_POLICY_REVIEW = { familyPolicy: [{ role: 'review', policy: 'any' }] };

/** `models` slots: Claude's, GPT's and one more model profile, the extra one first or last. */
const CLAUDE_SLOT: readonly unknown[] = [
  CLAUDE_MODEL,
  { ...CLAUDE_MODEL, family: 'shared' },
  { ...CLAUDE_MODEL, family: 7 },
  { id: 'a1', provider: 'anthropic' },
  undefined,
];
const GPT_SLOT: readonly unknown[] = [
  GPT_MODEL,
  { ...GPT_MODEL, family: 'shared' },
  { ...GPT_MODEL, family: null },
  { ...GPT_MODEL, family: 'claude' },
  undefined,
];
const EXTRA_SLOT: readonly unknown[] = [
  undefined,
  THIRD_MODEL,
  { ...THIRD_MODEL, family: 'claude' },
  { ...THIRD_MODEL, family: 'gpt' },
  SECOND_CLAUDE_MODEL,
  { ...SECOND_CLAUDE_MODEL, family: 'claude-2' },
  SECOND_GPT_MODEL,
  { ...SECOND_GPT_MODEL, family: 'gpt-2' },
  GPT_ID_OF_CLAUDE,
  CLAUDE_ID_OF_GPT,
  { ...GPT_MODEL, family: 'claude' },
  null,
  'o1',
  ['o1', 'openai', 'gpt'],
  NUMBERED_GPT_MODEL,
  { ...GPT_MODEL, id: 'O1' },
  { provider: 'openai', family: 'gpt' },
  { ...GPT_MODEL, provider: 'Openai' },
  { id: 'o1' },
];

/** `models` values that are no list; undefined drops the key from the JSON text. */
const MODELS_WITHOUT_LIST: readonly unknown[] = [
  undefined,
  null,
  'a1',
  7,
  {},
  { a1: CLAUDE_MODEL, o1: GPT_MODEL },
  { 0: CLAUDE_MODEL, 1: GPT_MODEL, length: 2 },
];

function slottedModelLists(): readonly unknown[] {
  const lists = CLAUDE_SLOT.flatMap((claude) =>
    GPT_SLOT.flatMap((gpt) =>
      EXTRA_SLOT.flatMap((extra) => [
        [extra, claude, gpt],
        [claude, gpt, extra],
      ]),
    ),
  );
  return [
    ...lists.map((list) => list.filter((entry) => entry !== undefined)),
    ...MODELS_WITHOUT_LIST,
  ];
}

/** Assignments crossed with every slotted `models` list. */
const ROUTERS_OVER_MODELS: readonly unknown[] = [
  { assignments: ALLOWED_ASSIGNMENTS },
  {
    assignments: [
      assignment('review', ['a1', 'o1', 'x1']),
      assignment('review-of-claude', ['o1', 'x1']),
      assignment('review-of-codex', ['a1', 'x1']),
    ],
  },
  {
    assignments: [
      assignment('review', ['a2', 'o2', 'a1', 'o1']),
      assignment('review-of-claude', ['o2', 'o1']),
      assignment('review-of-codex', ['a2', 'a1']),
    ],
  },
  {
    assignments: [
      assignment('review', ['a1', 5]),
      assignment('review-of-claude', [5]),
      assignment('review-of-codex', ['a1']),
    ],
  },
];

/** `familyPolicy` values; undefined drops the key from the JSON text. */
const FAMILY_POLICIES: readonly unknown[] = [
  [OTHER_FAMILY_ENTRY],
  [{ role: 'review', policy: 'other-model' }],
  [{ role: 'review', policy: 'any' }],
  [{ role: 'review', policy: 'Other-family' }],
  [{ role: 'review', policy: 'other-family ' }],
  [{ role: 'review', policy: 'other_family' }],
  [{ role: 'review' }],
  [{ role: 'review', policy: null }],
  [{ role: 'review', policy: ['other-family'] }],
  [{ role: 'review', policy: { family: 'other' } }],
  [{ role: 'Review', policy: 'other-family' }],
  [
    { role: 'review-of-claude', policy: 'other-family' },
    { role: 'review-of-codex', policy: 'other-family' },
  ],
  [{ policy: 'other-family' }],
  [null, 'review', ['review', 'other-family'], 7, OTHER_FAMILY_ENTRY],
  [
    { role: 'review-of-claude', policy: 'any' },
    { role: 'Review', policy: 'any' },
    OTHER_FAMILY_ENTRY,
  ],
  [OTHER_FAMILY_ENTRY, { role: 'review', policy: 'any' }],
  [{ role: 'review', policy: 'other-model' }, OTHER_FAMILY_ENTRY],
  [{ role: 'review', policy: 'any' }, OTHER_FAMILY_ENTRY],
  [{ role: 'review', policy: 'Other-family' }, OTHER_FAMILY_ENTRY],
  [],
  undefined,
  null,
  'other-family',
  OTHER_FAMILY_ENTRY,
  { review: 'other-family' },
];

/** `familyMode` values; undefined drops the key, which the note allows. */
const FAMILY_MODES: readonly unknown[] = [
  undefined,
  'cross-family',
  'single-family',
  null,
  'Cross-family',
  'cross-family ',
  'cross_family',
  '',
  7,
  true,
  ['cross-family'],
  { mode: 'cross-family' },
];

/** `review` values that are no object holding the policy; undefined drops the key. */
const REVIEWS_WITHOUT_POLICY: readonly unknown[] = [
  undefined,
  null,
  'review',
  7,
  true,
  [],
  [CROSS_FAMILY_REVIEW],
  { FamilyPolicy: [OTHER_FAMILY_ENTRY] },
  { policies: [OTHER_FAMILY_ENTRY] },
  { familyPolicies: [OTHER_FAMILY_ENTRY] },
];

function reviewsOf(): readonly unknown[] {
  return [
    ...REVIEWS_WITHOUT_POLICY,
    ...FAMILY_POLICIES.flatMap((familyPolicy) =>
      FAMILY_MODES.map((familyMode) => ({ familyPolicy, familyMode })),
    ),
  ];
}

/** Assignments and `models` lists crossed with every `review` value. */
const ROUTERS_UNDER_POLICIES: readonly unknown[] = [
  { assignments: ALLOWED_ASSIGNMENTS },
  { assignments: [] },
  {
    assignments: [
      assignment('review', ['a1', 'o1', 'x1']),
      assignment('review-of-claude', ['o1']),
      assignment('review-of-codex', ['a1']),
    ],
  },
];
const MODELS_UNDER_POLICIES: readonly unknown[] = [
  [CLAUDE_MODEL, GPT_MODEL, THIRD_MODEL],
  [
    { ...CLAUDE_MODEL, family: 'shared' },
    { ...GPT_MODEL, family: 'shared' },
  ],
  [CLAUDE_MODEL, THIRD_MODEL],
  undefined,
];

const ALLOWED_CONFIG = {
  schemaVersion: 5,
  models: [CLAUDE_MODEL, GPT_MODEL],
  router: { assignments: ALLOWED_ASSIGNMENTS },
  review: CROSS_FAMILY_REVIEW,
};

/** Configurations that are no object or hold the parts where the note does not read them. */
const MISPLACED_CONFIGS: readonly unknown[] = [
  null,
  5,
  'config',
  true,
  [],
  [ALLOWED_CONFIG],
  { ...ALLOWED_CONFIG, router: undefined, assignments: ALLOWED_ASSIGNMENTS },
  {
    ...ALLOWED_CONFIG,
    models: undefined,
    router: { ...ALLOWED_CONFIG.router, models: ALLOWED_CONFIG.models },
  },
  { ...ALLOWED_CONFIG, models: undefined, Models: ALLOWED_CONFIG.models },
  { ...ALLOWED_CONFIG, review: undefined, familyPolicy: [OTHER_FAMILY_ENTRY] },
  { ...ALLOWED_CONFIG, review: { router: CROSS_FAMILY_REVIEW } },
];

function configsOf(
  routers: readonly unknown[],
  modelLists: readonly unknown[],
  reviews: readonly unknown[],
): readonly unknown[] {
  return routers.flatMap((router) =>
    modelLists.flatMap((models) =>
      reviews.map((review) => ({ schemaVersion: 5, models, router, review })),
    ),
  );
}

function roleScenariosOf(): readonly RoleScenario[] {
  const configs = [
    ...configsOf(routersOf(), MODEL_LISTS, [CROSS_FAMILY_REVIEW, ANY_POLICY_REVIEW]),
    ...configsOf(ROUTERS_OVER_MODELS, slottedModelLists(), [
      CROSS_FAMILY_MODE_REVIEW,
      SINGLE_FAMILY_REVIEW,
    ]),
    ...configsOf(ROUTERS_UNDER_POLICIES, MODELS_UNDER_POLICIES, reviewsOf()),
    ...MISPLACED_CONFIGS,
  ];
  const configTexts = distinct(
    configs.map((config) => JSON.stringify(config)),
    (text) => text,
  );
  return configTexts.flatMap((configText) =>
    AUTHORS.flatMap((author) => PATHS.map((path) => ({ configText, author, path }))),
  );
}

const roleScenarios = roleScenariosOf();

function expectedRole(scenario: RoleScenario): unknown {
  return oracleRole(JSON.parse(scenario.configText), scenario.author, scenario.path);
}

test(`chooseRole takes the oracle's role on all ${roleScenarios.length} scenarios`, (t) => {
  const counts = oracleAnswerCounts(roleScenarios, expectedRole);
  t.diagnostic(`chooseRole scenarios compared: ${roleScenarios.length}`);
  t.diagnostic(`oracle answers: ${JSON.stringify(Object.fromEntries(counts))}`);
  assertReached(counts, [
    { refused: 'reviewer_not_allowed' },
    { refused: 'review_role_unconfigured' },
    { refused: 'author_family_unknown' },
    { role: 'review' },
    { role: 'review-of-claude' },
    { role: 'review-of-codex' },
    { role: 'review-of-antigravity' },
  ]);
  const differences = differencesOf(roleScenarios, {
    describe: (scenario) =>
      `author ${scenario.author}, path ${scenario.path}, configuration ${scenario.configText}`,
    expected: expectedRole,
    actual: (scenario) =>
      answerOf(() => ({
        role: chooseRole(JSON.parse(scenario.configText), scenario.author, scenario.path),
      })),
  });
  assertNoDifference(differences, roleScenarios.length);
});
