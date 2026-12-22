// Reading Jest's native `--json` reports through the command adapter. Each refusal stands beside
// its valid counterpart.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reportReader } from '../src/commands/formats/index.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { command, runOnce, type ToolPlan } from './support/test-command.ts';

const fixtures = fileURLToPath(new URL('./fixtures/reports/javascript', import.meta.url));
const fixtureBytes = (name: string) => readFileSync(join(fixtures, name));
const fixtureText = (name: string) => readFileSync(join(fixtures, name), 'utf8');
const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });

function minimalJest(overrides: Record<string, unknown> = {}): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      success: true,
      wasInterrupted: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numPendingTestSuites: 0,
      numRuntimeErrorTestSuites: 0,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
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
      ],
      ...overrides,
    }),
  );
}

test('the format registry exposes jest-json', () => {
  assert.equal(reportReader('jest-json'), jestJson);
});

test('real Jest reports match the expected counts and flaky markers', () => {
  const rows: readonly [
    string,
    {
      readonly passed: number;
      readonly failed: number;
      readonly skipped: number;
      readonly flaky: number;
    },
  ][] = [
    ['jest-green.json', { passed: 6, failed: 0, skipped: 0, flaky: 0 }],
    ['jest-red.json', { passed: 5, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-compile-error-ts.json', { passed: 0, failed: 2, skipped: 0, flaky: 0 }],
    ['jest-compile-error-syntax.json', { passed: 2, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-runtime-throw.json', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-beforeall-throw.json', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-no-tests.json', { passed: 0, failed: 0, skipped: 0, flaky: 0 }],
    ['jest-all-skipped.json', { passed: 0, failed: 0, skipped: 3, flaky: 0 }],
    ['jest-mixed-skipped.json', { passed: 6, failed: 0, skipped: 2, flaky: 0 }],
    ['jest-retry-flaky.json', { passed: 6, failed: 0, skipped: 0, flaky: 1 }],
    ['jest-retry-flaky-logged.json', { passed: 5, failed: 0, skipped: 0, flaky: 1 }],
    ['jest-retry-red.json', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-snapshot-ci.json', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
    ['jest-exit0.json', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
  ];
  for (const [file, expected] of rows) {
    const cases = jestJson(fixtureBytes(file));
    assert.deepEqual(
      {
        passed: cases.filter((entry) => entry.outcome === 'passed').length,
        failed: cases.filter((entry) => entry.outcome === 'failed').length,
        skipped: cases.filter((entry) => entry.outcome === 'skipped').length,
        flaky: cases.filter((entry) => entry.flaky === true).length,
      },
      expected,
      file,
    );
  }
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

test('jest-json refuses malformed input and forged totals while keeping every failure red', () => {
  assert.deepEqual(jestJson(minimalJest()), [{ id: 'sum > adds numbers', outcome: 'passed' }]);

  // Refusals: malformed UTF-8, broken JSON, missing fields, unknown statuses, forged totals.
  const refused: readonly [string, Uint8Array][] = [
    ['invalid UTF-8', Uint8Array.of(0x7b, 0xff)],
    ['broken JSON', Buffer.from('{')],
    ['JSON array', Buffer.from('[]')],
    ['missing success', minimalJest({ success: undefined })],
    ['invalid wasInterrupted', minimalJest({ wasInterrupted: 'no' })],
    ['missing testResults', minimalJest({ testResults: undefined })],
    ['negative total', minimalJest({ numTotalTests: -1 })],
    ['fractional total', minimalJest({ numPassedTests: 1.5 })],
    ['invalid snapshot', minimalJest({ snapshot: 'bad' })],
    ['invalid snapshot.failure', minimalJest({ snapshot: { failure: 'yes' } })],
    [
      'unknown suite status',
      minimalJest({
        testResults: [{ name: 'a.test.ts', status: 'unknown', assertionResults: [] }],
      }),
    ],
    [
      'unknown assertion status',
      minimalJest({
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
      minimalJest({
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
    ['forged numTotalTests > assertions', minimalJest({ numTotalTests: 2 })],
    ['forged numTotalTests < assertions', minimalJest({ numTotalTests: 0 })],
    ['forged numTotalTestSuites > suites', minimalJest({ numTotalTestSuites: 2 })],
    ['forged numTotalTestSuites < suites', minimalJest({ numTotalTestSuites: 0 })],
    ['forged numPassedTests != passed', minimalJest({ numPassedTests: 0 })],
    ['forged numPendingTests > skipped', minimalJest({ numPendingTests: 1 })],
  ];
  for (const [label, bytes] of refused)
    assert.throws(() => jestJson(bytes), UnreadableReport, label);

  // Top-level failure flags always produce a failed case even when assertions passed.
  for (const [label, override] of [
    ['success false', { success: false }],
    ['wasInterrupted true', { wasInterrupted: true }],
    ['snapshot failure', { snapshot: { failure: true } }],
    ['snapshot unmatched', { snapshot: { unmatched: 1 } }],
    ['snapshot unchecked', { snapshot: { unchecked: 2 } }],
    ['failed suite count', { numFailedTestSuites: 1 }],
    ['runtime error suite count', { numRuntimeErrorTestSuites: 1 }],
    ['failed test count', { numFailedTests: 1 }],
  ] as const) {
    const cases = jestJson(minimalJest(override));
    assert.ok(
      cases.some((entry) => entry.outcome === 'failed'),
      label,
    );
  }

  // A red file stays red even if its summary counts are inconsistent.
  const redWithBadTotals = jestJson(
    minimalJest({
      success: false,
      numTotalTests: 99,
      testResults: [
        {
          name: 'src/a.test.ts',
          status: 'failed',
          assertionResults: [{ ancestorTitles: [], title: 'fails', status: 'failed' }],
        },
      ],
    }),
  );
  assert.equal(
    redWithBadTotals.some((entry) => entry.outcome === 'failed'),
    true,
  );

  // Suite-level failure IDs use only the file name, never leaking host paths.
  for (const rawPath of ['/workspace/project/src/broken.test.ts', 'project\\src\\broken.test.ts']) {
    const suiteFailure = jestJson(
      minimalJest({
        success: false,
        numFailedTestSuites: 1,
        numTotalTests: 0,
        numPassedTests: 0,
        testResults: [{ name: rawPath, status: 'failed', assertionResults: [] }],
      }),
    );
    assert.deepEqual(suiteFailure, [{ id: 'broken.test.ts', outcome: 'failed' }], rawPath);
  }
});
