import assert from 'node:assert/strict';
import test from 'node:test';
import { failedCases, reportedFailures } from '../src/red-steps.ts';
import { readReport, reportReader } from '../src/commands/formats/index.ts';

test('a command and the native answer keep repeated failures in report order', () => {
  const xml = Buffer.from(
    '<testsuites tests="3" failures="1" errors="1"><testsuite name="a" tests="3" failures="1" errors="1">' +
      '<testcase name="same" classname="a"/><testcase name="same" classname="a" failure="wrong"/>' +
      '<testcase name="same" classname="a"><error>load</error></testcase></testsuite></testsuites>',
  );
  const command = readReport(reportReader('junit-xml')!, xml);
  assert.equal(command.outcome, 'read');
  assert.deepEqual(
    command.cases.map((c) => [c.id, c.outcome, c.message]),
    [
      ['a same', 'passed', undefined],
      ['a same', 'failed', 'wrong'],
      ['a same', 'failed', 'load'],
    ],
  );
  for (const runner of ['vitest', 'pytest'])
    assert.deepEqual(failedCases(runner, xml), ['a same', 'a same']);
  assert.deepEqual(failedCases('node', xml), ['a > same', 'a > same']);
  assert.deepEqual(failedCases('node', xml.subarray(0, -1)), []);
});

test('a failing Node todo stays skipped and a pytest collection skip keeps the next failure visible', () => {
  const report = (first: string) =>
    Buffer.from(
      '<testsuites>' + first + '<testcase name="wrong"><failure/></testcase></testsuites>',
    );
  assert.deepEqual(
    failedCases(
      'node',
      report('<testcase name="todo"><failure/><skipped type="todo"/></testcase>'),
    ),
    ['wrong'],
  );
  assert.deepEqual(
    failedCases('pytest', report('<testcase classname="" name="other"><skipped/></testcase>')),
    ['wrong'],
  );
});

test('a Jest suite that failed before its first assertion uses the command reader', () => {
  const report = Buffer.from(
    JSON.stringify({
      success: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 0,
      numFailedTestSuites: 1,
      numPendingTestSuites: 0,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: [
        { name: 'setup.js', status: 'failed', message: 'cannot load', assertionResults: [] },
      ],
    }),
  );
  assert.deepEqual(failedCases('jest', report), ['setup.js']);
});

test('expected failures and successful retries stay separate from Playwright global setup', () => {
  const report = Buffer.from(
    JSON.stringify({
      suites: [
        {
          specs: [
            {
              title: 'case',
              tests: [
                { status: 'expected', results: [{ status: 'failed' }] },
                { status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] },
              ],
            },
          ],
        },
      ],
      errors: [{ message: 'global setup failed' }],
    }),
  );
  assert.deepEqual(reportedFailures('playwright', report), { failed: [], globalSetup: true });
});
