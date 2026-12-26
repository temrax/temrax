// Which sentence stands beside which stop. A wrong one sends a user the wrong way, so each reason is
// checked for the words that name its cure and for the ones of its neighbour.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  baseCure,
  cures,
  deliveryMergedMessage,
  mayNeedEnvironment,
  passedOnSecond,
  runCure,
} from '../src/cures.ts';
import {
  commandFailuresMayNeedEnvironment,
  failedCases,
  failuresMayNeedEnvironment,
  redEnvironmentHint,
  reportedFailures,
} from '../src/red-steps.ts';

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
    [
      'no_results',
      [],
      [command([])],
      /"problems" says why.*"output".*dependencies are installed and built.*temrax\.config\.json/u,
    ],
    ['red_evidence', [], undefined, /^A test failed; .* under "failures"/u, [typecheck, tests]],
    // No test ran, and nothing holds the message of the compiler.
    [
      'red_evidence',
      [],
      undefined,
      /^The step typecheck failed .* Run the same tool/u,
      [typecheck],
    ],
    [
      'red_evidence',
      [],
      [command([]), command(['adds'])],
      /^A test failed; its name stands under "failed"\. Nothing was merged\./u,
    ],
    [
      'red_evidence',
      [],
      [command([]), command(['adds'], '/state/output')],
      /its name stands under "failed", and the file under "output"/u,
    ],
    // When a failing command prints nothing to stdout/stderr, do not point to an absent "output" field.
    [
      'red_evidence',
      [],
      [{ ...command([], '/state/output'), exit: 0 }, command(['adds'])],
      /^A test failed; its name stands under "failed"\. Nothing was merged\./u,
    ],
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
    [null, [], undefined, null],
  ];
  for (const [reason, uninstalled, commands, expected, failures, limitMs] of rows) {
    const cure = runCure(reason, uninstalled, commands, failures, [], limitMs);
    const what = JSON.stringify([reason, uninstalled, commands, failures]);
    if (expected === null) assert.equal(cure, null, what);
    else assert.match(cure ?? '', expected, what);
  }
  // A variable of the shell is named through the real environment-hint choice when a failure looks
  // environment-dependent, and omitted for plain assertion failures.
  const dir = mkdtempSync(join(tmpdir(), 'temrax-cures-env-'));
  try {
    const envReport = join(dir, 'env-report.txt');
    const plainReport = join(dir, 'plain-report.txt');
    writeFileSync(envReport, 'Error: DATABASE_URL is not set\n');
    writeFileSync(plainReport, 'AssertionError: expected 1 to equal 2\n');
    const envRows: readonly [
      Parameters<typeof runCure>[2],
      Parameters<typeof runCure>[3],
      RegExp,
    ][] = [
      [
        undefined,
        [{ ...tests, details: envReport }],
        /^If it passes in your own shell, it may need a variable .* only to a test command .* default branch, or delete .* --test-reports and --test-environment\.$/u,
      ],
      [
        [command(['adds'], envReport)],
        [],
        /^If it passes in your own shell, it may need a variable .* "evidence\.stack\.environment" .* on the default branch\.$/u,
      ],
    ];
    for (const [commands, failures, expected] of envRows) {
      const cure = runCure('red_evidence', [], commands, failures);
      assert.match(redEnvironmentHint(cure, failures, commands) ?? '', expected);
    }
    assert.equal(
      redEnvironmentHint(
        runCure('red_evidence', [], undefined, [{ ...tests, details: plainReport }]),
        [{ ...tests, details: plainReport }],
      ),
      null,
    );
    assert.equal(
      redEnvironmentHint(
        runCure('red_evidence', [], [command(['adds'], plainReport)]),
        [],
        [command(['adds'], plainReport)],
      ),
      null,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

test('V1.127 Part A: deliveryMergedMessage formats plural, singular, skipped, and fallback counts', () => {
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 5, skipped: 0 },
      head: '6c09133abcdef0123456789abcdef0123456789a',
      pullRequest: 1,
      branch: 'main',
    }),
    'All 5 tests passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 1, skipped: 0 },
      head: 'abcdef1234567890abcdef1234567890abcdef12',
      pullRequest: 7,
      branch: 'main',
    }),
    '1 test passed on commit abcdef1. Pull request #7 is merged into main.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 4, skipped: 2 },
      head: '1234567890abcdef1234567890abcdef12345678',
      pullRequest: 3,
      branch: 'release',
    }),
    '4 tests passed (2 skipped) on commit 1234567. Pull request #3 is merged into release.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: null,
      head: '9876543210abcdef9876543210abcdef98765432',
      pullRequest: 9,
      branch: 'main',
    }),
    'Tests passed on commit 9876543. Pull request #9 is merged into main.',
  );
});

test('V1.127 Part A: redTest wording stays focused and mayNeedEnvironment separates env-dependent failures', () => {
  assert.equal(
    cures.redTest,
    'A test failed; its name stands under "failures". Nothing was merged. Repair the cause, commit, push and run Temrax again.',
  );
  assert.doesNotMatch(cures.redTest, /variable|evidence\.stack/iu);
  assert.doesNotMatch(cures.redTestOfSilentCommand, /"output"/u);
  assert.equal(runCure('red_evidence', [], [command(['adds'])]), cures.redTestOfSilentCommand);
  assert.equal(
    runCure('red_evidence', [], [command(['adds'], '/state/output')]),
    cures.redTestOfCommand,
  );
  assert.match(cures.redTestEnvironment, /--test-environment/u);
  assert.match(cures.redTestOfCommandEnvironment, /evidence\.stack\.environment/u);

  for (const plain of [
    "AssertionError: expected '7,10' to be '7.10'",
    'Error: failed',
    "TypeError: Cannot read properties of undefined (reading 'total')",
    'expected 0 to strictly equal 1',
    "thread 'tests::parses_flag' panicked at src/lib.rs:42:5:\nassertion `left == right` failed\n  left: 1\n right: 2\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
  ]) {
    assert.equal(mayNeedEnvironment(plain), false, plain);
  }
  for (const envError of [
    'Error: DATABASE_URL is not set',
    'Error: missing required STRIPE_SECRET',
    'TypeError: process.env.API_TOKEN is undefined',
    "KeyError: 'REDIS_HOST'",
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    'Missing environment variable for test database',
    "thread 'tests::needs_key' panicked at src/lib.rs:10:5:\ncalled `Result::unwrap()` on an `Err` value: NotPresent (std::env::var)\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
  ]) {
    assert.equal(mayNeedEnvironment(envError), true, envError);
  }
});

test('V1.127 Part A: failuresMayNeedEnvironment scopes structured reports to failed cases only', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-env-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Real Node JUnit XML reports: an unrelated passing case naming DATABASE_URL must not trigger.
  const runNodeJUnit = (name: string, script: string) => {
    const scriptFile = join(dir, `${name}.test.mjs`);
    const reportFile = join(dir, `${name}.xml`);
    writeFileSync(scriptFile, script);
    const childEnv = { ...process.env };
    delete childEnv['NODE_TEST_CONTEXT'];
    try {
      execFileSync(
        process.execPath,
        [
          '--test',
          '--test-reporter=junit',
          `--test-reporter-destination=${reportFile}`,
          scriptFile,
        ],
        { stdio: 'pipe', env: childEnv },
      );
    } catch {
      // Expected non-zero exit because the test fails.
    }
    return reportFile;
  };

  const plainPassingAndFailing = runNodeJUnit(
    'plain',
    "import test from 'node:test';\ntest('parser', () => {});\ntest('wrong sum', () => { throw new Error('bad sum'); });\n",
  );
  const envNamedPassingPlainFailing = runNodeJUnit(
    'env-passing',
    "import test from 'node:test';\ntest('DATABASE_URL parser', () => {});\ntest('wrong sum', () => { throw new Error('bad sum'); });\n",
  );
  const plainPassingEnvFailing = runNodeJUnit(
    'env-failing',
    "import test from 'node:test';\ntest('parser', () => {});\ntest('wrong sum', () => { throw new Error('DATABASE_URL is not set'); });\n",
  );
  assert.equal(failuresMayNeedEnvironment([plainPassingAndFailing]), false);
  assert.equal(failuresMayNeedEnvironment([envNamedPassingPlainFailing]), false);
  assert.equal(failuresMayNeedEnvironment([plainPassingEnvFailing]), true);

  // Jest JSON: passing assertion naming DATABASE_URL stays false; failed assertion triggers true.
  const jestPassingEnv = join(dir, 'jest-pass.json');
  writeFileSync(
    jestPassingEnv,
    JSON.stringify({
      success: false,
      testResults: [
        {
          status: 'failed',
          assertionResults: [
            { title: 'DATABASE_URL parser', status: 'passed', failureMessages: [] },
            { title: 'wrong sum', status: 'failed', failureMessages: ['Error: bad sum'] },
          ],
        },
      ],
    }),
  );
  const jestFailingEnv = join(dir, 'jest-fail.json');
  writeFileSync(
    jestFailingEnv,
    JSON.stringify({
      success: false,
      testResults: [
        {
          status: 'failed',
          assertionResults: [
            { title: 'parser', status: 'passed', failureMessages: [] },
            {
              title: 'connects',
              status: 'failed',
              failureMessages: ['Error: DATABASE_URL is not set'],
            },
          ],
        },
      ],
    }),
  );
  assert.equal(failuresMayNeedEnvironment([jestPassingEnv]), false);
  assert.equal(failuresMayNeedEnvironment([jestFailingEnv]), true);

  // Go test -json: passing TestDATABASE_URLParser output stays false; failed test output triggers true.
  const goPassingEnv = join(dir, 'go-pass.jsonl');
  writeFileSync(
    goPassingEnv,
    [
      { Action: 'start', Package: 'example.com/a' },
      { Action: 'run', Package: 'example.com/a', Test: 'TestDATABASE_URLParser' },
      {
        Action: 'output',
        Package: 'example.com/a',
        Test: 'TestDATABASE_URLParser',
        Output: 'DATABASE_URL ok\n',
      },
      { Action: 'pass', Package: 'example.com/a', Test: 'TestDATABASE_URLParser' },
      { Action: 'run', Package: 'example.com/a', Test: 'TestWrongSum' },
      { Action: 'output', Package: 'example.com/a', Test: 'TestWrongSum', Output: 'bad sum\n' },
      { Action: 'fail', Package: 'example.com/a', Test: 'TestWrongSum' },
      { Action: 'fail', Package: 'example.com/a' },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );
  assert.equal(failuresMayNeedEnvironment([goPassingEnv]), false);

  // TRX: passing UnitTestResult naming DATABASE_URL stays false; failed ErrorInfo triggers true.
  const trxPassingEnv = join(dir, 'pass.trx');
  writeFileSync(
    trxPassingEnv,
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010"><Results>' +
      '<UnitTestResult testName="DATABASE_URL_Parser" outcome="Passed"><Output><StdOut>DATABASE_URL</StdOut></Output></UnitTestResult>' +
      '<UnitTestResult testName="WrongSum" outcome="Failed"><Output><ErrorInfo><Message>bad sum</Message></ErrorInfo></Output></UnitTestResult>' +
      '</Results></TestRun>',
  );
  assert.equal(failuresMayNeedEnvironment([trxPassingEnv]), false);

  // Command reports with failure text suppress noisy stdout logs naming passing tests.
  const noisyLog = join(dir, 'output.log');
  writeFileSync(noisyLog, 'PASS DATABASE_URL parser\nFAIL wrong sum\n');
  assert.equal(
    commandFailuresMayNeedEnvironment([
      {
        ...command(['wrong sum'], noisyLog),
        reports: [envNamedPassingPlainFailing],
      },
    ]),
    false,
  );
  assert.equal(
    commandFailuresMayNeedEnvironment([
      {
        ...command(['wrong sum'], noisyLog),
        reports: [plainPassingEnvFailing],
      },
    ]),
    true,
  );

  // Large (>4 MiB) Jest JSON reports and truncated structured JSON reports never fall back to raw
  // text naming passing cases (V1.127 A long-report parity with execution.ts 64 MiB limit).
  const fillerPassing = Array.from({ length: 35_000 }, (_, i) => ({
    title: `ordinary passing assertion number ${i} with descriptive text padding to exceed four megabytes in size`,
    status: 'passed',
    failureMessages: [],
  }));
  const largeJestPassingEnv = join(dir, 'jest-large-pass.json');
  const largePayload = JSON.stringify({
    success: false,
    testResults: [
      {
        status: 'failed',
        assertionResults: [
          { title: 'wrong sum', status: 'failed', failureMessages: ['Error: bad sum'] },
          { title: 'DATABASE_URL parser', status: 'passed', failureMessages: [] },
          ...fillerPassing,
        ],
      },
    ],
  });
  assert.ok(largePayload.length > 4 * 1024 * 1024);
  writeFileSync(largeJestPassingEnv, largePayload);
  assert.equal(failuresMayNeedEnvironment([largeJestPassingEnv]), false);
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['wrong sum'], noisyLog), reports: [largeJestPassingEnv] },
    ]),
    false,
  );

  const largeJestFailingEnv = join(dir, 'jest-large-fail.json');
  writeFileSync(
    largeJestFailingEnv,
    JSON.stringify({
      success: false,
      testResults: [
        {
          status: 'failed',
          assertionResults: [
            {
              title: 'wrong sum',
              status: 'failed',
              failureMessages: ['Error: DATABASE_URL is not set'],
            },
            ...fillerPassing,
          ],
        },
      ],
    }),
  );
  assert.equal(failuresMayNeedEnvironment([largeJestFailingEnv]), true);

  // Truncated structured Jest JSON prefix must never fall back to raw text of passing cases.
  const truncatedJest = join(dir, 'jest-truncated.json');
  writeFileSync(truncatedJest, largePayload.slice(0, 4096));
  assert.equal(failuresMayNeedEnvironment([truncatedJest]), false);
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['wrong sum'], noisyLog), reports: [truncatedJest] },
    ]),
    false,
  );

  // Truncated JUnit XML (cut off mid-tag, cut off after a complete failed case before </testsuite>,
  // or 64 MiB + 1 byte) never triggers environmentHint, while a complete exact-64 MiB XML with the
  // failed case at its tail returns true (Codex 2 Row 11 parity with Jest JSON).
  const truncatedXmlShort = join(dir, 'truncated-short.xml');
  writeFileSync(
    truncatedXmlShort,
    '<testsuite><testcase name="a"><failure>DATABASE_URL is not set',
  );
  assert.equal(failuresMayNeedEnvironment([truncatedXmlShort]), false);
  const truncatedXmlAfterCase = join(dir, 'truncated-after-case.xml');
  writeFileSync(
    truncatedXmlAfterCase,
    '<testsuite><testcase name="a"><failure>DATABASE_URL is not set</failure></testcase><testcase name="b"',
  );
  assert.equal(failuresMayNeedEnvironment([truncatedXmlAfterCase]), false);

  const exactHead = '<testsuite><!-- ';
  const exactTail =
    ' --><testcase name="a"><failure>DATABASE_URL is not set</failure></testcase></testsuite>';
  const exactPad = Buffer.alloc(64 * 1024 * 1024 - exactHead.length - exactTail.length, 0x20);
  const exact64MiB = join(dir, 'exact-64mib-tail.xml');
  writeFileSync(
    exact64MiB,
    Buffer.concat([Buffer.from(exactHead), exactPad, Buffer.from(exactTail)]),
  );
  assert.equal(failuresMayNeedEnvironment([exact64MiB]), true);

  const over64MiB = join(dir, 'over-64mib.xml');
  const xmlHead =
    '<testsuite><testcase name="a"><failure>DATABASE_URL is not set</failure></testcase><!-- ';
  const xmlTail = ' --></testsuite>';
  const pad = Buffer.alloc(64 * 1024 * 1024 + 1 - xmlHead.length - xmlTail.length, 0x20);
  writeFileSync(over64MiB, Buffer.concat([Buffer.from(xmlHead), pad, Buffer.from(xmlTail)]));
  assert.equal(failuresMayNeedEnvironment([over64MiB]), false);

  // Go test -json with repeated attempts of the same Package/Test (e.g. -count=2): isolate each
  // attempt at pass, skip, and fail so a passing or skipped attempt's env message cannot bleed into
  // a later failing attempt, while a failing attempt still triggers regardless of order.
  const goJson = (events: readonly Record<string, unknown>[]) =>
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
  const goPassThenFail = join(dir, 'go-pass-then-fail.json');
  writeFileSync(
    goPassThenFail,
    goJson([
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'DATABASE_URL missing\n' },
      { Action: 'pass', Package: 'p', Test: 'TestValue' },
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'expected 1, got 2\n' },
      { Action: 'fail', Package: 'p', Test: 'TestValue' },
      { Action: 'fail', Package: 'p' },
    ]),
  );
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['p/TestValue'], noisyLog), reports: [goPassThenFail] },
    ]),
    false,
  );

  const goPassThenFailWithSignal = join(dir, 'go-pass-then-fail-env.json');
  writeFileSync(
    goPassThenFailWithSignal,
    goJson([
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'ok\n' },
      { Action: 'pass', Package: 'p', Test: 'TestValue' },
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'DATABASE_URL missing\n' },
      { Action: 'fail', Package: 'p', Test: 'TestValue' },
      { Action: 'fail', Package: 'p' },
    ]),
  );
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['p/TestValue'], noisyLog), reports: [goPassThenFailWithSignal] },
    ]),
    true,
  );

  const goFailThenPass = join(dir, 'go-fail-then-pass.json');
  writeFileSync(
    goFailThenPass,
    goJson([
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'DATABASE_URL missing\n' },
      { Action: 'fail', Package: 'p', Test: 'TestValue' },
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'ok\n' },
      { Action: 'pass', Package: 'p', Test: 'TestValue' },
      { Action: 'fail', Package: 'p' },
    ]),
  );
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['p/TestValue'], noisyLog), reports: [goFailThenPass] },
    ]),
    true,
  );

  const goSkipThenFail = join(dir, 'go-skip-then-fail.json');
  writeFileSync(
    goSkipThenFail,
    goJson([
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'DATABASE_URL missing\n' },
      { Action: 'skip', Package: 'p', Test: 'TestValue' },
      { Action: 'run', Package: 'p', Test: 'TestValue' },
      { Action: 'output', Package: 'p', Test: 'TestValue', Output: 'expected 1, got 2\n' },
      { Action: 'fail', Package: 'p', Test: 'TestValue' },
      { Action: 'fail', Package: 'p' },
    ]),
  );
  assert.equal(
    commandFailuresMayNeedEnvironment([
      { ...command(['p/TestValue'], noisyLog), reports: [goSkipThenFail] },
    ]),
    false,
  );

  // Failing command with no failed structured cases (`failed: []`, `exit: 1`) checks its output;
  // passing command (`exit: 0`) with identical output stays false.
  const crashOutput = join(dir, 'crash.log');
  writeFileSync(crashOutput, 'Fatal: DATABASE_URL is not set\n');
  assert.equal(commandFailuresMayNeedEnvironment([command([], crashOutput)]), true);
  assert.equal(
    commandFailuresMayNeedEnvironment([{ ...command([], crashOutput), exit: 0 }]),
    false,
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
