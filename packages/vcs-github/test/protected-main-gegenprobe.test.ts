// Independent counter-test for a protected default branch without a merge queue (V1.111).
// Every expected value comes from the acceptance text and was written without reading the adapter.
// The oracle below states the text: which rules leave the landing to Temrax, and which merge methods
// remain where it hands over. The commits are real, GitHub is the fake of `support/world.ts`.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adapter,
  branchRules,
  classicRule,
  landingAnswer,
  ok,
  platform,
  pullParameters,
  records,
} from './support/world.ts';

type Method = 'squash' | 'merge' | 'rebase';
interface Rule {
  readonly type: string;
  readonly parameters: null | {
    readonly allowedMergeMethods?: readonly string[] | null;
    readonly requiredStatusChecks?: readonly object[];
  };
}
interface Row {
  readonly rules: readonly Rule[];
  /** How many more rules GitHub counts than it lists. */
  readonly unlisted: number;
  /** No classic protection, one that this account cannot read, or the options that are on. */
  readonly classic: 'none' | 'unseen' | readonly string[];
  /** The merge methods that the repository's settings allow. */
  readonly settings: readonly Method[];
}

// The text.

/** "Every rule is of one of the types": an update that is never forced cannot break these. */
const HARMLESS = ['CREATION', 'DELETION', 'NON_FAST_FORWARD'];
/** "Squash before merge before rebase." */
const ORDER: readonly Method[] = ['squash', 'merge', 'rebase'];

/** "One commit on top of the base", and "a merge of the base", which brings two commits. */
const HEADS = [
  { commits: 1, merge: false },
  { commits: 2, merge: true },
] as const;

function oracle({ rules, unlisted, classic, settings }: Row, at = 0): string {
  const asked = typeof classic === 'string' ? [] : classic;
  const { commits, merge } = HEADS[at % 2]!;
  // "Only commits that the settings let into the branch as they are."
  const asTheyAre =
    settings.includes('merge') ||
    (!merge && (settings.includes('rebase') || (settings.includes('squash') && commits === 1)));
  const lands =
    asTheyAre &&
    rules.every((rule) => HARMLESS.includes(rule.type)) &&
    unlisted === 0 &&
    classic !== 'unseen' &&
    asked.length === 0;
  if (lands) return 'lands';
  const linear =
    asked.includes('requiresLinearHistory') ||
    rules.some((rule) => rule.type === 'REQUIRED_LINEAR_HISTORY');
  const signed =
    asked.includes('requiresCommitSignatures') ||
    rules.some((rule) => rule.type === 'REQUIRED_SIGNATURES');
  const lists = rules
    .filter((rule) => rule.type === 'PULL_REQUEST')
    .map((rule) => rule.parameters?.allowedMergeMethods ?? null);
  const methods = ORDER.filter(
    (method) =>
      settings.includes(method) &&
      !(linear && method === 'merge') &&
      !(signed && method === 'rebase') &&
      lists.every((list) => list === null || list.includes(method.toUpperCase())),
  );
  return `hands over: ${methods.join(' ') || 'no method'}`;
}

// The rows.

const OTHER_TYPES = `UPDATE REQUIRED_LINEAR_HISTORY MERGE_QUEUE REQUIRED_REVIEW_THREAD_RESOLUTION
  REQUIRED_DEPLOYMENTS REQUIRED_SIGNATURES PULL_REQUEST REQUIRED_STATUS_CHECKS
  REQUIRED_WORKFLOW_STATUS_CHECKS AUTHORIZATION TAG MERGE_QUEUE_LOCKED_REF LOCK_BRANCH MAX_REF_UPDATES
  COMMIT_MESSAGE_PATTERN COMMIT_AUTHOR_EMAIL_PATTERN COMMITTER_EMAIL_PATTERN BRANCH_NAME_PATTERN
  TAG_NAME_PATTERN WORKFLOWS WORKFLOW_UPDATES CODE_SCANNING CODE_QUALITY CODE_COVERAGE
  COPILOT_CODE_REVIEW LICENSE_COMPLIANCE_SCANNING FILE_PATH_RESTRICTION MAX_FILE_PATH_LENGTH
  FILE_EXTENSION_RESTRICTION MAX_FILE_SIZE SECRET_SCANNING UNKNOWN`.split(/\s+/);
/** Types that this version does not know: a new one, near misses and a name every object carries. */
const UNKNOWN_TYPES = [
  'EXAMPLE_FUTURE_RULE',
  'CREATIONS',
  'NON_FAST_FORWARD_2',
  'creation',
  'constructor',
];
/** The options that ask for something. The other fields say more about one of them. */
const OPTIONS = Object.entries(classicRule())
  .filter(([name, value]) => value === false && name !== 'requiresCodeOwnerReviews')
  .map(([name]) => name);

const rule = (type: string, parameters: Rule['parameters'] = null): Rule => ({ type, parameters });
const row = (part: Partial<Row>): Row => ({
  rules: [],
  unlisted: 0,
  classic: 'none',
  settings: ORDER,
  ...part,
});
const subsets = <T>(items: readonly T[]): T[][] =>
  items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);
/** The parameters GitHub can give for a rule of this type. */
const forms = (type: string): Rule['parameters'][] => [
  null,
  type === 'PULL_REQUEST'
    ? pullParameters(null)
    : type === 'REQUIRED_STATUS_CHECKS'
      ? { requiredStatusChecks: [{ context: 'build' }] }
      : {},
];

/** Each type alone, and behind a harmless rule, before it or between two. */
const eachType = (types: readonly string[]): Row[] =>
  types.flatMap((type, index) => {
    const [one = '', two = ''] = [HARMLESS[index % 3], HARMLESS[(index + 1) % 3]];
    const mixed =
      [
        [one, type],
        [type, one],
        [one, type, two],
      ][index % 3] ?? [];
    return [
      row({ rules: [rule(type, forms(type)[index % 2])] }),
      row({ rules: mixed.map((name) => rule(name)) }),
    ];
  });

function typeRows(): Row[] {
  const harmless = subsets(HARMLESS).map((some) => some.map((type) => rule(type)));
  return [
    ...eachType([...HARMLESS, ...OTHER_TYPES]),
    ...[...HARMLESS, 'PULL_REQUEST'].flatMap((type) =>
      forms(type).map((form) => row({ rules: [rule(type, form)] })),
    ),
    // Two rulesets can hold the same rule.
    ...HARMLESS.map((type) => row({ rules: [rule(type), rule(type)] })),
    ...harmless.flatMap((rules) =>
      (['none', 'unseen', []] as const).map((classic) => row({ rules, classic })),
    ),
    ...harmless.flatMap((rules) => [1, 100].map((unlisted) => row({ rules, unlisted }))),
    row({ classic: [], unlisted: 1 }),
    row({ classic: 'unseen', unlisted: 1 }),
    row({ rules: [rule('PULL_REQUEST')], unlisted: 1 }),
  ];
}

const classicRows = (): Row[] => [
  ...OPTIONS.flatMap((option) => [
    row({ classic: [option] }),
    row({ classic: [option], rules: HARMLESS.map((type) => rule(type)) }),
    row({ classic: OPTIONS.filter((other) => other !== option) }),
  ]),
  row({ classic: OPTIONS }),
  row({ classic: [], rules: [rule('PULL_REQUEST')] }),
  row({ classic: 'unseen', rules: [rule('PULL_REQUEST')] }),
];

function methodRows(): Row[] {
  const lists = [null, ...subsets(['SQUASH', 'MERGE', 'REBASE'])];
  const pulls = (...allowed: readonly (readonly string[] | null)[]) =>
    allowed.map((list) => rule('PULL_REQUEST', pullParameters(list)));
  const linear = rule('REQUIRED_LINEAR_HISTORY');
  const signed = rule('REQUIRED_SIGNATURES');
  // No, one and two rules that ask for a pull request.
  const some = [pulls(), pulls(null), pulls(['MERGE']), pulls(['REBASE', 'MERGE'])];
  const two = [
    pulls(null, ['MERGE']),
    pulls(['REBASE', 'MERGE'], ['MERGE', 'SQUASH']),
    pulls(['SQUASH'], ['REBASE']),
  ];
  return [
    // Every setting of the repository, without a linear history and with one asked for in each way, and
    // with signed commits.
    ...subsets(ORDER).flatMap((settings) => [
      ...[pulls(), ...lists.map((list) => pulls(list)), ...two].map((rules) =>
        row({ settings, rules }),
      ),
      ...[...some, ...two.slice(0, 2)].flatMap((rules) => [
        row({ settings, rules: [...rules, linear] }),
        row({ settings, rules, classic: ['requiresLinearHistory'] }),
      ]),
      row({ settings, rules: [signed] }),
      row({ settings, rules: [signed, linear] }),
      row({ settings, classic: ['requiresCommitSignatures'] }),
    ]),
    // Any two lists where the repository allows all three.
    ...lists.flatMap((one, index) =>
      lists.slice(index).map((other) => row({ rules: pulls(other, one) })),
    ),
  ];
}

// The run.

type Json = Record<string, unknown>;
type World = ReturnType<typeof world>;

/** The base and two heads that contain it: a commit on top of it and a merge of it. */
function world(t: test.TestContext) {
  const { local, commit, git, base, head: topic } = records(t);
  const files = { 'a.txt': 'a2\n', 'b.txt': 'b2\n' };
  const heads = [commit(files, [base]), commit(files, [topic, base])] as const;
  return { local, base, heads, topic, tree: git(['rev-parse', `${heads[0]}^{tree}`]) };
}

/** GitHub's `repository` for a row. */
function repositoryOf(row: Row, base: string, head: string, merged: boolean, main = 'main'): Json {
  const answer = landingAnswer(base, head, merged, main).data.repository;
  const seen = typeof row.classic === 'string' ? null : classicRule(...row.classic);
  return {
    ...answer,
    squashMergeAllowed: row.settings.includes('squash'),
    mergeCommitAllowed: row.settings.includes('merge'),
    rebaseMergeAllowed: row.settings.includes('rebase'),
    defaultBranchRef: {
      ...answer.defaultBranchRef,
      ...branchRules([], seen),
      refUpdateRule: row.classic === 'none' ? null : { __typename: 'RefUpdateRule' },
      rules: { totalCount: row.rules.length + row.unlisted, nodes: row.rules },
    },
  };
}

/** Asks the adapter to land once and says in one line what it answered and what GitHub got. */
async function ask(
  { local, base, heads, tree }: World,
  repository: (head: string, merged: boolean) => Json,
  at = 0,
  checked: { readonly tree?: string } = {},
): Promise<string> {
  const head = heads[at % 2] ?? '';
  let moved = false;
  const github = platform({
    read: () => {
      throw new Error('no other read belongs to a landing');
    },
    landing: () => ok(JSON.stringify({ data: { repository: repository(head, moved) } })),
    advance: () => {
      moved = true;
      return ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
    },
    enqueue: () => ok('{}'),
  });
  const landing = adapter(github.runner, local);
  assert.ok(landing.fastForward);
  let said: string;
  try {
    const answer = await landing.fastForward({ id: 7, base, head, tree, ...checked });
    const { id, base: from, head: to } = answer.pull;
    assert.deepEqual({ id, from, to }, { id: 7, from: base, to: head });
    if (answer.outcome === 'verified') {
      said = `hands over: ${answer.methods.join(' ') || 'no method'}`;
      if (answer.target !== 'main') said += ` for ${answer.target}`;
    } else said = answer.outcome === 'merged' ? 'lands' : `answers ${String(answer.outcome)}`;
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    said = `refused: ${String((error as { reason?: unknown }).reason)}`;
  }
  const [write, ...more] = github.advances();
  if (write) {
    // The one write moves the branch from the checked base to the checked head, never by force, and
    // the read with the rules is the call before it.
    assert.equal(write.variables.base, base);
    assert.equal(write.variables.head, head);
    assert.doesNotMatch(write.args.join(' '), /force\s*[:=]\s*true/i);
    const before = github.calls[github.calls.indexOf(write) - 1];
    assert.equal(before?.query, github.calls[0]?.query);
  }
  const updates = (write ? 1 : 0) + more.length;
  return `${said}; updates ${updates}, enqueues ${github.enqueues().length}`;
}

const sent = (answer: string) => `${answer}; updates ${answer === 'lands' ? 1 : 0}, enqueues 0`;

/** Runs a few rows at a time, since each waits for Git, and returns the ones that differ. */
async function differing<T>(
  items: readonly T[],
  run: (item: T, index: number) => Promise<{ expected: string; got: string }>,
) {
  const found: object[] = [];
  const queue = items.entries();
  const worker = async () => {
    for (const [index, item] of queue) {
      const { expected, got } = await run(item, index);
      if (expected !== got) found.push({ row: JSON.stringify(item), expected, got });
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return found;
}

// Answers of another form.

const REMOVED = 'removed';

/** Changes one place of an answer, named by its path. */
function change(repository: Json, path: string, value: unknown): Json {
  const copy = structuredClone(repository);
  const names = path.split('.');
  const last = names.pop() ?? '';
  const place = names.reduce((at, name) => at[name] as Json, copy);
  if (value === REMOVED) delete place[last];
  else place[last] = value;
  return copy;
}

/** Two answers that land, without and with a classic protection, and one that is handed over. */
const OPEN = row({ rules: [rule('CREATION')] });
const LANDS = row({ rules: [rule('CREATION'), rule('DELETION', {})], classic: [] });
const HANDS_OVER = row({
  rules: [rule('CREATION'), rule('PULL_REQUEST', pullParameters(['SQUASH']))],
  classic: ['requiresApprovingReviews'],
});

const BRANCH = 'defaultBranchRef';
const WRONG_FORMS: Readonly<Record<string, readonly unknown[]>> = {
  squashMergeAllowed: [REMOVED, null, 'false', 0],
  mergeCommitAllowed: [REMOVED, null, 'false', 0],
  rebaseMergeAllowed: [REMOVED, null, 'false', 0],
  [`${BRANCH}.branchProtectionRule`]: [REMOVED, {}, [], true, 'none'],
  [`${BRANCH}.refUpdateRule`]: [REMOVED, {}, { __typename: 7 }, [], true, 'RefUpdateRule'],
  [`${BRANCH}.rules`]: [REMOVED, null, [], 2, 'none'],
  [`${BRANCH}.rules.totalCount`]: [REMOVED, null, '2', 2.5, true, [2]],
  [`${BRANCH}.rules.nodes`]: [REMOVED, null, {}, 'CREATION', 2],
  [`${BRANCH}.rules.nodes.0`]: [null, 'CREATION', [], {}],
  [`${BRANCH}.rules.nodes.0.type`]: [REMOVED, null, 7, ['CREATION'], {}],
  [`${BRANCH}.rules.nodes.0.parameters`]: [REMOVED, 7, 'none', true, [], { extra: true }],
  // A field that Temrax did not ask for.
  extra: [true],
  [`${BRANCH}.extra`]: [true],
  [`${BRANCH}.branchProtectionRule.extra`]: [false],
  [`${BRANCH}.refUpdateRule.extra`]: [null],
  [`${BRANCH}.rules.extra`]: [null],
  [`${BRANCH}.rules.nodes.0.extra`]: [null],
};
const WRONG_OPTIONS = Object.fromEntries(
  OPTIONS.map((option) => [
    `${BRANCH}.branchProtectionRule.${option}`,
    [REMOVED, null, 'false', 0],
  ]),
);
/** Without a readable protection, this field alone says whether there is one. */
const WRONG_SIGNS = {
  [`${BRANCH}.refUpdateRule`]: [REMOVED, false, 0, '', {}, [], true, 'RefUpdateRule'],
};
const WRONG_LISTS: Readonly<Record<string, readonly unknown[]>> = {
  [`${BRANCH}.rules.nodes.1.parameters.allowedMergeMethods`]: [
    REMOVED,
    'SQUASH',
    {},
    true,
    [7],
    [null],
  ],
  [`${BRANCH}.rules.nodes.1.parameters.extra`]: [null],
};
const cases = (start: Row, changes: Readonly<Record<string, readonly unknown[]>>) =>
  Object.entries(changes).flatMap(([path, values]) =>
    values.map((value) => ({ path, value, start })),
  );
const malformed = [
  ...cases(OPEN, WRONG_SIGNS),
  ...cases(LANDS, WRONG_OPTIONS),
  ...cases(LANDS, WRONG_FORMS),
  ...cases(HANDS_OVER, WRONG_FORMS),
  ...cases(HANDS_OVER, WRONG_LISTS),
];

test('a protected default branch without a merge queue', async (t) => {
  const at = world(t);
  for (const [title, rows] of [
    ['the types of the rules decide who lands', typeRows()],
    ['a type that this version does not know is handed over', eachType(UNKNOWN_TYPES)],
    ['a classic protection decides who lands', classicRows()],
    ['the hand-over names every method that is allowed, in order', methodRows()],
  ] as const) {
    await t.test(`${title} (${rows.length} rows)`, async () => {
      const found = await differing(rows, async (item, index) => ({
        expected: sent(oracle(item, index)),
        got: await ask(at, (head, merged) => repositoryOf(item, at.base, head, merged), index),
      }));
      assert.deepEqual(found, []);
    });
  }

  await t.test('the hand-over names the default branch, whatever it is called', async () => {
    const protectedTrunk = row({ rules: [rule('PULL_REQUEST')] });
    const got = await ask(at, (head, merged) =>
      repositoryOf(protectedTrunk, at.base, head, merged, 'trunk'),
    );
    assert.equal(got, sent('hands over: squash merge rebase for trunk'));
  });

  await t.test(
    `an answer of another form is refused, and nothing is sent (${malformed.length} rows)`,
    async () => {
      // The valid counterparts: without the change, the same answers are not refused.
      for (const start of [OPEN, LANDS, HANDS_OVER]) {
        const got = await ask(at, (head, merged) => repositoryOf(start, at.base, head, merged));
        assert.equal(got, sent(oracle(start)));
      }
      const found = await differing(malformed, async ({ start, path, value }, index) => ({
        expected: sent('refused: invalid_record'),
        got: await ask(
          at,
          (head, merged) => change(repositoryOf(start, at.base, head, merged), path, value),
          index,
        ),
      }));
      assert.deepEqual(found, []);
    },
  );

  await t.test(
    'rules exceeding the requested page size of 100 are refused without writing',
    async () => {
      const hundred = row({ rules: Array.from({ length: 100 }, () => rule('DELETION')) });
      const hundredOne = row({ rules: Array.from({ length: 101 }, () => rule('DELETION')) });
      assert.equal(
        await ask(at, (head, merged) => repositoryOf(hundred, at.base, head, merged)),
        sent('lands'),
      );
      assert.equal(
        await ask(at, (head, merged) => repositoryOf(hundredOne, at.base, head, merged)),
        sent('refused: invalid_record'),
      );
    },
  );

  await t.test('an answer that the text does not settle never lands', async () => {
    // Whether these are refused or handed over is open: a name of a type that GitHub cannot have, a
    // count below the list, and a classic protection that GitHub shows in one of its two places only.
    const contradictions = [
      // No name of a GraphQL enumeration that GitHub can add.
      ...['DELETION ', '__proto__', ''].map((type) => ({
        start: LANDS,
        path: `${BRANCH}.rules.nodes.0.type`,
        value: type,
      })),
      { start: LANDS, path: `${BRANCH}.rules.totalCount`, value: 1 },
      { start: LANDS, path: `${BRANCH}.rules.totalCount`, value: 0 },
      { start: LANDS, path: `${BRANCH}.rules.totalCount`, value: -1 },
      ...OPTIONS.map((option) => ({
        start: row({ classic: [option] }),
        path: `${BRANCH}.refUpdateRule`,
        value: null,
      })),
    ];
    const found = await differing(contradictions, async ({ start, path, value }) => {
      const got = await ask(at, (head, merged) =>
        change(repositoryOf(start, at.base, head, merged), path, value),
      );
      const kept = /^(refused|hands over): .*; updates 0, enqueues 0$/.test(got);
      return { expected: 'nothing is sent', got: kept ? 'nothing is sent' : got };
    });
    assert.deepEqual(found, []);
  });

  await t.test(
    'a protected branch stops a wrong pull request as an unprotected one does',
    async () => {
      const other = at.topic;
      const stops: readonly {
        readonly name: string;
        readonly changes?: readonly (readonly [string, unknown])[];
        readonly checked?: { readonly tree: string };
      }[] = [
        { name: 'a draft', changes: [['pullRequest.isDraft', true]] },
        { name: 'another repository', changes: [['pullRequest.isCrossRepository', true]] },
        { name: 'another head', changes: [['pullRequest.headRefOid', other]] },
        {
          name: 'a base that moved',
          changes: [
            [`${BRANCH}.target.oid`, other],
            ['pullRequest.baseRefOid', other],
          ],
        },
        {
          name: 'a base that moved, seen at the branch only',
          changes: [[`${BRANCH}.target.oid`, other]],
        },
        { name: 'another merge tree', checked: { tree: 'a'.repeat(40) } },
      ];
      for (const { name, changes = [], checked = {} } of stops) {
        const [open, handed] = await Promise.all(
          [row({}), HANDS_OVER].map((start) =>
            ask(
              at,
              (head, merged) =>
                changes.reduce(
                  (answer, [path, value]) => change(answer, path, value),
                  repositoryOf(start, at.base, head, merged),
                ),
              0,
              checked,
            ),
          ),
        );
        assert.match(open ?? '', /^refused: \w+; updates 0, enqueues 0$/, name);
        assert.equal(handed, open, name);
      }
    },
  );
});
