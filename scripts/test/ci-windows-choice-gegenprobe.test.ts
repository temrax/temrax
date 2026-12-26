// Counter-test for the Windows choice of a merge group (windowsChoice, plan, gate).
//
// Every expectation here is derived by hand from the written rule and from the invented tree
// below, never from an answer of the code under test. The tree, its names and its shapes are this
// file's own. Who reads whom is written down a second time as data (READ_BY), and a small oracle
// walks that map; it never parses a file text.
//
// The written rule, in short:
//   1. An empty change set keeps the full suite.
//   2. The measured times start nothing.
//   3. A path outside the test side of a package is judged by affectsWindows; a reason keeps the
//      full suite.
//   4. Nothing on the test side and no reason: no Windows job.
//   5. The test side alone: the changed tests that still exist and every package test that reads
//      a changed test-side file, directly or through any number of files that are not tests.
//   6. Doubt keeps the full suite: a file nothing reads, a reader in product code, a reader among
//      the Windows scripts, a manifest or compiler configuration on the test side.
//   7. A removed path keeps the readers that still name it; where no package test does, the
//      full suite stays. A path that starts nothing on its own adds its readers to a selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OBLIGATIONS, judge, readContract, type Contract, type Obligation } from '../ci/gate.ts';
import { outputLines, plan, type PlanInput, type PlanSources } from '../ci/plan.ts';
import { windowsChoice, type RepositoryTree } from '../ci/select.ts';

// ---- The invented tree ---------------------------------------------------------------------

const L = 'packages/ledger';
const P = 'packages/parser';
const S = 'packages/shell';

const LINUX_TIMES = 'scripts/ci/linux-times.json';
const WINDOWS_TIMES = 'scripts/ci/windows-times.json';

const L_AUDIT = `${L}/test/audit.test.ts`;
const L_ENTRY = `${L}/test/entry.test.ts`;
const L_TOTALS = `${L}/test/totals.test.ts`;
const L_BANK = `${L}/test/support/bank.ts`;
const L_COINS = `${L}/test/support/coins.ts`;
const L_ORPHAN = `${L}/test/support/orphan-mint.ts`;
const L_RATES = `${L}/test/fixtures/rates.json`;
const L_BOOK = `${L}/test/fixtures/books/q1.txt`;
const L_SEED = `${L}/src/seed.ts`;

const P_GRAMMAR = `${P}/test/grammar.test.ts`;
const P_SCAN = `${P}/test/scan.test.ts`;
const P_TOKENS = `${P}/test/support/tokens.ts`;
const P_ALPHABET = `${P}/test/support/alphabet.ts`;
const P_KIT = `${P}/test/support/grammar-kit.ts`;
const P_COMMENTED = `${P}/test/support/commented.ts`;
const P_CLOCK = `${P}/test/support/clock.ts`;
const P_SAMPLE = `${P}/test/samples/deep/case-1.txt`;
const P_SCAN_SOURCE = `${P}/src/scan.ts`;

const S_HISTORY = `${S}/test/history.test.ts`;
const S_ECHO = `${S}/test/nested/deep/echo.test.ts`;
const S_PROMPT = `${S}/test/prompt.test.ts`;
const S_STAGE_TEST = `${S}/test/stage.test.ts`;
const S_PIPES_TEST = `${S}/test/windows-pipes.test.ts`;
const S_PIPES = `${S}/test/support/pipes.ts`;
const S_SPAWN = `${S}/test/support/spawn-kit.ts`;
const S_STAGE = `${S}/test/support/stage.ts`;
const S_PROPS = `${S}/test/support/props.ts`;
const S_APP_MANIFEST = `${S}/test/fixtures/app/package.json`;
const S_TEST_TSCONFIG = `${S}/test/tsconfig.test.json`;
const S_DEMO = `${S}/src/demo.ts`;

const WINDOWS_SCRIPT = 'scripts/windows-harness/run.ts';
const TOOL_REPORT = 'scripts/tools/report.ts';
const TOOL_TIMING = 'scripts/tools/timing.ts';
const REPORT_TEST = 'scripts/test/report.test.ts';
const DOC_PLAIN = 'docs/guide/intro.md';
const DOC_OF_TEST = 'docs/spec/ledger.md';
const DOC_OF_WINDOWS = 'docs/notes/windows-checklist.md';

const TEXTS: Readonly<Record<string, string>> = {
  // ledger
  [`${L}/package.json`]: JSON.stringify({
    name: '@acme/ledger',
    exports: { '.': './src/index.ts', './testing': './test/support/bank.ts' },
  }),
  [`${L}/README.md`]: '# Ledger',
  [`${L}/src/index.ts`]: "export * from './entry.ts';",
  [`${L}/src/entry.ts`]: '',
  // Product code that reads a data file of the test side.
  [L_SEED]: "readFileSync(new URL('../test/fixtures/rates.json', base));",
  [L_AUDIT]: '',
  [L_ENTRY]: "import '../src/entry.ts';\nimport './support/bank.ts';",
  // Reads its fixtures by the name of their folder, and a document of the repository.
  [L_TOTALS]:
    "import './support/bank.ts';\nreaddirSync('./fixtures/');\nreadFileSync('../../../docs/spec/ledger.md');",
  [L_BANK]: "import './coins.ts';",
  // Support that leans on the support of another package.
  [L_COINS]: "import '../../../parser/test/support/tokens.ts';",
  [L_ORPHAN]: '',
  [L_RATES]: '{"eur":1}',
  [L_BOOK]: 'first quarter',
  // parser
  [`${P}/package.json`]: JSON.stringify({
    name: '@acme/parser',
    exports: { '.': './src/index.ts' },
  }),
  [`${P}/src/index.ts`]: '',
  [P_SCAN_SOURCE]: '',
  [P_GRAMMAR]:
    "// the helper lives in ./support/commented.ts\nimport './support/grammar-kit.ts';\nimport './support/vanished.ts';",
  [P_SCAN]: "import '../src/scan.ts';\nimport './support/tokens.ts';\nimport './support/clock.ts';",
  [P_TOKENS]: "import './alphabet.ts';\nreaddirSync('../samples/');",
  [P_ALPHABET]: '',
  [P_KIT]: "import './alphabet.ts';",
  [P_COMMENTED]: '',
  [P_CLOCK]: '',
  [P_SAMPLE]: 'a b c',
  // shell
  [`${S}/package.json`]: JSON.stringify({
    name: '@acme/shell',
    exports: { '.': './src/index.ts' },
  }),
  [`${S}/src/index.ts`]: '',
  // Product code that imports test support.
  [S_DEMO]: "import '../test/support/stage.ts';",
  [S_HISTORY]: "import './support/spawn-kit.ts';\nreadFileSync('./fixtures/app/package.json');",
  [S_ECHO]: "import '../../support/pipes.ts';",
  // Reads the support of another package through that package's exports.
  [S_PROMPT]: "import '@acme/ledger/testing';",
  [S_STAGE_TEST]: "import './support/stage.ts';",
  [S_PIPES_TEST]: "import './support/pipes.ts';",
  [S_PIPES]: '',
  [S_SPAWN]: '',
  [S_STAGE]: "import './props.ts';",
  [S_PROPS]: '',
  [S_APP_MANIFEST]: '{"name":"app"}',
  [S_TEST_TSCONFIG]: '{}',
  // outside the packages
  [WINDOWS_SCRIPT]:
    "import '../../packages/shell/test/support/spawn-kit.ts';\nimport '../tools/timing.ts';\nreadFileSync('docs/notes/windows-checklist.md');",
  [TOOL_REPORT]: "import '../../packages/parser/test/support/alphabet.ts';",
  [TOOL_TIMING]: "import '../../packages/parser/test/support/clock.ts';",
  [REPORT_TEST]: "import '../tools/report.ts';",
  'scripts/ci/plan.ts': '',
  [LINUX_TIMES]: '{"scripts/test/report.test.ts":120}',
  [WINDOWS_TIMES]: '{"packages/ledger/test/audit.test.ts":90}',
  [DOC_PLAIN]: '# Intro',
  [DOC_OF_TEST]: '# Ledger',
  [DOC_OF_WINDOWS]: '# Checklist',
  '.github/workflows/ci.yml': 'name: ci',
  '.githooks/pre-commit': '',
  'pnpm-lock.yaml': '',
  'package.json': '{"name":"root","private":true}',
  'tsconfig.json': '{}',
  'README.md': '# Root',
  // The head names both checks, as the plan expects of a configuration it reads.
  'temrax.config.json':
    '{"schemaVersion":9,"evidence":{"stack":{"checks":["typecheck","format"]}},"delivery":{"stages":[]}}',
};

const TREE: RepositoryTree = {
  files: Object.keys(TEXTS),
  read: (path) => TEXTS[path] ?? '',
};

/** Every package test of the tree, sorted by hand. */
const PACKAGE_TESTS: readonly string[] = [
  L_AUDIT,
  L_ENTRY,
  L_TOTALS,
  P_GRAMMAR,
  P_SCAN,
  S_HISTORY,
  S_ECHO,
  S_PROMPT,
  S_STAGE_TEST,
  S_PIPES_TEST,
];

// Paths that are in no tree.
const GONE_SUPPORT = `${L}/test/support/gone.ts`;
const GONE_TEST = `${P}/test/old.test.ts`;
const GONE_DATA = `${S}/test/fixtures/old/notes.txt`;
const GONE_PRODUCT = `${L}/src/gone.ts`;
/** Removed, yet a test of the tree still imports it by name. */
const GONE_BUT_NAMED = `${P}/test/support/vanished.ts`;
/** Removed from a folder that a test of the tree still names. */
const GONE_BELOW_NAMED_FOLDER = `${L}/test/fixtures/books/q0.txt`;

// ---- Expectations --------------------------------------------------------------------------

type Expected =
  | { readonly kind: 'none' }
  | { readonly kind: 'full' }
  | { readonly kind: 'tests'; readonly tests: readonly string[] };

const NONE: Expected = { kind: 'none' };
const FULL: Expected = { kind: 'full' };
const tests = (...files: string[]): Expected => ({ kind: 'tests', tests: files });

function sorted(files: readonly string[]): string[] {
  return [...files].sort();
}

function assertChoice(changes: readonly string[], expected: Expected): void {
  const answer = windowsChoice(changes, TREE);
  const told = `${JSON.stringify(changes)} -> ${JSON.stringify(answer)}`;
  assert.equal(answer.kind, expected.kind, told);
  assert.equal(typeof answer.why, 'string', told);
  assert.notEqual(answer.why, '', told);
  if (answer.kind === 'tests' && expected.kind === 'tests') {
    assert.deepEqual(answer.tests, sorted(expected.tests), told);
    for (const file of answer.tests) assert.ok(PACKAGE_TESTS.includes(file), told);
  }
  if (answer.kind === 'full') {
    if (changes.length === 0) {
      assert.equal(answer.reach, null, told);
    } else {
      // The reach is a measurement: a sorted list of tracked package tests.
      assert.ok(Array.isArray(answer.reach), told);
      assert.deepEqual(answer.reach, sorted(answer.reach ?? []), told);
      for (const file of answer.reach ?? []) assert.ok(PACKAGE_TESTS.includes(file), told);
    }
  }
}

/** Change sets with the answer the written rule gives, each derived by hand. */
const CASES: readonly (readonly [string, readonly string[], Expected])[] = [
  // Rule 1.
  ['an empty change set', [], FULL],
  // Rule 2.
  ['the Linux times alone', [LINUX_TIMES], NONE],
  ['the Windows times alone', [WINDOWS_TIMES], NONE],
  ['both tables of times', [LINUX_TIMES, WINDOWS_TIMES], NONE],
  // Rules 3 and 4: no test side.
  ['a plain document', [DOC_PLAIN], NONE],
  ['the times and a plain document', [WINDOWS_TIMES, DOC_PLAIN], NONE],
  ['a document that only a package test reads', [DOC_OF_TEST], NONE],
  ['a document that a Windows script reads', [DOC_OF_WINDOWS], FULL],
  ['product code', [`${L}/src/entry.ts`], FULL],
  ['removed product code', [GONE_PRODUCT], FULL],
  ['the shipped prose of a package', [`${L}/README.md`], NONE],
  ['the lockfile', ['pnpm-lock.yaml'], FULL],
  ['the root manifest', ['package.json'], FULL],
  ['a package manifest', [`${P}/package.json`], FULL],
  ['the compiler configuration', ['tsconfig.json'], FULL],
  ['the workflow', ['.github/workflows/ci.yml'], FULL],
  ['a CI script', ['scripts/ci/plan.ts'], FULL],
  ['the times and a CI script', [LINUX_TIMES, 'scripts/ci/plan.ts'], FULL],
  ['a hook', ['.githooks/pre-commit'], FULL],
  ['a path of no known area', ['assets/logo.bin'], FULL],
  ['a Windows script', [WINDOWS_SCRIPT], FULL],
  ['a tool that a Windows script reads', [TOOL_TIMING], FULL],
  ['a tool that only a script test reads', [TOOL_REPORT], NONE],
  // Rule 5: the test side alone.
  ['a test that reads nothing', [L_AUDIT], tests(L_AUDIT)],
  ['a test with Windows in its name', [S_PIPES_TEST], tests(S_PIPES_TEST)],
  ['a test in a nested folder', [S_ECHO], tests(S_ECHO)],
  ['a test, the times and a document', [L_AUDIT, LINUX_TIMES, DOC_PLAIN], tests(L_AUDIT)],
  // The document's reader is not on the changed test side, so it is left to Linux.
  // The document starts nothing on its own; beside a selection its reader runs too.
  ['a test and a document another test reads', [L_AUDIT, DOC_OF_TEST], tests(L_AUDIT, L_TOTALS)],
  ['support read in two packages', [L_BANK], tests(L_ENTRY, L_TOTALS, S_PROMPT)],
  ['support behind other support', [L_COINS], tests(L_ENTRY, L_TOTALS, S_PROMPT)],
  [
    'support four files away from its furthest test',
    [P_ALPHABET],
    tests(L_ENTRY, L_TOTALS, P_GRAMMAR, P_SCAN, S_PROMPT),
  ],
  ['support of another package', [P_TOKENS], tests(L_ENTRY, L_TOTALS, P_SCAN, S_PROMPT)],
  ['data below a folder a test names', [L_BOOK], tests(L_TOTALS)],
  [
    'data below a folder that support names',
    [P_SAMPLE],
    tests(L_ENTRY, L_TOTALS, P_SCAN, S_PROMPT),
  ],
  [
    'support of two packages and the times',
    [P_KIT, S_PIPES, WINDOWS_TIMES],
    tests(P_GRAMMAR, S_ECHO, S_PIPES_TEST),
  ],
  ['data and an unrelated test', [L_BOOK, S_HISTORY], tests(L_TOTALS, S_HISTORY)],
  ['a test and the support it reads', [S_PIPES_TEST, S_PIPES], tests(S_ECHO, S_PIPES_TEST)],
  ['every test of one package', [L_AUDIT, L_ENTRY, L_TOTALS], tests(L_AUDIT, L_ENTRY, L_TOTALS)],
  // Test side with something else that gives a reason.
  ['support and product code', [L_BANK, P_SCAN_SOURCE], FULL],
  ['a test and the lockfile', [L_AUDIT, 'pnpm-lock.yaml'], FULL],
  ['a test and a CI script', [P_GRAMMAR, 'scripts/ci/plan.ts'], FULL],
  ['a test and a document a Windows script reads', [L_AUDIT, DOC_OF_WINDOWS], FULL],
  // Rule 6: doubt.
  ['support that nothing names', [L_ORPHAN], FULL],
  ['support that only a comment names', [P_COMMENTED], FULL],
  ['orphan support beside a test', [L_ORPHAN, L_AUDIT], FULL],
  ['test data that product code reads', [L_RATES], FULL],
  ['test support that product code imports', [S_STAGE], FULL],
  ['test support that a Windows script imports', [S_SPAWN], FULL],
  ['a manifest on the test side', [S_APP_MANIFEST], FULL],
  ['a compiler configuration on the test side', [S_TEST_TSCONFIG], FULL],
  ['doubtful data beside readable support', [L_RATES, L_BANK], FULL],
  // Rule 7: removed paths.
  // A removed path that no package test names keeps the full suite: nobody can say what it took.
  ['removed support', [GONE_SUPPORT], FULL],
  ['a removed test', [GONE_TEST], FULL],
  ['removed data', [GONE_DATA], FULL],
  // A removed path keeps the readers that still name it: exactly those tests must run.
  ['removed support that a test still imports', [GONE_BUT_NAMED], tests(P_GRAMMAR)],
  ['removed data below a folder a test names', [GONE_BELOW_NAMED_FOLDER], tests(L_TOTALS)],
  ['removed support and the times', [GONE_SUPPORT, LINUX_TIMES], FULL],
  ['removed support and a removed test', [GONE_SUPPORT, GONE_TEST], FULL],
  ['removed support and a test that stays', [GONE_SUPPORT, P_GRAMMAR], FULL],
  ['a removed test and support that stays', [GONE_TEST, S_PIPES], FULL],
  ['removed support and product code', [GONE_SUPPORT, `${L}/src/entry.ts`], FULL],
];

for (const [name, changes, expected] of CASES)
  test(`choice: ${name}`, () => {
    assertChoice(changes, expected);
    // The order of the change set carries no meaning.
    assertChoice([...changes].reverse(), expected);
  });

// Readings of the rule that its text leaves open; each assumption is named in the test.

test('open reading: support that product code reads through other support keeps the full suite', () => {
  // props.ts <- stage.ts <- src/demo.ts. Rule 6 says "reads"; rule 5 defines reading through any
  // number of files, so the same meaning is assumed here.
  assertChoice([S_PROPS], FULL);
});

test('open reading: support that a Windows script reads through a tool keeps the full suite', () => {
  // clock.ts <- scripts/tools/timing.ts <- scripts/windows-harness/run.ts.
  assertChoice([P_CLOCK], FULL);
});

test('open reading: a removed manifest of the test side keeps the full suite', () => {
  // Rule 6 names the manifest without "still existing"; rule 7 gives a removed path no readers.
  // The cautious reading is assumed.
  assertChoice([`${S}/test/fixtures/old/package.json`], FULL);
});

// ---- The oracle for rule 5 -----------------------------------------------------------------

/** Who names a file directly. Written by hand beside the tree; no text is parsed for it. */
const READ_BY: Readonly<Record<string, readonly string[]>> = {
  [L_BANK]: [L_ENTRY, L_TOTALS, S_PROMPT],
  [L_COINS]: [L_BANK],
  [L_ORPHAN]: [],
  [L_RATES]: [L_TOTALS, L_SEED],
  [L_BOOK]: [L_TOTALS],
  [P_TOKENS]: [P_SCAN, L_COINS],
  [P_ALPHABET]: [P_TOKENS, P_KIT, TOOL_REPORT],
  [P_KIT]: [P_GRAMMAR],
  [P_COMMENTED]: [],
  [P_CLOCK]: [P_SCAN, TOOL_TIMING],
  [P_SAMPLE]: [P_TOKENS],
  [S_PIPES]: [S_PIPES_TEST, S_ECHO],
  [S_SPAWN]: [S_HISTORY, WINDOWS_SCRIPT],
  [S_STAGE]: [S_STAGE_TEST, S_DEMO],
  [S_PROPS]: [S_STAGE],
  [S_APP_MANIFEST]: [S_HISTORY],
  [S_TEST_TSCONFIG]: [],
  [TOOL_REPORT]: [REPORT_TEST],
  [TOOL_TIMING]: [WINDOWS_SCRIPT],
};
const PRODUCT_READERS: readonly string[] = [L_SEED, S_DEMO];
const WINDOWS_READERS: readonly string[] = [WINDOWS_SCRIPT];
const OTHER_TESTS: readonly string[] = [REPORT_TEST];
const BROAD_ON_TEST_SIDE: readonly string[] = [S_APP_MANIFEST, S_TEST_TSCONFIG];

/** The files of the test side that are support or data. */
const SUPPORT_AND_DATA = Object.keys(READ_BY).filter((file) => file.includes('/test/'));
/** The readings left open above; the oracle takes the cautious side, so they are judged there. */
const OPEN_READINGS: readonly string[] = [S_PROPS, P_CLOCK];

function oracle(changed: string): Expected {
  if (PACKAGE_TESTS.includes(changed)) return tests(changed);
  if (BROAD_ON_TEST_SIDE.includes(changed)) return FULL;
  const reached = new Set<string>([changed]);
  const found = new Set<string>();
  for (const file of reached) {
    for (const reader of READ_BY[file] ?? []) {
      if (PRODUCT_READERS.includes(reader) || WINDOWS_READERS.includes(reader)) return FULL;
      if (PACKAGE_TESTS.includes(reader)) found.add(reader);
      // Nothing is read through a test.
      else if (!OTHER_TESTS.includes(reader)) reached.add(reader);
    }
  }
  return found.size === 0 ? FULL : tests(...found);
}

test('oracle: the map of readers names every file of the test side', () => {
  const testSide = TREE.files.filter((file) => /^packages\/[^/]+\/test\//.test(file));
  assert.deepEqual(sorted(testSide), sorted([...PACKAGE_TESTS, ...SUPPORT_AND_DATA]));
  assert.deepEqual(sorted(PACKAGE_TESTS), [...PACKAGE_TESTS]);
});

test('oracle: its answers are the ones worked out by hand', () => {
  assert.deepEqual(oracle(L_COINS), tests(L_ENTRY, L_TOTALS, S_PROMPT));
  assert.deepEqual(sorted((oracle(P_ALPHABET) as { readonly tests: readonly string[] }).tests), [
    L_ENTRY,
    L_TOTALS,
    P_GRAMMAR,
    P_SCAN,
    S_PROMPT,
  ]);
  assert.deepEqual(oracle(L_ORPHAN), FULL);
  assert.deepEqual(oracle(L_RATES), FULL);
  assert.deepEqual(oracle(S_SPAWN), FULL);
});

for (const file of [...PACKAGE_TESTS, ...SUPPORT_AND_DATA]) {
  if (OPEN_READINGS.includes(file)) continue;
  test(`oracle: ${file} changed alone`, () => {
    assertChoice([file], oracle(file));
    // The measured times beside it change nothing.
    assertChoice([file, WINDOWS_TIMES], oracle(file));
  });
}

// ---- Plan and gate -------------------------------------------------------------------------

const SHA = 'd'.repeat(40);
const HEAD = 'e'.repeat(40);
const BASE = 'f'.repeat(40);
const REPOSITORY_ID = 4242;

const WINDOWS_PART: Obligation = 'windows-test-part';
const WINDOWS_PROOF: Obligation = 'windows-proof';

const PLAIN_BASE = '{"schemaVersion":1}';
/** A protected base that requires the queue verifier, which then runs the Linux side. */
const VERIFIER_BASE = JSON.stringify({
  schemaVersion: 9,
  operation: { mode: 'single-user' },
  evidence: { stack: { checks: ['typecheck', 'format'] } },
  delivery: {
    stages: [
      { component: 'queue-gate', stage: 'required' },
      { component: 'verify', stage: 'required' },
    ],
  },
});
const BASES: readonly string[] = [PLAIN_BASE, VERIFIER_BASE];

function sources(changes: readonly string[], base: string = PLAIN_BASE): PlanSources {
  return {
    rulesOfMain: async () => [
      { type: 'pull_request', parameters: {} },
      { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
      },
    ],
    pullRequest: async () => ({
      number: 31,
      state: 'open',
      draft: false,
      head: { sha: HEAD },
      base: { ref: 'main' },
    }),
    changedPaths: async () => changes,
    baseConfiguration: () => base,
    tree: () => TREE,
  };
}

const GROUP: PlanInput = {
  eventName: 'merge_group',
  sha: SHA,
  repositoryId: REPOSITORY_ID,
  event: { merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main' } },
};

const PULL_REQUEST: PlanInput = {
  eventName: 'pull_request',
  sha: SHA,
  repositoryId: REPOSITORY_ID,
  event: {
    pull_request: {
      number: 31,
      draft: false,
      head: { sha: HEAD },
      base: { sha: BASE, ref: 'main' },
    },
  },
};

function planGroup(changes: readonly string[], base: string = PLAIN_BASE): Promise<Contract> {
  return plan(GROUP, sources(changes, base));
}

/** The outputs of the plan job as GitHub hands them on: an empty value is left out. */
function planOutputs(contract: Contract): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const line of outputLines(contract)) {
    const at = line.indexOf('=');
    const value = line.slice(at + 1);
    if (value !== '') outputs[line.slice(0, at)] = value;
  }
  return outputs;
}

/** The `needs` context of the gate job; every required job succeeded unless told otherwise. */
function needsOf(
  contract: Contract,
  outputs: Record<string, string> = planOutputs(contract),
  results: Partial<Record<Obligation, string>> = {},
): string {
  const needs: Record<string, unknown> = { plan: { result: 'success', outputs } };
  for (const name of OBLIGATIONS)
    needs[name] = {
      result: results[name] ?? (contract.jobs[name] ? 'success' : 'skipped'),
      outputs: {},
    };
  return JSON.stringify(needs);
}

function assertGreen(contract: Contract, event: string, told: string): void {
  const verdict = judge(needsOf(contract), event, SHA);
  assert.deepEqual(verdict.problems, [], told);
  assert.equal(verdict.passed, true, told);
}

function assertRed(needs: string, event: string, told: string): void {
  const verdict = judge(needs, event, SHA);
  assert.equal(verdict.passed, false, told);
  assert.notDeepEqual(verdict.problems, [], told);
}

function selectedLines(contract: Contract): string[] {
  return outputLines(contract).filter((line) => line.startsWith('windows-selected'));
}

function change<Key extends keyof Contract>(
  contract: Contract,
  key: Key,
  value: Contract[Key] | undefined,
): Contract {
  const copy = JSON.parse(JSON.stringify(contract)) as Record<string, unknown>;
  if (value === undefined) delete copy[key];
  else copy[key] = value;
  return copy as unknown as Contract;
}

function requireJob(contract: Contract, job: Obligation, required: boolean): Contract {
  return change(contract, 'jobs', { ...contract.jobs, [job]: required });
}

// Rule 8.
const SELECTED: readonly (readonly [readonly string[], readonly string[]])[] = [
  [[L_AUDIT], [L_AUDIT]],
  [[L_BANK], [L_ENTRY, L_TOTALS, S_PROMPT]],
  [
    [P_ALPHABET, LINUX_TIMES, DOC_PLAIN],
    [L_ENTRY, L_TOTALS, P_GRAMMAR, P_SCAN, S_PROMPT],
  ],
  [[GONE_BUT_NAMED], [P_GRAMMAR]],
];

test('plan and gate: the test side alone runs its readers on Windows, without the proof', async () => {
  for (const base of BASES)
    for (const [changes, expected] of SELECTED) {
      const contract = await planGroup(changes, base);
      const told = `${JSON.stringify(changes)} -> ${JSON.stringify(contract)}`;
      assert.equal(contract.jobs[WINDOWS_PART], true, told);
      assert.equal(contract.jobs[WINDOWS_PROOF], false, told);
      assert.equal(contract.windowsSelected, true, told);
      assert.deepEqual(sorted(contract.windowsParts?.flat() ?? []), sorted(expected), told);
      for (const part of contract.windowsParts ?? []) assert.notEqual(part.length, 0, told);
      assert.deepEqual(selectedLines(contract), ['windows-selected=true'], told);
      assert.ok(outputLines(contract).includes(`${WINDOWS_PART}=true`), told);
      assert.ok(outputLines(contract).includes(`${WINDOWS_PROOF}=false`), told);
      assertGreen(contract, 'merge_group', told);
      // The selected Windows job is owed: its failure, or its absence, is red.
      for (const result of ['failure', 'skipped', 'cancelled'])
        assertRed(
          needsOf(contract, planOutputs(contract), { [WINDOWS_PART]: result }),
          'merge_group',
          `${result}: ${told}`,
        );
    }
});

// Rule 9.
const NOTHING: readonly (readonly string[])[] = [
  [LINUX_TIMES],
  [LINUX_TIMES, WINDOWS_TIMES],
  [DOC_PLAIN],
  [WINDOWS_TIMES, DOC_OF_TEST],
];

test('plan and gate: a change that starts nothing on Windows requires neither Windows job', async () => {
  for (const base of BASES)
    for (const changes of NOTHING) {
      const contract = await planGroup(changes, base);
      const told = `${JSON.stringify(changes)} -> ${JSON.stringify(contract)}`;
      assert.equal(contract.jobs[WINDOWS_PART], false, told);
      assert.equal(contract.jobs[WINDOWS_PROOF], false, told);
      assert.equal(contract.windowsParts, null, told);
      assert.equal(Object.hasOwn(contract, 'windowsSelected'), false, told);
      assert.deepEqual(selectedLines(contract), [], told);
      assert.equal(Object.hasOwn(planOutputs(contract), 'windows-selected'), false, told);
      assertGreen(contract, 'merge_group', told);
    }
});

// Rule 10.
const EVERYTHING: readonly (readonly string[])[] = [
  [],
  [`${L}/src/entry.ts`],
  [L_ORPHAN],
  [L_RATES],
  [S_SPAWN],
  [S_APP_MANIFEST],
  [LINUX_TIMES, 'scripts/ci/plan.ts'],
  [L_BANK, P_SCAN_SOURCE],
  ['assets/logo.bin'],
];

test('plan and gate: a reason or a doubt keeps the whole Windows suite and the proof', async () => {
  for (const base of BASES)
    for (const changes of EVERYTHING) {
      const contract = await planGroup(changes, base);
      const told = `${JSON.stringify(changes)} -> ${JSON.stringify(contract)}`;
      assert.equal(contract.jobs[WINDOWS_PART], true, told);
      assert.equal(contract.jobs[WINDOWS_PROOF], true, told);
      assert.deepEqual(sorted(contract.windowsParts?.flat() ?? []), [...PACKAGE_TESTS], told);
      assert.equal(Object.hasOwn(contract, 'windowsSelected'), false, told);
      assert.deepEqual(selectedLines(contract), [], told);
      assertGreen(contract, 'merge_group', told);
    }
});

// Rule 11.

test('gate: a selected Windows run that also requires the proof is red', async () => {
  const selected = await planGroup([L_BANK], VERIFIER_BASE);
  assertGreen(selected, 'merge_group', 'control');
  const mutant = requireJob(selected, WINDOWS_PROOF, true);
  assert.equal(mutant.windowsSelected, true);
  assertRed(needsOf(mutant), 'merge_group', JSON.stringify(mutant));
});

test('gate: a pull request never carries the mark of a selected Windows run', async () => {
  // One pull request without Windows jobs, one whose change holds code for Windows.
  for (const changes of [[DOC_PLAIN], [S_PIPES_TEST]]) {
    const contract = await plan(PULL_REQUEST, sources(changes));
    assert.equal(contract.event, 'pull_request');
    assertGreen(contract, 'pull_request', `control ${JSON.stringify(contract)}`);
    const mutant = change(contract, 'windowsSelected', true);
    assertRed(needsOf(mutant), 'pull_request', JSON.stringify(mutant));
    // The same when the plan job does not write the output for it.
    const outputs = planOutputs(mutant);
    delete outputs['windows-selected'];
    assertRed(needsOf(mutant, outputs), 'pull_request', JSON.stringify(mutant));
  }
});

test('gate: Windows tests without the proof and without the mark are red', async () => {
  for (const base of BASES) {
    const selected = await planGroup([L_BANK], base);
    assertGreen(selected, 'merge_group', 'control');
    const unmarked = change(selected, 'windowsSelected', undefined);
    assert.equal(Object.hasOwn(unmarked, 'windowsSelected'), false);
    assertRed(needsOf(unmarked), 'merge_group', JSON.stringify(unmarked));
    // A full run that drops the proof is the same contract by another road.
    const full = await planGroup([`${L}/src/entry.ts`], base);
    assertGreen(full, 'merge_group', 'control');
    const proofless = requireJob(full, WINDOWS_PROOF, false);
    assertRed(needsOf(proofless), 'merge_group', JSON.stringify(proofless));
  }
});

test('gate: the output of the plan job and the contract agree on the mark', async () => {
  for (const base of BASES) {
    const selected = await planGroup([P_KIT, S_PIPES], base);
    const marked = planOutputs(selected);
    assert.equal(marked['windows-selected'], 'true');
    const { 'windows-selected': _mark, ...unmarked } = marked;
    assert.equal(_mark, 'true');
    assertRed(needsOf(selected, unmarked), 'merge_group', 'the output is missing');
    for (const value of ['false', 'yes', '1'])
      assertRed(
        needsOf(selected, { ...marked, 'windows-selected': value }),
        'merge_group',
        `the output is ${value}`,
      );
    for (const changes of [[`${L}/src/entry.ts`], [DOC_PLAIN], [LINUX_TIMES]]) {
      const contract = await planGroup(changes, base);
      assertGreen(contract, 'merge_group', 'control');
      assertRed(
        needsOf(contract, { ...planOutputs(contract), 'windows-selected': 'true' }),
        'merge_group',
        `the output is present for ${JSON.stringify(changes)}`,
      );
    }
  }
});

test('gate: the mark is true or absent in a contract', async () => {
  const selected = await planGroup([L_AUDIT]);
  assert.deepEqual(readContract(JSON.stringify(selected)), selected);
  const text = JSON.stringify({ ...selected, windowsSelected: false });
  assert.equal(typeof readContract(text), 'string');
  for (const value of [null, 'true', 1])
    assert.equal(
      typeof readContract(JSON.stringify({ ...selected, windowsSelected: value })),
      'string',
      JSON.stringify(value),
    );
  // The gate reads the same contract and is red for it.
  const outputs = { ...planOutputs(selected), contract: text };
  assertRed(needsOf(selected, outputs), 'merge_group', 'windowsSelected: false');
});
