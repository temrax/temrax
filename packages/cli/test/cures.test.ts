// Which sentence stands beside which stop. A wrong one sends a user the wrong way, so each reason is
// checked for the words that name its cure and for the ones of its neighbour.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseCure, cures, passedOnSecond, runCure } from '../src/cures.ts';
import { failedCases, reportedFailures } from '../src/red-steps.ts';

const command = (
  failed: readonly string[],
  output?: string,
  extra: Partial<{ exit: number; problems: readonly string[] }> = {},
) => ({
  ...{ name: 'maven', exit: 1, failed, flaky: [], problems: [], stillRunning: [] },
  ...(output === undefined ? {} : { output }),
  ...extra,
});
const typecheck = { step: 'typecheck', failed: [] };
const tests = { step: 'node', failed: ['adds'], details: '/state/evidence/ab/abcd' };

test('Node advice keeps explicit patterns when removing options', () => {
  assert.match(cures.scriptUnread, /node --test" .*keep.*file patterns/iu);
  assert.match(cures.scriptUnread, /drop|skip|miss/iu);
  assert.doesNotMatch(cures.scriptUnread, /without options/u);
});

test('an earlier base must include the committed setup', () => {
  assert.match(cures.noChange, /--base.*commit.*temrax\.config\.json/u);
  assert.doesNotMatch(cures.noChange, /temrax init/u);
});

test('install advice depends on the lockfile and warns about mixed managers', () => {
  const install = cures.notInstalled(['typescript']);
  assert.match(install, /pnpm-lock\.yaml.*pnpm install --frozen-lockfile/u);
  assert.match(install, /package-lock\.json.*npm ci/u);
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const hint = cures.checksUnread('launcher_unknown', file);
    assert.match(hint, /one package manager.*lockfile/iu);
    assert.doesNotMatch(hint, /declare the tool/u);
  }
});

test('Playwright names only unexpected cases, including nested browser projects', () => {
  const spec = {
    title: 'pays',
    file: 'shop.spec.ts',
    tests: [
      { projectName: 'chromium', status: 'expected', results: [{ status: 'failed' }] },
      { projectName: 'firefox', status: 'unexpected', results: [{ status: 'timedOut' }] },
      { projectName: 'webkit', status: 'flaky' },
      { projectName: 'mobile', status: 'skipped' },
    ],
  };
  const suites = [{ title: spec.file, suites: [{ title: 'cart', specs: [spec] }] }];
  const report = Buffer.from(JSON.stringify({ suites, errors: [] }));
  assert.deepEqual(failedCases('playwright', report), ['[firefox] shop.spec.ts › cart › pays']);
  assert.deepEqual(failedCases('playwright', Buffer.from('{')), []);
  assert.deepEqual(failedCases('node', report), []);
});

test('a Playwright global setup error is not a failed test', () => {
  const report = Buffer.from('{"suites":[],"errors":[{"message":"global setup failed"}]}');
  const step = {
    step: 'playwright',
    ...reportedFailures('playwright', report),
    details: 'report.json',
  };
  assert.deepEqual(step.failed, []);
  const hint = runCure('red_evidence', [], undefined, [step])!;
  assert.doesNotMatch(hint, /a test failed/iu);
  assert.match(hint, /global setup failed.*details/iu);
  const unknown = Buffer.from('{"suites":[],"errors":[{"message":"timeout"}]}');
  const other = {
    ...reportedFailures('playwright', unknown),
    step: 'playwright-image',
    details: 'report.json',
  };
  const advice = runCure('red_evidence', [], undefined, [other])!;
  assert.doesNotMatch(advice, /global setup failed|a test failed/iu);
  assert.match(advice, /details/u);
});

test('a quiet failed command points to its reports even when a neighbour printed output', () => {
  const quiet = { ...command(['adds']), reports: ['result.xml'], exit: 0 };
  const hint = runCure('red_evidence', [], [command([], 'log'), quiet])!;
  assert.match(hint, /"failed".*"reports"/u);
  assert.doesNotMatch(hint, /"output"/u);
  assert.equal(runCure('red_evidence', [], [command(['adds'], 'log')]), cures.redTestOfCommand);
});

test('each stop of a run names its own cure, and an unknown one names none', () => {
  type Row = readonly [
    string | null,
    readonly string[],
    Parameters<typeof runCure>[2],
    RegExp | null,
    Parameters<typeof runCure>[3]?,
    Parameters<typeof runCure>[5]?,
  ];
  const rows: readonly Row[] = [
    ['inventory_missing', ['vitest'], undefined, /^The test tool vitest is not installed/u],
    ['runner_unqualified', ['vitest'], undefined, /^The test tool vitest is not installed/u],
    // Every tool is there, so nobody is told to install one again.
    ['inventory_missing', [], undefined, /^Temrax could not list the tests/u],
    ['runner_unqualified', [], undefined, null],
    ['no_results', [], undefined, /^The run gave no test result/u],
    ['no_results', [], [command([])], /"problems" says why/u],
    ['red_evidence', [], undefined, /^A test failed: .* under "failures"/u, [typecheck, tests]],
    // No test ran, and nothing holds the message of the compiler.
    [
      'red_evidence',
      [],
      undefined,
      /^The step typecheck failed .* Run the same tool/u,
      [typecheck],
    ],
    ['red_evidence', [], [command([]), command(['adds'])], /its name stands under "failed"/u],
    [
      'red_evidence',
      [],
      [command([], '/state/output')],
      /before .*dependencies are not installed.*worktree.* under "output" shows/u,
    ],
    ['red_evidence', [], [command([])], /before .* printed nothing/u],
    // V1.192: missing PHP runner launcher (including custom Composer bin-dir) names composer install cautiously.
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: vendor/bin/pest'],
        },
      ],
      /could not open its PHP test runner.*composer install/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          problems: ['Could not open input file: tools\\bin\\phpunit'],
        },
      ],
      /could not open its PHP test runner.*composer install/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          problems: ['Could not open input file: bin/phpunit'],
        },
      ],
      /could not open its PHP test runner.*composer install/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: tools/phpunit'],
        },
      ],
      /could not open its PHP test runner.*composer install/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: tools/commands/phpunit'],
        },
      ],
      /could not open its PHP test runner.*composer install/u,
    ],
    // Refusal twins: PHARs, helper scripts, non-launcher PHP files stay redCommand; green neighbour never bleeds; failed tests win.
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: bin/phpunit.phar'],
        },
      ],
      /before .* under "output" shows/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: bin/pest-check.php'],
        },
      ],
      /before .* under "output" shows/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: src/App.php'],
        },
      ],
      /before .* under "output" shows/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          exit: 0,
          problems: ['Could not open input file: vendor/bin/phpunit'],
        },
        command([]),
      ],
      /before .* printed nothing/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: ['Could not open input file: vendor/bin/phpunit'],
        },
        command(['adds']),
      ],
      /its name stands under "failed"/u,
    ],
    // Missing tool / fresh worktree before installing dependencies names dependency installation instead of compile/commit.
    // Exit 127 alone (with only generic report problem, no stderr pattern) triggers missingCommandTool.
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 127,
          problems: ['The report "(standard output)" is unreadable: not well formed.'],
        }),
      ],
      /could not find its tool.*Install the project dependencies.*under "output" shows the cause\.$/u,
    ],
    // Without an output file, missingCommandTool does not promise an "output" log.
    [
      'red_evidence',
      [],
      [command([], undefined, { exit: 127, problems: ['No report at "{reports}/vitest.xml".'] })],
      /^A test command could not find its tool.*Install the project dependencies and run Temrax again\.$/u,
    ],
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 1,
          problems: [
            'npm error npx canceled due to missing packages and no YES option: ["vitest"]',
          ],
        }),
      ],
      /could not find its tool.*Install the project dependencies/u,
    ],
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 1,
          problems: ["'vitest' is not recognized as an internal or external command"],
        }),
      ],
      /could not find its tool.*Install the project dependencies/u,
    ],
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 1,
          problems: ['error Command "vitest" not found.'],
        }),
      ],
      /could not find its tool.*Install the project dependencies/u,
    ],
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 1,
          problems: ['npm error could not determine executable to run'],
        }),
      ],
      /could not find its tool.*Install the project dependencies/u,
    ],
    // Counterpart: a real broken source import stays redCommand ("build does not compile"), not missingCommandTool.
    [
      'red_evidence',
      [],
      [
        command([], '/state/output', {
          exit: 1,
          problems: ["Error [ERR_MODULE_NOT_FOUND]: Cannot find module './broken-import'"],
        }),
      ],
      /build does not compile/u,
    ],
    // What a green neighbour printed says nothing about the red one.
    [
      'red_evidence',
      [],
      [command([]), { ...command([], '/state/output'), exit: 0 }],
      /before .* printed nothing/u,
    ],
    [
      'red_evidence',
      [],
      [
        command([], '/state/output'),
        { ...command([], '/state/output', { exit: 0, problems: ['sh: 1: vitest: not found'] }) },
      ],
      /build does not compile/u,
    ],
    ['end_unconfirmed', [], undefined, null],
    [
      'interrupted',
      [],
      undefined,
      /one run may take 60 minutes\..* "runtimeLimitMs"/u,
      [],
      3_600_000,
    ],
    ['interrupted', [], undefined, /one run may take 1\.5 seconds\./u, [], 1500],
    // Somebody stopped it, or it did not start: more time is no cure.
    ['interrupted', [], undefined, null],
    // A variable of the shell is named where the project can name it.
    [
      'red_evidence',
      [],
      undefined,
      /in your own shell, it may need a variable .* only to a test command .* default branch, or delete .* --test-reports and --test-environment\.$/u,
      [tests],
    ],
    [
      'red_evidence',
      [],
      [command(['adds'])],
      /in your own shell, it may need a variable .* "evidence\.stack\.environment" .* on the default branch\.$/u,
    ],
    [null, [], undefined, null],
  ];
  for (const [reason, uninstalled, commands, expected, failures, limitMs] of rows) {
    const cure = runCure(reason, uninstalled, commands, failures, [], limitMs);
    const what = JSON.stringify([reason, uninstalled, commands, failures]);
    if (expected === null) assert.equal(cure, null, what);
    else assert.match(cure ?? '', expected, what);
  }
});

test('each stop at the base names what is wrong there, and an unknown one nothing', () => {
  for (const [stop, detail, expected] of [
    ['configuration_refused', { code: 'source_unavailable' }, /has no temrax\.config\.json/u],
    [
      'configuration_refused',
      { code: 'unsupported_version' },
      /does not support the schemaVersion.*\(unsupported_version\)\. Upgrade Temrax/u,
    ],
    ['configuration_refused', { code: 'schema' }, /cannot use .* \(schema\)\. Correct it/u],
    ['checks_unsupported', {}, /does not know \(checks_unsupported\)/u],
    ['format_unknown', {}, /does not know \(format_unknown\)/u],
    ['base_unresolved', {}, /no commit with the ID/u],
    [
      'unsafe_git_configuration',
      { keys: ['core.pager', 'pull.twohead'] },
      /"core\.pager", "pull\.twohead"\. Remove them with "git config --unset-all", or set them .* "git config --global"/u,
    ],
  ] as const)
    assert.match(baseCure(stop, detail) ?? '', expected, stop);
  assert.doesNotMatch(
    baseCure('configuration_refused', { code: 'unsupported_version' }) ?? '',
    /Correct it on the default branch first/u,
  );
  assert.equal(baseCure('head_unresolved', {}), null);
});

test('the sentence about a second attempt names the tests and carries nothing into the terminal', () => {
  const bell = String.fromCharCode(7);
  const escape = String.fromCharCode(0x9b);
  assert.match(
    passedOnSecond([
      { step: 'node', failed: ['adds', `red${escape}31m${bell}`] },
      { step: 'types', failed: [] },
    ]),
    /^Failed on the first attempt and passed on the second: "adds \(node\)", "red\?31m\\u0007 \(node\)", "the step types"\. /u,
  );
});

test('a project that cannot be planned hears what to add or to change', () => {
  // Each of the eleven situations has a sentence of its own.
  const { scriptUnread, noNodeTest, notInstalled, notFound, notListed, noReport, noResult } = cures;
  const { redTest, redStep, redCommand, silentCommand } = cures;
  const tools = [notInstalled(['vitest']), notFound(['vitest'])];
  const before = [scriptUnread, noNodeTest, ...tools, notListed];
  const after = [noReport, noResult, redTest, redStep(['build']), redCommand, silentCommand];
  assert.equal(new Set([...before, ...after]).size, 11);
  assert.match(
    cures.scriptUnread,
    /"test" script in package\.json: use "node --test" .* --test-command/u,
  );
  assert.match(
    cures.noNodeTest,
    /found no test: add a test file .* "test" script in package\.json\.$/u,
  );
  assert.match(
    cures.notFound(['vitest']),
    /find the test tool vitest: install .*lock.* has to name the tool/u,
  );
});

test('foreign_case names the first unmatched test and sanitizes control characters', () => {
  const bell = String.fromCharCode(7);
  const escape = String.fromCharCode(0x9b);
  assert.equal(
    runCure('no_results', [], undefined, [], [], null, 'tests.test_x test_other'),
    'Tests ran, but their names were not in the listing, starting with "tests.test_x test_other".',
  );
  assert.equal(
    runCure('no_results', [], undefined, [], ['secret.py'], null, 'tests.test_x test_other'),
    cures.unread(['secret.py']),
  );
  assert.equal(
    cures.foreignCase(`tests.test_x bad${escape}31m${bell}`),
    'Tests ran, but their names were not in the listing, starting with "tests.test_x bad?31m\\u0007".',
  );
});

test('V1.192 Step A: missing pytest in a checkout or worktree gives dependency advice instead of compile hint', () => {
  const uvWorktree = runCure(
    'red_evidence',
    [],
    [
      {
        ...command([], '/state/output'),
        problems: [
          'The command ended with exit code 1 before writing any test report.',
          '/work/uv-fastapi-wt2/.venv/bin/python: No module named pytest',
        ],
      },
    ],
  );
  assert.equal(uvWorktree, cures.redMissingPytest);
  assert.match(uvWorktree ?? '', /uv sync.*poetry install/u);
  assert.doesNotMatch(uvWorktree ?? '', /does not compile/u);

  const quoted = runCure(
    'red_evidence',
    [],
    [
      {
        ...command([], '/state/output'),
        problems: ["ModuleNotFoundError: No module named 'pytest'"],
      },
    ],
  );
  assert.equal(quoted, cures.redMissingPytest);

  const failedTest = runCure(
    'red_evidence',
    [],
    [
      {
        ...command(['tests.test_a test_one'], '/state/output'),
        problems: ['No module named pytest'],
      },
    ],
  );
  assert.equal(failedTest, cures.redTestOfCommand);

  const other = runCure(
    'red_evidence',
    [],
    [
      {
        ...command([], '/state/output'),
        problems: ['SyntaxError: invalid syntax'],
      },
    ],
  );
  assert.equal(other, cures.redCommand);

  // Missing pytest plugins or submodules are not missing pytest itself (quoted or bare).
  for (const plugin of [
    "ModuleNotFoundError: No module named 'pytest_django'",
    'ModuleNotFoundError: No module named "pytest_django"',
    'No module named pytest_django',
    "ModuleNotFoundError: No module named 'pytest_cov'",
    'No module named pytest_cov',
    "ModuleNotFoundError: No module named 'pytest_asyncio'",
    'No module named pytest_asyncio',
    "ModuleNotFoundError: No module named 'pytest_mock'",
    'No module named pytest_mock',
    "ModuleNotFoundError: No module named 'pytest.helpers'",
    'No module named pytest.helpers',
    "ModuleNotFoundError: No module named 'pytest.helpers'; 'pytest' is not a package",
  ]) {
    assert.equal(
      runCure('red_evidence', [], [{ ...command([], '/state/output'), problems: [plugin] }]),
      cures.redCommand,
      plugin,
    );
  }
});
