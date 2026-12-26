// Reading Jest's native `--json` reports through `reportReader('jest-json')`, `judgeReports`, and
// the command adapter. Fixtures under `fixtures/reports/javascript/` were recorded with Jest 30.5.2:
// - `jest-green.json`: 6 passed, 0 failed, 0 skipped, 0 flaky
// - `jest-mixed-skipped.json`: 6 passed, 0 failed, 2 skipped (pending + todo), 0 flaky
// - `jest-retry-flaky.json`: 6 passed, 0 failed, 0 skipped, 1 flaky (`invocations > 1`)
// - `jest-no-tests.json`: 0 passed, 0 failed, 0 skipped (`--passWithNoTests`)
// - `jest-all-skipped.json`: 0 passed, 0 failed, 3 skipped (pending + todo)
// Each refusal stands beside its valid counterpart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reportReader } from '../src/commands/formats/index.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { command, runOnce, type ToolPlan } from './support/test-command.ts';

const fixtures = fileURLToPath(new URL('./fixtures/reports/javascript', import.meta.url));
const fixtureBytes = (name: string) => readFileSync(join(fixtures, name));
const fixtureText = (name: string) => readFileSync(join(fixtures, name), 'utf8');
const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });

function judgeBytes(bytes: Uint8Array, exit = 0) {
  const reader = reportReader('jest-json');
  assert.ok(reader !== null);
  const reportPath = '{reports}/jest.json';
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'jest',
      refusal: null,
      problems: [],
      exit,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: [expectedReports({ files: reportPath }, [])],
      reports: [
        {
          path: reportPath,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    },
    reader,
    () => bytes,
  );
}

/** Two-suite consistent passing baseline holding passed, skipped and todo cases. */
function baselineJest(overrides: Record<string, unknown> = {}): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      success: true,
      wasInterrupted: false,
      numTotalTestSuites: 2,
      numPassedTestSuites: 2,
      numFailedTestSuites: 0,
      numPendingTestSuites: 0,
      numRuntimeErrorTestSuites: 0,
      numTotalTests: 4,
      numPassedTests: 2,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 1,
      testResults: [
        {
          name: 'src/sum.test.ts',
          status: 'passed',
          assertionResults: [
            {
              ancestorTitles: ['sum'],
              title: 'adds numbers',
              status: 'passed',
              invocations: 1,
              retryReasons: [],
              failureMessages: [],
            },
            {
              ancestorTitles: ['sum'],
              title: 'skips draft',
              status: 'pending',
              invocations: 0,
              retryReasons: [],
              failureMessages: [],
            },
          ],
        },
        {
          name: 'src/tax.test.ts',
          status: 'passed',
          assertionResults: [
            {
              ancestorTitles: ['tax'],
              title: 'rounds up',
              status: 'passed',
              invocations: 1,
              retryReasons: [],
              failureMessages: [],
            },
            {
              ancestorTitles: ['tax'],
              title: 'handles zero',
              status: 'todo',
              invocations: 0,
              retryReasons: [],
              failureMessages: [],
            },
          ],
        },
      ],
      ...overrides,
    }),
  );
}

test('the format registry exposes jest-json alongside junit-xml and trx', () => {
  assert.equal(reportReader('jest-json'), jestJson);
  assert.notEqual(reportReader('junit-xml'), null);
  assert.notEqual(reportReader('trx'), null);
});

test('real Jest 30.5.2 reports judge expected counts, flaky markers, failure shapes and empty blocks', () => {
  // J2: passing, mixed skipped/todo, and retried flaky pass through reportReader + judgeReports.
  const green = judgeBytes(fixtureBytes('jest-green.json'));
  assert.deepEqual(
    {
      passed: green.passed,
      skipped: green.skipped,
      failed: green.failed,
      flaky: green.flaky,
      problems: green.problems,
    },
    { passed: 6, skipped: 0, failed: [], flaky: [], problems: [] },
  );

  const mixed = judgeBytes(fixtureBytes('jest-mixed-skipped.json'));
  assert.deepEqual(
    {
      passed: mixed.passed,
      skipped: mixed.skipped,
      failed: mixed.failed,
      flaky: mixed.flaky,
      problems: mixed.problems,
    },
    { passed: 6, skipped: 2, failed: [], flaky: [], problems: [] },
  );

  const retried = judgeBytes(fixtureBytes('jest-retry-flaky.json'));
  assert.equal(retried.passed, 6);
  assert.equal(retried.skipped, 0);
  assert.deepEqual(retried.failed, []);
  assert.equal(retried.flaky.length, 1);
  assert.deepEqual(retried.problems, []);

  // J5: real failure shapes (TS compile error, syntax error, top-level throw, worker process.exit(0)).
  for (const [file, passed, failedCount] of [
    ['jest-compile-error-ts.json', 0, 2],
    ['jest-compile-error-syntax.json', 2, 1],
    ['jest-runtime-throw.json', 4, 1],
    ['jest-beforeall-throw.json', 4, 1],
    ['jest-exit0.json', 4, 1],
    ['jest-red.json', 5, 1],
    ['jest-retry-red.json', 4, 1],
    ['jest-snapshot-ci.json', 4, 1],
  ] as const) {
    const judged = judgeBytes(fixtureBytes(file), 1);
    assert.equal(judged.passed, passed, file);
    assert.equal(judged.failed.length, failedCount, file);
    assert.deepEqual(judged.problems, [], file);
  }

  // J8: --passWithNoTests and all-skipped/todo never prove success.
  const noTests = judgeBytes(fixtureBytes('jest-no-tests.json'));
  assert.deepEqual(
    { passed: noTests.passed, failed: noTests.failed, skipped: noTests.skipped },
    { passed: 0, failed: [], skipped: 0 },
  );
  assert.ok(noTests.problems.length > 0);

  const allSkipped = judgeBytes(fixtureBytes('jest-all-skipped.json'));
  assert.deepEqual(
    { passed: allSkipped.passed, failed: allSkipped.failed, skipped: allSkipped.skipped },
    { passed: 0, failed: [], skipped: 3 },
  );
  assert.ok(allSkipped.problems.length > 0);
});

test('real Jest reports yield green, red and blocked verdicts through the command adapter', async (t) => {
  const jestCommand = command({
    name: 'jest',
    format: 'jest-json',
    reports: [{ files: '{reports}/jest.json' }],
  });
  const rows: readonly [string, string, number, unknown][] = [
    ['all green', 'jest-green.json', 0, { total: 6, passed: 6, failed: 0, skipped: 0 }],
    ['one test red', 'jest-red.json', 1, { total: 6, passed: 5, failed: 1, skipped: 0 }],
    [
      'red even when exit code is 0',
      'jest-red.json',
      0,
      { total: 6, passed: 5, failed: 1, skipped: 0 },
    ],
    [
      'TypeScript compile error with empty assertions',
      'jest-compile-error-ts.json',
      1,
      { total: 2, passed: 0, failed: 2, skipped: 0 },
    ],
    [
      'syntax error beside passing module',
      'jest-compile-error-syntax.json',
      1,
      { total: 3, passed: 2, failed: 1, skipped: 0 },
    ],
    [
      'worker process.exit(0) reported as failed suite',
      'jest-exit0.json',
      1,
      { total: 5, passed: 4, failed: 1, skipped: 0 },
    ],
    ['zero tests with --passWithNoTests is blocked', 'jest-no-tests.json', 0, 'tool_failed'],
    ['all skipped and todo is blocked', 'jest-all-skipped.json', 0, 'tool_failed'],
    [
      'mixed passing and skipped is green',
      'jest-mixed-skipped.json',
      0,
      { total: 8, passed: 6, failed: 0, skipped: 2 },
    ],
    [
      'retry flaky pass is green',
      'jest-retry-flaky.json',
      0,
      { total: 6, passed: 6, failed: 0, skipped: 0 },
    ],
  ];
  for (const [label, file, exit, expected] of rows) {
    const result = await runOnce(
      t,
      jestCommand,
      plan({ write: { '{reports}/jest.json': fixtureText(file) }, exit }),
    );
    assert.deepEqual(result.evidence, expected, label);
  }
  const missing = await runOnce(t, jestCommand, plan({ exit: 0 }));
  assert.equal(missing.evidence, 'tool_failed');
});

test('jest-json refuses all 16 malformed/forged rows and keeps every failure signal red', () => {
  const reader = reportReader('jest-json')!;

  // Nearest permitted case: unmutated two-suite baseline and a mixed passed+skipped-suite report pass cleanly.
  const baseJudged = judgeBytes(baselineJest());
  assert.deepEqual(
    {
      passed: baseJudged.passed,
      skipped: baseJudged.skipped,
      failed: baseJudged.failed,
      flaky: baseJudged.flaky,
      problems: baseJudged.problems,
    },
    { passed: 2, skipped: 2, failed: [], flaky: [], problems: [] },
  );
  const mixedSuiteJudged = judgeBytes(
    baselineJest({
      numPassedTestSuites: 1,
      numPendingTestSuites: 1,
      numTotalTests: 2,
      numPassedTests: 1,
      numPendingTests: 1,
      numTodoTests: 0,
      testResults: [
        {
          name: 'src/sum.test.ts',
          status: 'passed',
          assertionResults: [
            {
              ancestorTitles: ['sum'],
              title: 'adds numbers',
              status: 'passed',
              invocations: 1,
              retryReasons: [],
              failureMessages: [],
            },
          ],
        },
        {
          name: 'src/skip.test.ts',
          status: 'skipped',
          assertionResults: [
            {
              ancestorTitles: ['skip'],
              title: 'skipped suite case',
              status: 'pending',
              invocations: 0,
              retryReasons: [],
              failureMessages: [],
            },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(
    {
      passed: mixedSuiteJudged.passed,
      skipped: mixedSuiteJudged.skipped,
      failed: mixedSuiteJudged.failed,
      problems: mixedSuiteJudged.problems,
    },
    { passed: 1, skipped: 1, failed: [], problems: [] },
  );

  // J7: all 16 refusal rows throw UnreadableReport and judge as passed: 0 with an unreadable problem.
  const refused: readonly [string, Uint8Array][] = [
    ['invalid UTF-8', Uint8Array.of(0x7b, 0xff)],
    ['truncated JSON', Buffer.from('{')],
    ['empty bytes', Buffer.alloc(0)],
    ['JSON null', Buffer.from('null')],
    ['missing success', baselineJest({ success: undefined })],
    ['missing testResults', baselineJest({ testResults: undefined })],
    [
      'unknown suite status',
      baselineJest({
        testResults: [{ name: 'a.test.ts', status: 'unknown', assertionResults: [] }],
      }),
    ],
    [
      'unknown assertion status',
      baselineJest({
        testResults: [
          {
            name: 'a.test.ts',
            status: 'passed',
            assertionResults: [{ ancestorTitles: [], title: 'a', status: 'mystery' }],
          },
        ],
      }),
    ],
    [
      'passed assertion with zero invocations',
      baselineJest({
        testResults: [
          {
            name: 'a.test.ts',
            status: 'passed',
            assertionResults: [
              { ancestorTitles: [], title: 'a', status: 'passed', invocations: 0 },
            ],
          },
        ],
      }),
    ],
    ['non-boolean wasInterrupted', baselineJest({ wasInterrupted: 'no' })],
    ['non-object snapshot', baselineJest({ snapshot: 'bad' })],
    ['numTotalTestSuites +1', baselineJest({ numTotalTestSuites: 3 })],
    ['numPassedTestSuites mismatch', baselineJest({ numPassedTestSuites: 0 })],
    ['numPendingTestSuites mismatch', baselineJest({ numPendingTestSuites: 1 })],
    [
      'skipped suites holding passed assertions',
      (() => {
        const green = JSON.parse(fixtureText('jest-green.json')) as {
          numPassedTestSuites: number;
          numPendingTestSuites: number;
          testResults: { status: string }[];
        };
        green.numPassedTestSuites = 0;
        green.numPendingTestSuites = 2;
        for (const suite of green.testResults) suite.status = 'skipped';
        return Buffer.from(JSON.stringify(green));
      })(),
    ],
    ['numTotalTests +1', baselineJest({ numTotalTests: 5 })],
    ['numPassedTests +1', baselineJest({ numPassedTests: 3 })],
    ['numPendingTests +1', baselineJest({ numPendingTests: 2 })],
    [
      'numPendingTests and numTodoTests swap on jest-mixed-skipped',
      (() => {
        const mixed = JSON.parse(fixtureText('jest-mixed-skipped.json')) as {
          numPendingTests: number;
          numTodoTests: number;
        };
        mixed.numPendingTests = 2;
        mixed.numTodoTests = 0;
        return Buffer.from(JSON.stringify(mixed));
      })(),
    ],
    [
      'numPendingTests and numTodoTests reverse swap',
      baselineJest({ numPendingTests: 0, numTodoTests: 2 }),
    ],
    ['numTotalTests -1', baselineJest({ numTotalTests: 3 })],
  ];
  for (const [label, bytes] of refused) {
    assert.throws(() => reader(bytes), UnreadableReport, label);
    const judged = judgeBytes(bytes);
    assert.equal(judged.passed, 0, label);
    assert.ok(
      judged.problems.some((problem) => /unreadable/iu.test(problem)),
      `${label}: ${JSON.stringify(judged.problems)}`,
    );
  }

  // J4: each of the 10 failure signals alone (summary otherwise untouched) yields failed > 0 and no UnreadableReport.
  const baseDoc = JSON.parse(new TextDecoder().decode(baselineJest())) as {
    testResults: { name: string; status: string; assertionResults: Record<string, unknown>[] }[];
  };
  const failedAssertionSuites = structuredClone(baseDoc.testResults);
  failedAssertionSuites[0]!.assertionResults[0]!['status'] = 'failed';
  const failedEmptySuite = [
    baseDoc.testResults[0]!,
    { name: 'src/tax.test.ts', status: 'failed', assertionResults: [] },
  ];
  for (const [label, override] of [
    ['assertion failed', { testResults: failedAssertionSuites }],
    ['failed empty suite beside passing suite', { testResults: failedEmptySuite }],
    ['snapshot.failure true', { snapshot: { failure: true } }],
    ['snapshot.unmatched 1', { snapshot: { unmatched: 1 } }],
    ['snapshot.unchecked 1', { snapshot: { unchecked: 1 } }],
    ['wasInterrupted true', { wasInterrupted: true }],
    ['success false', { success: false }],
    ['numFailedTests 1', { numFailedTests: 1 }],
    ['numFailedTestSuites 1', { numFailedTestSuites: 1 }],
    ['numRuntimeErrorTestSuites 1', { numRuntimeErrorTestSuites: 1 }],
  ] as const) {
    const judged = judgeBytes(baselineJest(override));
    assert.ok(judged.failed.length > 0, `${label}: expected failed cases`);
    assert.deepEqual(judged.problems, [], `${label}: expected no unreadable problems`);
  }

  // J6: suite failure IDs use only the file basename and never leak folder parts on POSIX or Windows.
  const posixPath = ['', 'home', 'ana', 'shop', 'src', 'sum.test.ts'].join('/');
  const winPath = ['C:', 'Users', 'ana', 'shop', 'src', 'sum.test.ts'].join('\\');
  for (const rawPath of [posixPath, winPath]) {
    const judged = judgeBytes(
      baselineJest({
        success: false,
        numFailedTestSuites: 1,
        testResults: [
          {
            name: rawPath,
            status: 'failed',
            message: `Failed loading ${rawPath}`,
            assertionResults: [],
          },
        ],
      }),
    );
    assert.deepEqual(judged.failed, ['sum.test.ts'], rawPath);
    for (const part of ['home', 'Users', 'ana', 'shop', 'src', 'C:'])
      assert.ok(!judged.failed.join(' ').includes(part), `${rawPath}: leaked ${part}`);
  }
});

test('V1.115 F1: Jest 30 skipped suites omitting skipped-suite assertions from totals are accepted while strict refusals stay', () => {
  // jest-runner-eslint shape: 1 passed suite (2 passed, 1 pending) + 2 skipped suites each with
  // 1 skipped assertion; Jest reports numTotalTests=3, numPendingTests=1 (excluding the 2 skipped-suite assertions).
  const skippedSuites = baselineJest({
    numTotalTestSuites: 3,
    numPassedTestSuites: 1,
    numPendingTestSuites: 2,
    numTotalTests: 3,
    numPassedTests: 2,
    numPendingTests: 1,
    numTodoTests: 0,
    testResults: [
      {
        name: 'src/sum.test.ts',
        status: 'passed',
        assertionResults: [
          {
            ancestorTitles: ['sum'],
            title: 'adds',
            status: 'passed',
            invocations: 1,
            retryReasons: [],
            failureMessages: [],
          },
          {
            ancestorTitles: ['sum'],
            title: 'subtracts',
            status: 'passed',
            invocations: 1,
            retryReasons: [],
            failureMessages: [],
          },
          {
            ancestorTitles: ['sum'],
            title: 'normal skip',
            status: 'pending',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
        ],
      },
      {
        name: 'src/lint-a.ts',
        status: 'skipped',
        assertionResults: [
          {
            ancestorTitles: [],
            title: 'eslint',
            status: 'skipped',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
        ],
      },
      {
        name: 'src/lint-b.ts',
        status: 'skipped',
        assertionResults: [
          {
            ancestorTitles: [],
            title: 'eslint',
            status: 'skipped',
            invocations: 0,
            retryReasons: [],
            failureMessages: [],
          },
        ],
      },
    ],
  });
  const ok = judgeBytes(skippedSuites);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.passed, 2);
  assert.equal(ok.skipped, 3);
  assert.deepEqual(ok.failed, []);

  // Refusal twin 1: forged numTotalTests off by 1 from both exact and skipped-suite-adjusted counts.
  const wrongTotal = JSON.parse(new TextDecoder().decode(skippedSuites)) as Record<string, unknown>;
  wrongTotal['numTotalTests'] = 4;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(wrongTotal))), UnreadableReport);

  // Refusal twin 2: skipped suite with a passed assertion (with valid invocations: 1) still refuses.
  const passedInSkipped = JSON.parse(new TextDecoder().decode(skippedSuites)) as {
    testResults: { assertionResults: { status: string; invocations: number }[] }[];
  };
  passedInSkipped.testResults[1]!.assertionResults[0]!.status = 'passed';
  passedInSkipped.testResults[1]!.assertionResults[0]!.invocations = 1;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(passedInSkipped))), UnreadableReport);

  // Refusal twin 3: asymmetric deltas (lowering only numTotalTests or only numPendingTests) refuse.
  const onlyTotalLowered = JSON.parse(new TextDecoder().decode(skippedSuites)) as Record<
    string,
    unknown
  >;
  onlyTotalLowered['numPendingTests'] = 3;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(onlyTotalLowered))), UnreadableReport);

  const onlyPendingLowered = JSON.parse(new TextDecoder().decode(skippedSuites)) as Record<
    string,
    unknown
  >;
  onlyPendingLowered['numTotalTests'] = 5;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(onlyPendingLowered))), UnreadableReport);

  // Refusal twin 4: lowering both counts by MORE than skippedSuitePending or by only a PARTIAL delta (1 of 2) refuses.
  const partialLowered = JSON.parse(new TextDecoder().decode(skippedSuites)) as Record<
    string,
    unknown
  >;
  partialLowered['numTotalTests'] = 4;
  partialLowered['numPendingTests'] = 2;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(partialLowered))), UnreadableReport);

  const overLowered = JSON.parse(new TextDecoder().decode(skippedSuites)) as Record<
    string,
    unknown
  >;
  overLowered['numTotalTests'] = 2;
  overLowered['numPendingTests'] = 0;
  assert.throws(() => jestJson(Buffer.from(JSON.stringify(overLowered))), UnreadableReport);

  // Refusal twin 5: omitting a pending assertion from a passed/focused suite (skippedSuitePending === 0) refuses.
  const passedSuiteOmitted = baselineJest({
    numTotalTestSuites: 1,
    numPassedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: 'src/sum.test.ts',
        status: 'passed',
        assertionResults: [
          { ancestorTitles: ['sum'], title: 'adds', status: 'passed', invocations: 1 },
          { ancestorTitles: ['sum'], title: 'normal skip', status: 'pending', invocations: 0 },
        ],
      },
    ],
  });
  assert.throws(() => jestJson(passedSuiteOmitted), UnreadableReport);

  // All-skipped Jest 30 report (0 passed, 2 pending in skipped suite, numTotalTests: 0, numPendingTests: 0) blocks no_results.
  const allSkipped = baselineJest({
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numPendingTestSuites: 1,
    numTotalTests: 0,
    numPassedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: 'src/lint-only.ts',
        status: 'skipped',
        assertionResults: [
          { ancestorTitles: [], title: 'case 1', status: 'pending', invocations: 0 },
          { ancestorTitles: [], title: 'case 2', status: 'pending', invocations: 0 },
        ],
      },
    ],
  });
  const allSkippedJudged = judgeBytes(allSkipped);
  assert.equal(allSkippedJudged.passed, 0);
  assert.equal(allSkippedJudged.skipped, 2);
  assert.deepEqual(allSkippedJudged.failed, []);
  assert.ok(allSkippedJudged.problems.length > 0);
});
