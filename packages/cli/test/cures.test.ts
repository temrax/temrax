// Which sentence stands beside which stop. A wrong one sends a user the wrong way, so each reason is
// checked for the words that name its cure and for the ones of its neighbour.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  baseCure,
  criteriaStop,
  cures,
  deliveryGitHostMergedMessage,
  deliveryMergedMessage,
  differentResults,
  passedOnSecond,
  runCure,
} from '../src/cures.ts';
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

const programAdvice =
  ' The test says the program "initdb" was not found. Check its installation and PATH.';

test('only a missing literal gets the spelling advice, before tests run', () => {
  const gaps = {
    tests: [{ id: 'price-retail', expected: '5' }],
    files: [],
    later: false,
    missing: false,
    incomplete: false,
    unreadable: [],
  };
  const before = criteriaStop(gaps, { adapter: 'node' });
  assert.equal(before.reason, 'proof_missing');
  assert.equal(
    before.message,
    'Nothing was tested or merged yet. Temrax found no literal match for price-retail (expected "5"). Write each name in full in a test file. Use it in only one test in the project. This is the only stop for criteria on this branch on this computer.',
  );
  assert.equal(
    criteriaStop(gaps, { adapter: 'node' }, true).message,
    'The tests passed. Nothing was merged yet. No test reports a value for: price-retail (expected "5"). This is the only stop for criteria on this branch on this computer.',
  );
});

test('a single reported difference keeps the original answer', () => {
  assert.equal(
    differentResults([{ name: 'price-retail', expected: '5', observed: '4' }]),
    'The tests are green, but a reported value differs from the expected one: price-retail, expected 5, reported 4. Nothing was merged.',
  );
});

test('a shell error adds the program to the original project command advice', () => {
  for (const reason of [
    '/bin/sh: 1: initdb: not found',
    'bash: line 2: initdb: command not found',
    'zsh:1: command not found: initdb',
    'Error: spawn initdb ENOENT',
    "'initdb' is not recognized as an internal or external command,\r\noperable program or batch file.",
  ]) {
    const reasons = [{ name: 'starts', reason }];
    for (const output of ['log', undefined]) {
      const failed = { ...command(['starts'], output), reasons };
      const original = output ? cures.redTestOfCommand : cures.redTestOfSilentCommand;
      assert.equal(runCure('red_evidence', [], [failed]), original + programAdvice, reason);
    }
  }
});

test('ordinary failures keep their answer even when a test name mentions a missing program', () => {
  const name = 'handles command not found';
  for (const reason of [
    'Expected 3, got 2',
    "ENOENT: no such file or directory, open 'cart.json'",
    'The date is not recognized as valid',
    'initdb: command not found',
    "assert 'command not found' in ''",
    'Expected: spawn initdb ENOENT',
    'AssertionError: mismatch\nActual:\n/bin/sh: 1: initdb: not found',
    'Expected:\nspawn initdb ENOENT\nReceived: something else',
    'spawn initdb ENOENT: expected this message',
    'spawn initdb ENOENT\nExpected: 1\nReceived: 2',
    'spawn /private/bin/initdb ENOENT',
    "FileNotFoundError: [Errno 2] No such file or directory: 'initdb'",
    // A test can demand a variable on purpose.
    'PG_BIN is not set',
    'Missing environment variable: PG_BIN',
  ]) {
    const failed = { ...command([name], 'log'), reasons: [{ name, reason }] };
    assert.equal(
      runCure('red_evidence', [], [failed]),
      'A test failed; its name stands under "failed", and the file under "output" holds what the command printed. Nothing was merged. Repair the cause, commit, push and run Temrax again.',
    );
  }
});

test('a quoted shell error in output without a report is not a missing tool', () => {
  const hint = (problem: string) =>
    runCure('red_evidence', [], [command([], 'log', { problems: [problem] })]);
  assert.equal(hint("AssertionError: assert 'command not found' in ''"), cures.redCommand);
  assert.equal(hint('Expected:\n/bin/sh: 1: initdb: not found'), cures.redCommand);
  assert.match(hint('/bin/sh: 1: initdb: not found') ?? '', /could not find its tool/u);
});

test('Windows npm output before a missing runner still calls for dependencies', () => {
  const hint = (problem: string) =>
    runCure('red_evidence', [], [command([], 'log', { problems: [problem] })]);
  const script = '> unit-app@1.0.0 test\n> vitest run\n\n';
  const english =
    "'vitest' is not recognized as an internal or external command,\r\noperable program or batch file.";
  const german =
    'Der Befehl "vitest" ist entweder falsch geschrieben oder\nkonnte nicht gefunden werden.';
  for (const error of [english, german]) {
    assert.equal(hint(script + error), cures.missingCommandTool(true));
    assert.equal(hint(script + 'AssertionError: expected\n' + error), cures.redCommand);
  }
});

test('a project command ignores reasons outside its failed cases', () => {
  const reasons = [
    { name: 'skipped', reason: 'spawn initdb ENOENT' },
    { index: 2, name: 'starts', reason: 'spawn initdb ENOENT' },
  ];
  const failed = { ...command(['starts']), reasons };
  assert.equal(runCure('red_evidence', [], [failed]), cures.redTestOfSilentCommand);
  const indexed = { index: 0, name: 'starts', reason: 'spawnSync pg_ctl ENOENT' };
  assert.equal(
    runCure('red_evidence', [], [{ ...failed, reasons: [indexed] }]),
    cures.redTestOfSilentCommand + programAdvice.replace('initdb', 'pg_ctl'),
  );
});

test('Node keeps the original failure and adds only the missing program', () => {
  const hint = (message: string) => {
    const report = Buffer.from(
      `<testsuites><testsuite name="db"><testcase name="command not found"><failure message="${message}"/></testcase></testsuite></testsuites>`,
    );
    const step = { step: 'node', ...reportedFailures('node', report), details: 'report.xml' };
    assert.deepEqual(JSON.parse(JSON.stringify(step)), {
      step: 'node',
      failed: ['db > command not found'],
      details: 'report.xml',
    });
    return runCure('red_evidence', [], undefined, [step]);
  };
  assert.equal(
    hint('Expected 3, got 2'),
    'A test failed; its name stands under "failures". Nothing was merged. Repair the cause, commit, push and run Temrax again.',
  );
  assert.equal(hint('spawn initdb ENOENT'), cures.redTest + programAdvice);
});

function junitHint(runner: string, cases: string) {
  const report = Buffer.from(
    '<testsuites><testsuite name="db">' + cases + '</testsuite></testsuites>',
  );
  const step = { step: runner, ...reportedFailures(runner, report), details: 'report.xml' };
  return runCure('red_evidence', [], undefined, [step]);
}

test('a Node todo cannot explain a blocking failure with the same name', () => {
  assert.equal(
    junitHint(
      'node',
      '<testcase name="start"><skipped type="todo"/><failure message="spawn initdb ENOENT"/></testcase>' +
        '<testcase name="start"><failure message="Expected 3, got 2"/></testcase>',
    ),
    cures.redTest,
  );
});

test('Node assertion messages and excerpts are not start errors', () => {
  for (const failure of [
    '<failure message="spawn initdb ENOENT">\n  cause: AssertionError [ERR_ASSERTION]: spawn initdb ENOENT</failure>',
    '<failure message="Expected 3, got 2">spawn initdb ENOENT\nExpected 3, got 2</failure>',
    '<failure message="spawn initdb ENOENT">AssertionError: spawn initdb ENOENT</failure>',
  ]) {
    assert.equal(
      junitHint('node', '<testcase name="start">' + failure + '</testcase>'),
      cures.redTest,
    );
  }
});

test('pytest assertions quoting a shell error keep the ordinary failure', () => {
  assert.equal(
    junitHint(
      'pytest',
      '<testcase name="unknown"><failure message="AssertionError">' +
        'def test_unknown():\n&gt;   assert "command not found" in out\n' +
        "E   assert 'command not found' in ''\n</failure></testcase>",
    ),
    cures.redTest,
  );
});

test('pytest distinguishes a process start from opening a missing file', () => {
  const error = "FileNotFoundError: [Errno 2] No such file or directory: 'initdb'";
  const hint = (file: string) =>
    junitHint(
      'pytest',
      '<testcase name="start"><failure message="' +
        error +
        '">' +
        'def test_start():\nE   ' +
        error +
        '\n\nlib/' +
        file +
        ':1953: FileNotFoundError</failure></testcase>',
    );
  assert.equal(hint('pathlib.py'), cures.redTest);
  assert.equal(hint('subprocess.py'), cures.redTest + programAdvice);
});

test('Playwright uses only the last attempt of an unexpected test for the hint', () => {
  const missing = { error: { message: 'spawn initdb ENOENT' } };
  const ordinary = { error: { message: 'expected two rows' } };
  const hint = (results: unknown[]) => {
    const tests = [
      { status: 'expected', results: [missing] },
      { status: 'unexpected', results },
    ];
    const report = Buffer.from(JSON.stringify({ suites: [{ specs: [{ title: 'db', tests }] }] }));
    const step = {
      step: 'playwright',
      ...reportedFailures('playwright', report),
      details: 'test.json',
    };
    return runCure('red_evidence', [], undefined, [step]);
  };
  assert.equal(hint([missing, ordinary]), cures.redTest);
  assert.equal(hint([ordinary, missing]), cures.redTest + programAdvice);
});

test('a build reporting an unset variable cannot tell whether Temrax withheld it', () => {
  const problems = [
    'The command ended with exit code 1 before writing any test report.',
    'CALCULATOR environment variable not set!',
  ];
  const stopped = command([], '/state/output', { problems });
  const hint = runCure('red_evidence', [], [stopped], [], [], null);
  assert.match(hint ?? '', /CALCULATOR environment variable not set!/u);
  assert.doesNotMatch(hint ?? '', /evidence\.stack\.environment/u);
  assert.doesNotMatch(hint ?? '', /--test-environment/u);
  const failed = runCure('red_evidence', [], [command(['adds'], '/state/output')], [], [], null);
  assert.equal(failed, cures.redTestOfCommand);
  assert.doesNotMatch(failed ?? '', /--test-environment/u);
});

test('V1.362: only a build that stops before reporting tests puts local prerequisites before branch repair', () => {
  const withTail = runCure(
    'red_evidence',
    [],
    [
      command([], '/state/output', {
        problems: [
          'The command ended with exit code 1 before writing any test report.',
          'Unsupported class file major version 69',
        ],
      }),
    ],
    [],
    [],
    null,
  );
  const silent = runCure(
    'red_evidence',
    [],
    [
      command([], undefined, {
        problems: ['The command ended with exit code 1 before writing any test report.'],
      }),
    ],
    [],
    [],
    null,
  );
  for (const hint of [withTail, silent]) {
    assert.ok(hint !== null);
    const localFirst = hint.indexOf(
      'If this computer lacks what the project asks for, install it and run Temrax again (no commit needed).',
    );
    const branchRepair = hint.indexOf('Otherwise repair the cause on your branch');
    assert.ok(localFirst >= 0, hint);
    assert.ok(branchRepair > localFirst, hint);
  }
  const failed = runCure('red_evidence', [], [command(['adds'], '/state/output')], [], [], null);
  assert.equal(failed, cures.redTestOfCommand);
  assert.doesNotMatch(failed ?? '', /If this computer lacks|no commit needed/u);
});

test('only the exact macOS processor error gives the command a processor hint', () => {
  const problem = 'The command did not start: spawn Unknown system error -86.';
  const hint = (platform: NodeJS.Platform, text = problem, exit: number | null = null) =>
    runCure(
      'no_results',
      [],
      [{ ...command([], undefined, { problems: [text] }), name: 'go-1', exit }],
      [],
      [],
      null,
      null,
      platform,
    );
  const advice = hint('darwin')!;
  assert.match(advice, /go-1.*processor.*Mac.*Apple/u);
  assert.doesNotMatch(advice, /temrax\.config\.json/u);
  assert.equal(hint('linux'), cures.noReport);
  assert.equal(hint('darwin', problem, 1), cures.noReport);
  assert.equal(hint('darwin', problem.replace('-86', '-87')), cures.noReport);
  assert.equal(hint('darwin', 'test output: ' + problem), cures.noReport);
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
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: [
            "Gradle ran 2 test tasks (test, testNG) with binary test results, but XML reports were found in only 1 folder (test); XML reports may be disabled, moved, or overwriting another task's folder.",
          ],
        },
      ],
      /missing or overwritten test reports\. Check "problems" and the file under "output"/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          problems: [
            'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
          ],
        },
      ],
      /missing or overwritten test reports\. Check "problems" for the cause/u,
    ],
    // G10: mixed non-Gradle + Gradle problem on same non-zero command still picks missing-reports cure.
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: [
            'No report at "target/*.xml".',
            'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
          ],
        },
      ],
      /missing or overwritten test reports\. Check "problems" and the file under "output"/u,
    ],
    // G10: green neighbour's output or Gradle problem must not bleed across commands.
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          problems: [
            'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
          ],
        },
        { ...command([], '/state/output'), exit: 0 },
      ],
      /missing or overwritten test reports\. Check "problems" for the cause/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          exit: 0,
          problems: [
            'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
          ],
        },
        command([], '/state/output'),
      ],
      /before .* under "output" shows/u,
    ],
    // G10: non-Gradle problems stay redCommand / silentCommand, and failed tests always take priority.
    [
      'red_evidence',
      [],
      [{ ...command([], '/state/output'), problems: ['No report at "target/*.xml".'] }],
      /before .* under "output" shows/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([]),
          problems: ['"target/locked" cannot be read, so a report that lies there is missing.'],
        },
      ],
      /before .* printed nothing/u,
    ],
    [
      'red_evidence',
      [],
      [
        {
          ...command([], '/state/output'),
          problems: [
            'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.',
          ],
        },
        command(['adds']),
      ],
      /its name stands under "failed"/u,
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
  // G10: all six command-failure cures are non-empty and pairwise distinct.
  const distinct = [
    cures.redMissingReports,
    cures.silentMissingReports,
    cures.redCommand,
    cures.silentCommand,
    cures.redTestOfCommand,
    cures.noReport,
  ];
  assert.equal(new Set(distinct.filter(Boolean)).size, distinct.length);

  // V1.166 fault 1: interrupted test commands without a time limit say what is known,
  // including first-attempt red tests (for the interrupted command only) and output location.
  const interruptedWithOutput = { ...command([], '/state/output-maven.log'), exit: null };
  const interruptedSilent = { ...command([]), exit: null };
  const flakyPassed = { ...command([]), name: 'sibling', exit: 0 };
  assert.equal(
    runCure('interrupted', [], [interruptedWithOutput]),
    'The test command ended before its result could be read; the file under "output" holds what it printed.',
  );
  assert.equal(
    runCure('interrupted', [], [interruptedSilent]),
    'The test command ended before its result could be read, and it printed nothing.',
  );
  assert.equal(
    runCure(
      'interrupted',
      [],
      [flakyPassed, interruptedWithOutput],
      [],
      [],
      null,
      null,
      undefined,
      new Map([
        ['sibling', ['flaky_sibling_test']],
        ['maven', ['TemraxTrialTest.red\x1b[31m\u009b0m']],
      ]),
    ),
    'The test command ended before its result could be read after "TemraxTrialTest.red\\u001b[31m?0m" failed on the first attempt; the file under "output" holds what it printed.',
  );
  assert.equal(
    runCure(
      'interrupted',
      [],
      [flakyPassed],
      [],
      [],
      null,
      null,
      undefined,
      new Map([['sibling', ['flaky']]]),
    ),
    null,
  );
  assert.match(
    runCure('interrupted', [], [interruptedWithOutput], [], [], 60_000) ?? '',
    /one run may take 1 minutes\./u,
  );
  // An unconfirmed end tells the user the command may still be running, even with command answers.
  assert.equal(
    runCure(
      'interrupted',
      [],
      [interruptedWithOutput],
      [],
      [],
      null,
      null,
      process.platform,
      new Map(),
      true,
    ),
    cures.unconfirmedEnd,
  );
  assert.equal(
    runCure('interrupted', [], undefined, [], [], null, null, process.platform, new Map(), true),
    cures.unconfirmedEnd,
  );
  // Red-test cures name the failing test, reason, and file without guessing about shell variables.
  for (const [commands, failures, expected] of [
    [
      undefined,
      [tests],
      /^A test failed; its name stands under "failures"\. Nothing was merged\./u,
    ],
    [
      [command(['adds'])],
      [],
      /^A test failed; its name stands under "failed"\. Nothing was merged\. Read its message in the files under "reports" if available\./u,
    ],
  ] as readonly [Parameters<typeof runCure>[2], Parameters<typeof runCure>[3], RegExp][]) {
    const cure = runCure('red_evidence', [], commands, failures);
    assert.match(cure ?? '', expected);
    assert.doesNotMatch(cure ?? '', /in your own shell|environment/iu);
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
      cases: { passed: 1, skipped: 2 },
      head: '1234567890abcdef1234567890abcdef12345678',
      pullRequest: 3,
      branch: 'release',
    }),
    '1 test passed (2 skipped) on commit 1234567. Pull request #3 is merged into release.',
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
  assert.equal(
    cures.rateLimitedAfterWrite(),
    'GitHub rate-limited confirmation of this delivery; the branch update may already have landed. Your work and any saved verification are kept; inspect the pull request and wait at least a minute before retrying.',
  );
  assert.equal(
    cures.rateLimitedAfterWrite('2026-12-26T12:04:00Z'),
    'GitHub rate-limited confirmation of this delivery; the branch update may already have landed. Your work and any saved verification are kept; inspect the pull request and try again from 12:04 UTC before retrying.',
  );
});

test('V1.127 Part A: redTest wording stays focused and names no environment guess', () => {
  assert.equal(
    cures.redTest,
    'A test failed; its name stands under "failures". Nothing was merged. Repair the cause, commit, push and run Temrax again.',
  );
  assert.doesNotMatch(cures.redTest, /variable|evidence\.stack|environment/iu);
  assert.doesNotMatch(cures.redTestOfCommand, /variable|evidence\.stack|environment/iu);
  assert.doesNotMatch(
    cures.redTestOfSilentCommand,
    /"output"|variable|evidence\.stack|environment/iu,
  );
  assert.equal(runCure('red_evidence', [], [command(['adds'])]), cures.redTestOfSilentCommand);
  assert.equal(
    runCure('red_evidence', [], [command(['adds'], '/state/output')]),
    cures.redTestOfCommand,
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

test('V1.338 (L6): red exit-code checks and exit_code_requires_stdout get check-specific cures', () => {
  const redCheck = (output?: string) =>
    command(['audit'], output, {
      exit: 1,
      problems: ['The check ended with exit code 1.'],
    });
  assert.equal(runCure('red_evidence', [], [redCheck('/state/output')]), cures.redCheckOfCommand);
  assert.equal(runCure('red_evidence', [], [redCheck()]), cures.redSilentCheckOfCommand);
  // A green neighbour's output never makes a silent failing check point at an absent output file.
  assert.equal(
    runCure('red_evidence', [], [redCheck(), { ...command([], '/state/output'), exit: 0 }]),
    cures.redSilentCheckOfCommand,
  );
  // When both a test command and an exit-code check fail, the failed test takes priority.
  assert.equal(
    runCure('red_evidence', [], [redCheck('/state/output'), command(['adds'], '/state/output')]),
    cures.redTestOfCommand,
  );
  assert.equal(
    runCure('red_evidence', [], [redCheck('/state/output'), command(['adds'])]),
    cures.redTestOfSilentCommand,
  );
  const badBase = baseCure('commands_unsupported', { reason: 'exit_code_requires_stdout' });
  assert.match(badBase ?? '', /exit-code.*reports.*stdout/u);
});

test('V1.338 (L6): deliveryMergedMessage and deliveryGitHostMergedMessage count checks separately from tests', () => {
  const head = '6c09133abcdef0123456789abcdef0123456789a';
  const base = '1234567890abcdef1234567890abcdef12345678';
  const gh = (cases: { passed: number; skipped: number; checks?: number } | null) =>
    deliveryMergedMessage({ cases, head, pullRequest: 1, branch: 'main' });
  const push = (cases: { passed: number; skipped: number; checks?: number } | null) =>
    deliveryGitHostMergedMessage({
      cases,
      head,
      base,
      target: 'main',
      host: 'gitlab.example',
    });

  assert.equal(
    gh({ passed: 4, skipped: 0, checks: 1 }),
    'All 4 tests and 1 check passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 1, skipped: 0, checks: 1 }),
    '1 test and 1 check passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 0, skipped: 0, checks: 1 }),
    '1 check passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 0, skipped: 0, checks: 2 }),
    'All 2 checks passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 3, skipped: 2, checks: 1 }),
    '3 tests and 1 check passed (2 skipped) on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 1, skipped: 1, checks: 2 }),
    '1 test and 2 checks passed (1 skipped) on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.ok(
    push({ passed: 4, skipped: 0, checks: 1 }).startsWith(
      'All 4 tests and 1 check passed on commit 6c09133. Pushed 6c09133 to main on gitlab.example',
    ),
  );
  assert.ok(
    push({ passed: 0, skipped: 0, checks: 1 }).startsWith(
      '1 check passed on commit 6c09133. Pushed 6c09133 to main on gitlab.example',
    ),
  );
  // Counterpart without checks stays byte-for-byte identical.
  assert.equal(
    gh({ passed: 4, skipped: 0 }),
    'All 4 tests passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    gh({ passed: 1, skipped: 0 }),
    '1 test passed on commit 6c09133. Pull request #1 is merged into main.',
  );
});

test('a Gradle quality task can fail after all slugify tests pass', () => {
  const check = { ...command([], '/state/output'), name: 'gradle-check' };
  const hint = runCure('red_evidence', [], [check])!;
  assert.match(hint, /tests (?:all )?passed.*(?:quality|lint|style) check/iu);
  assert.doesNotMatch(hint, /failed before/u);
  assert.equal(
    runCure('red_evidence', [], [{ ...check, failed: ['slug'] }]),
    cures.redTestOfCommand,
  );
});
