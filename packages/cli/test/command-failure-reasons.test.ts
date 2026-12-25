// V1.140: Failure reason beside the failed test's name (JUnit XML, Go JSON, Jest JSON, TRX) and
// compile-error reporting when a command exits non-zero without writing any report.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { watchCommands } from '../src/commands/answer.ts';
import {
  firstLinesBounded,
  formatFailedLines,
  formatFailureReasons,
  lastLinesBounded,
  MAX_COMPILE_TAIL_CHARS,
  MAX_COMPILE_TAIL_LINES,
  MAX_TEST_MESSAGE_CHARS,
  MAX_TEST_MESSAGE_LINES,
  MAX_TOTAL_MESSAGE_CHARS,
  sanitizeLines,
  stripControlSequences,
} from '../src/commands/failure-text.ts';
import { goJson } from '../src/commands/formats/go-json.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  runOnce,
  suite,
} from './support/test-command.ts';

const plan = (value: Record<string, unknown>) => ({ 'plan.json': JSON.stringify(value) });

test('failure-text strips ANSI/control sequences, redacts secret lines individually, and enforces line-cut per-test and total budgets', () => {
  // 1. ANSI CSI, OSC, and C0 control chars removed while keeping readable text and newlines.
  const ansi =
    '\x1b[96msrc/app.ts\x1b[0m:\x1b[93m12\x1b[0m - \x1b]0;title\x07boom\x00\r\nnext line\x07';
  assert.equal(stripControlSequences(ansi), 'src/app.ts:12 - boom\nnext line');

  // 2. Per-line secret redaction keeps safe assertion lines intact and withholds secrets + PEM blocks.
  const secretToken = ['ghp', 'A'.repeat(24)].join('_');
  const bearerToken = ['Bearer', 'z'.repeat(24)].join(' ');
  const credUrl = ['https://', 'user', ':', 'pw99', '@db.example.test/app'].join('');
  const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemBody = 'synthetic-pem-body-line-0123456789';
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const raw = [
    'AssertionError: expected 2 to equal 3',
    `Authorization: ${bearerToken}`,
    '  at sum (src/sum.ts:4:9)',
    `token=${secretToken}`,
    `url=${credUrl}`,
    pemBegin,
    pemBody,
    pemEnd,
    'after key line',
  ].join('\n');
  const clean = sanitizeLines(raw);
  assert.deepEqual(clean, [
    'AssertionError: expected 2 to equal 3',
    '[withheld]',
    '  at sum (src/sum.ts:4:9)',
    '[withheld]',
    '[withheld]',
    '[withheld]',
    '[withheld]',
    '[withheld]',
    'after key line',
  ]);
  for (const secret of [secretToken, bearerToken, 'pw99', pemBody]) {
    assert.ok(!clean.join('\n').includes(secret), `leaked secret: ${secret}`);
  }

  // 3. Per-test line cap and line-boundary char cut (never cuts mid-line when earlier lines fit).
  const manyLines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}: detail text`).join('\n');
  const cappedByLines = firstLinesBounded(manyLines);
  assert.equal(cappedByLines.split('\n').length, MAX_TEST_MESSAGE_LINES);
  assert.ok(cappedByLines.startsWith('line 1: detail text'));
  assert.ok(!cappedByLines.includes('line 7:'));

  const boundaryLines = [
    'a'.repeat(150),
    'b'.repeat(150),
    'c'.repeat(150), // 150 + 1 + 150 + 1 + 150 = 452 > 400 -> cut cleanly before line 3
  ].join('\n');
  const cappedByChars = firstLinesBounded(boundaryLines);
  assert.equal(cappedByChars, `${'a'.repeat(150)}\n${'b'.repeat(150)}`);
  assert.ok(cappedByChars.length <= MAX_TEST_MESSAGE_CHARS);

  // Single oversized line truncates with ellipsis rather than returning empty.
  const singleHuge = 'x'.repeat(MAX_TEST_MESSAGE_CHARS + 100);
  const cappedSingle = firstLinesBounded(singleHuge);
  assert.equal(cappedSingle.length, MAX_TEST_MESSAGE_CHARS);
  assert.ok(cappedSingle.endsWith('…'));

  // 4. Total budget across many failed tests caps aggregate length cleanly.
  const manyFailures = Array.from({ length: 20 }, (_, i) => ({
    name: `Test${i + 1}`,
    message: `${'m'.repeat(350)}\nsecond line`,
  }));
  const reasons = formatFailureReasons(manyFailures);
  const totalChars = reasons.reduce((sum, entry) => sum + entry.reason.length, 0);
  assert.ok(totalChars <= MAX_TOTAL_MESSAGE_CHARS, `totalChars ${totalChars} exceeded limit`);
  assert.ok(
    reasons.length < manyFailures.length,
    'total budget must stop before all 20 full entries',
  );

  // 5. lastLinesBounded keeps the end cut at a line boundary, strips ANSI, and withholds secrets.
  const tailLines = [
    ...Array.from({ length: 40 }, (_, i) => `noise ${i + 1}`),
    `\x1b[31mMain.java:14: error: ';' expected\x1b[0m`,
    `secret=${secretToken}`,
    '1 error',
  ].join('\n');
  const tail = lastLinesBounded(Buffer.from(tailLines, 'utf8'));
  assert.ok(tail.split('\n').length <= MAX_COMPILE_TAIL_LINES);
  assert.ok(tail.length <= MAX_COMPILE_TAIL_CHARS);
  assert.ok(tail.includes("Main.java:14: error: ';' expected"));
  assert.ok(tail.includes('[withheld]'));
  assert.ok(tail.endsWith('1 error'));
  assert.ok(!tail.includes('\x1b'));
  assert.ok(!tail.includes(secretToken));

  // 6. formatFailedLines places reasons beside names and leaves nameless entries untouched.
  assert.deepEqual(
    formatFailedLines(['TestA', 'TestB'], [{ name: 'TestA', reason: 'expected 1, got 2' }]),
    ['TestA: expected 1, got 2', 'TestB'],
  );
  assert.deepEqual(formatFailedLines(['TestA'], undefined), ['TestA']);
});

test('watchCommands attaches sanitized failure reasons and compile-error output tails without modules advice', async (t) => {
  const secret = 'sk-' + 'watchsecret1234567890';
  const junitXml = suite(
    `<testcase classname="CalcTest" name="adds"><failure message="expected 5, got -1">expected 5, got -1\ntoken=${secret}\n  at CalcTest.adds</failure></testcase>`,
  );
  const red = await runOnce(t, command(), plan({ exit: 1, write: { 'target/a.xml': junitXml } }));
  using redWatch = watchCommands(
    red.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const redCmd = redWatch.answer({ folder: join(red.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(redCmd.failed, ['CalcTest adds']);
  assert.deepEqual(redCmd.reasons, [
    {
      index: 0,
      name: 'CalcTest adds',
      reason: 'expected 5, got -1\n[withheld]\n  at CalcTest.adds',
    },
  ]);
  assert.ok(!JSON.stringify(redCmd).includes(secret));

  const compile = await runOnce(
    t,
    command({
      reports: [{ files: '{module}/target/TEST-*.xml', modules: ['{module}/src/*.java'] }],
    }),
    {
      ...plan({
        exit: 1,
        print: `\x1b[31mCalc.java:2: error: illegal start of expression\x1b[0m\nsecret=${secret}\n`,
      }),
      'core/src/Calc.java': '',
    },
  );
  using compileWatch = watchCommands(
    compile.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const compileCmd = compileWatch.answer({
    folder: join(compile.reports, 'kept'),
    passed: new Set(),
  }).commands![0]!;
  assert.deepEqual(compileCmd.problems, [
    'The command ended with exit code 1 before writing any test report.',
    'Calc.java:2: error: illegal start of expression\n[withheld]',
  ]);
  assert.ok(!JSON.stringify(compileCmd.problems).includes('modules'));
  assert.ok(!JSON.stringify(compileCmd).includes(secret));
});

test('JUnit XML, Go JSON, Jest JSON, and TRX carry sanitized failure reasons beside failed names, while reports without messages stay unchanged', async (t) => {
  // 1. JUnit XML with message + CDATA detail + secret line, plus counterpart with no message.
  const secret = 'sk-' + 'secret9876543210abcd';
  const junitWithMessage = suite(
    `<testcase classname="com.example.MathTest" name="adds">` +
      `<failure type="org.opentest4j.AssertionFailedError" message="expected: &lt;3&gt; but was: &lt;4&gt;"><![CDATA[org.opentest4j.AssertionFailedError: expected: <3> but was: <4>\nkey=${secret}\n\tat MathTest.adds(MathTest.java:12)]]></failure>` +
      `</testcase>`,
  );
  const junitRes = await commandWorld(
    t,
    plan({ exit: 1, write: { 'target/a.xml': junitWithMessage } }),
    configuration([command()]),
  ).verify();
  assert.equal(junitRes.line.reason, 'red_evidence');
  assert.deepEqual(junitRes.line.commands[0].failed, ['com.example.MathTest adds']);
  assert.deepEqual(junitRes.line.commands[0].reasons, [
    {
      index: 0,
      name: 'com.example.MathTest adds',
      reason:
        'org.opentest4j.AssertionFailedError: expected: <3> but was: <4>\n[withheld]\n  at MathTest.adds(MathTest.java:12)',
    },
  ]);
  assert.ok(!JSON.stringify(junitRes.line).includes(secret));

  // Counterpart: JUnit <failure/> with no message leaves `reasons` absent.
  const junitNoMsg = await commandWorld(
    t,
    plan({ exit: 1, write: { 'target/a.xml': FAILED } }),
    configuration([command()]),
  ).verify();
  assert.deepEqual(junitNoMsg.line.commands[0].failed, ['keeps']);
  assert.equal(junitNoMsg.line.commands[0].reasons, undefined);

  // 2. Go JSON: failed test keeps output (without === RUN / --- FAIL boilerplate), passing test
  //    output is ignored, and build-fail carries build-output compiler error.
  const goEvents =
    [
      { Action: 'start', Package: 'example.com/calc' },
      { Action: 'run', Package: 'example.com/calc', Test: 'TestOk' },
      { Action: 'output', Package: 'example.com/calc', Test: 'TestOk', Output: 'ok log\n' },
      { Action: 'pass', Package: 'example.com/calc', Test: 'TestOk' },
      { Action: 'run', Package: 'example.com/calc', Test: 'TestSum' },
      {
        Action: 'output',
        Package: 'example.com/calc',
        Test: 'TestSum',
        Output: '=== RUN   TestSum\n',
      },
      {
        Action: 'output',
        Package: 'example.com/calc',
        Test: 'TestSum',
        Output: '    calc_test.go:11: got 4, want 3\n',
      },
      {
        Action: 'output',
        Package: 'example.com/calc',
        Test: 'TestSum',
        Output: '--- FAIL: TestSum (0.00s)\n',
      },
      { Action: 'fail', Package: 'example.com/calc', Test: 'TestSum' },
      { Action: 'fail', Package: 'example.com/calc' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  const goRes = await commandWorld(
    t,
    plan({ exit: 1, print: goEvents }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  ).verify();
  assert.equal(goRes.line.reason, 'red_evidence');
  assert.deepEqual(goRes.line.commands[0].failed, ['example.com/calc/TestSum']);
  assert.deepEqual(goRes.line.commands[0].reasons, [
    { index: 0, name: 'example.com/calc/TestSum', reason: '    calc_test.go:11: got 4, want 3' },
  ]);

  const goBuildFail =
    [
      {
        Action: 'build-output',
        ImportPath: 'example.com/calc',
        Output: '# example.com/calc [example.com/calc.test]\n',
      },
      {
        Action: 'build-output',
        ImportPath: 'example.com/calc',
        Output: './calc.go:5:12: syntax error: unexpected }\n',
      },
      { Action: 'build-fail', ImportPath: 'example.com/calc' },
      { Action: 'start', Package: 'example.com/calc' },
      { Action: 'fail', Package: 'example.com/calc', FailedBuild: 'example.com/calc' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  const goCompileRes = await commandWorld(
    t,
    plan({ exit: 1, print: goBuildFail }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  ).verify();
  assert.equal(goCompileRes.line.reason, 'red_evidence');
  assert.deepEqual(goCompileRes.line.commands[0].failed, ['example.com/calc']);
  assert.match(goCompileRes.line.commands[0].reasons[0].reason, /syntax error: unexpected \}/u);

  // 3. Jest JSON: failed assertion message with ANSI stripped + failed suite message.
  const jestReport = JSON.stringify({
    success: false,
    numTotalTestSuites: 2,
    numPassedTestSuites: 0,
    numFailedTestSuites: 2,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: '/repo/sum.test.ts',
        status: 'failed',
        assertionResults: [
          {
            ancestorTitles: ['sum'],
            title: 'adds two numbers',
            status: 'failed',
            failureMessages: ['\x1b[31mExpected: 3\nReceived: 4\x1b[0m'],
          },
        ],
      },
      {
        name: '/repo/broken.test.ts',
        status: 'failed',
        message: '\x1b[96mbroken.test.ts\x1b[0m: TS1005: "}" expected',
        assertionResults: [],
      },
    ],
  });
  const jestRes = await commandWorld(
    t,
    plan({ exit: 1, write: { '{reports}/jest.json': jestReport } }),
    configuration([command({ format: 'jest-json', reports: [{ files: '{reports}/*.json' }] })]),
  ).verify();
  assert.equal(jestRes.line.reason, 'red_evidence');
  assert.deepEqual(jestRes.line.commands[0].failed, ['sum > adds two numbers', 'broken.test.ts']);
  assert.deepEqual(jestRes.line.commands[0].reasons, [
    { index: 0, name: 'sum > adds two numbers', reason: 'Expected: 3\nReceived: 4' },
    { index: 1, name: 'broken.test.ts', reason: 'broken.test.ts: TS1005: "}" expected' },
  ]);

  // 4. TRX: <ErrorInfo><Message> extracted on failed test.
  const trxReport =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">' +
    '<Results>' +
    '<UnitTestResult executionId="11111111-1111-1111-1111-111111111111" testName="CartTests.EmptyTotal" outcome="Failed">' +
    '<Output><ErrorInfo><Message>Assert.Equal() Failure: Expected 0, Actual 1</Message></ErrorInfo></Output>' +
    '</UnitTestResult>' +
    '</Results>' +
    '<ResultSummary outcome="Failed"><Counters total="1" executed="1" passed="0" failed="1" /></ResultSummary>' +
    '</TestRun>';
  const trxRes = await commandWorld(
    t,
    plan({ exit: 1, write: { '{reports}/out.trx': trxReport } }),
    configuration([command({ format: 'trx', reports: [{ files: '{reports}/*.trx' }] })]),
  ).verify();
  assert.equal(trxRes.line.reason, 'red_evidence');
  assert.deepEqual(trxRes.line.commands[0].failed, ['CartTests.EmptyTotal']);
  assert.deepEqual(trxRes.line.commands[0].reasons, [
    {
      index: 0,
      name: 'CartTests.EmptyTotal',
      reason: 'Assert.Equal() Failure: Expected 0, Actual 1',
    },
  ]);
});

test('compile error with non-zero exit and zero reports reports exit code and sanitized output tail without modules advice, while green missing report keeps modules advice', async (t) => {
  const marks = '{module}/src/*.java';
  const cfg = configuration([
    command({ reports: [{ files: '{module}/target/TEST-*.xml', modules: [marks] }] }),
  ]);
  const secret = ['AKIA', '0'.repeat(16)].join('');

  // 1. Non-zero exit with zero reports written (Java compile error):
  const compileRes = await commandWorld(
    t,
    {
      ...plan({
        exit: 1,
        print: `\x1b[31m[ERROR] /repo/core/src/A.java:[7,12] ';' expected\x1b[0m\naws=${secret}\n[ERROR] BUILD FAILURE\n`,
      }),
      'core/src/A.java': '',
    },
    cfg,
  ).verify();
  assert.equal(compileRes.exit, EXIT.domainBlocked);
  assert.equal(compileRes.line.reason, 'red_evidence');
  assert.equal(
    compileRes.line.commands[0].problems[0],
    'The command ended with exit code 1 before writing any test report.',
  );
  assert.equal(
    compileRes.line.commands[0].problems[1],
    "[ERROR] /repo/core/src/A.java:[7,12] ';' expected\n[withheld]\n[ERROR] BUILD FAILURE",
  );
  assert.ok(!JSON.stringify(compileRes.line.commands[0].problems).includes('modules'));
  assert.ok(!JSON.stringify(compileRes.line.commands[0].problems).includes('No report at'));
  assert.ok(!JSON.stringify(compileRes.line).includes(secret));

  // 2. Non-zero exit with empty stdout on a stdout-report command (e.g. broken go.mod on stderr):
  const stdoutCompile = await commandWorld(
    t,
    plan({ exit: 1, complain: 'go: go.mod:2: unknown directive: bogus\n' }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  ).verify();
  assert.equal(stdoutCompile.line.reason, 'red_evidence');
  assert.deepEqual(stdoutCompile.line.commands[0].problems, [
    'The command ended with exit code 1 before writing any test report.',
    'go: go.mod:2: unknown directive: bogus',
  ]);

  // 3. Matching valid counterpart: green exit (0) with missing module report STILL gives modules advice.
  const greenMissing = await commandWorld(
    t,
    {
      ...plan({ exit: 0, write: { 'core/target/TEST-a.xml': PASSED } }),
      'core/src/A.java': '',
      'legacy/src/B.java': '',
    },
    cfg,
  ).verify();
  assert.equal(greenMissing.line.reason, 'no_results');
  assert.match(
    greenMissing.line.commands[0].problems[0],
    /The module "legacy" has no report.*add "!legacy" to "modules"/u,
  );
});

test('failure reasons stay bound to exact occurrences, honor the display cutoff, and never leak from rejected reports', async (t) => {
  // 1. Repeated name "a": first occurrence has no message, second has "second".
  //    The rendered lines must attach "second" to the second occurrence, not the first.
  const duplicateJunit = suite(
    '<testcase name="a"><failure/></testcase>' +
      '<testcase name="a"><failure message="second"/></testcase>',
  );
  const dupRun = await runOnce(
    t,
    command(),
    plan({ exit: 1, write: { 'target/a.xml': duplicateJunit } }),
  );
  using dupWatch = watchCommands(
    dupRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const dupCmd = dupWatch.answer({ folder: join(dupRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(dupCmd.failed, ['a', 'a']);
  assert.deepEqual(dupCmd.reasons, [{ index: 1, name: 'a', reason: 'second' }]);
  assert.deepEqual(formatFailedLines(dupCmd.failed, dupCmd.reasons), ['a', 'a: second']);

  // Matching distinct-name twin: "one" without message, "two" with "second".
  const distinctJunit = suite(
    '<testcase name="one"><failure/></testcase>' +
      '<testcase name="two"><failure message="second"/></testcase>',
  );
  const distRun = await runOnce(
    t,
    command(),
    plan({ exit: 1, write: { 'target/a.xml': distinctJunit } }),
  );
  using distWatch = watchCommands(
    distRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const distCmd = distWatch.answer({ folder: join(distRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(formatFailedLines(distCmd.failed, distCmd.reasons), ['one', 'two: second']);

  // 2. Display cutoff alignment: 21 failures c0..c20 where only c20 carries text -> failed ends at
  //    c19 and reasons stays absent (never names c20). When c19 carries text, it stays attached at 19.
  const twentyOne = suite(
    Array.from({ length: 21 }, (_, i) =>
      i === 20
        ? `<testcase name="c${i}"><failure message="only on c20"/></testcase>`
        : `<testcase name="c${i}"><failure/></testcase>`,
    ).join(''),
  );
  const cutRun = await runOnce(
    t,
    command(),
    plan({ exit: 1, write: { 'target/a.xml': twentyOne } }),
  );
  using cutWatch = watchCommands(
    cutRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const cutCmd = cutWatch.answer({ folder: join(cutRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.equal(cutCmd.failed.length, 20);
  assert.equal(cutCmd.failed.at(-1), 'c19');
  assert.equal(cutCmd.reasons, undefined);

  const twentyAtEdge = suite(
    Array.from({ length: 21 }, (_, i) =>
      i === 19
        ? `<testcase name="c${i}"><failure message="at index 19"/></testcase>`
        : `<testcase name="c${i}"><failure/></testcase>`,
    ).join(''),
  );
  const edgeRun = await runOnce(
    t,
    command(),
    plan({ exit: 1, write: { 'target/a.xml': twentyAtEdge } }),
  );
  using edgeWatch = watchCommands(
    edgeRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const edgeCmd = edgeWatch.answer({ folder: join(edgeRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(edgeCmd.reasons, [{ index: 19, name: 'c19', reason: 'at index 19' }]);
  assert.equal(formatFailedLines(edgeCmd.failed, edgeCmd.reasons).at(-1), 'c19: at index 19');

  // 3. Rejected JUnit report after visiting a failed case with a message: failed stays empty,
  //    problems names the unreadable report, and reasons stays absent (zero callback leak).
  const rejectedMidParse =
    '<testsuite name="bad">' +
    '<testcase name="seen"><failure message="must not leak"/></testcase>' +
    '<testcase name="nested"><testcase name="inner"/></testcase>' +
    '</testsuite>';
  const rejRun = await runOnce(
    t,
    command(),
    plan({ exit: 1, write: { 'target/a.xml': rejectedMidParse } }),
  );
  using rejWatch = watchCommands(
    rejRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const rejCmd = rejWatch.answer({ folder: join(rejRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(rejCmd.failed, []);
  assert.equal(rejCmd.reasons, undefined);
  assert.ok(rejCmd.problems.some((line) => /unreadable/u.test(line)));

  // Same rejected-report guarantee for TRX, Jest JSON, and Go JSON:
  const rejectedTrx =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">' +
    '<Results>' +
    '<UnitTestResult executionId="11111111-1111-1111-1111-111111111111" testName="Seen" outcome="Failed">' +
    '<Output><ErrorInfo><Message>trx leak</Message></ErrorInfo></Output>' +
    '</UnitTestResult>' +
    '</Results>' +
    '<ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0" /></ResultSummary>' +
    '</TestRun>';
  const trxRej = await runOnce(
    t,
    command({ format: 'trx', reports: [{ files: '{reports}/*.trx' }] }),
    plan({ exit: 1, write: { '{reports}/bad.trx': rejectedTrx } }),
  );
  using trxRejWatch = watchCommands(
    trxRej.reports,
    [{ name: 'tests', format: 'trx' }],
    () => undefined,
    () => null,
  );
  const trxRejCmd = trxRejWatch.answer({ folder: join(trxRej.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(trxRejCmd.failed, []);
  assert.equal(trxRejCmd.reasons, undefined);
  assert.ok(trxRejCmd.problems.some((line) => /unreadable/u.test(line)));

  // Repeated name and rejected report on Jest JSON and Go JSON:
  const dupJest = JSON.stringify({
    success: false,
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 2,
    numPassedTests: 0,
    numFailedTests: 2,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: '/repo/dup.test.ts',
        status: 'failed',
        assertionResults: [
          { ancestorTitles: [], title: 'dup', status: 'failed', failureMessages: [] },
          { ancestorTitles: [], title: 'dup', status: 'failed', failureMessages: ['second jest'] },
        ],
      },
    ],
  });
  const dupJestRun = await runOnce(
    t,
    command({ format: 'jest-json', reports: [{ files: '{reports}/*.json' }] }),
    plan({ exit: 1, write: { '{reports}/jest.json': dupJest } }),
  );
  using dupJestWatch = watchCommands(
    dupJestRun.reports,
    [{ name: 'tests', format: 'jest-json' }],
    () => undefined,
    () => null,
  );
  const dupJestCmd = dupJestWatch.answer({
    folder: join(dupJestRun.reports, 'kept'),
    passed: new Set(),
  }).commands![0]!;
  assert.deepEqual(dupJestCmd.reasons, [{ index: 1, name: 'dup', reason: 'second jest' }]);
  assert.deepEqual(formatFailedLines(dupJestCmd.failed, dupJestCmd.reasons), [
    'dup',
    'dup: second jest',
  ]);

  const rejGo =
    [
      { Action: 'start', Package: 'example.com/bad' },
      { Action: 'run', Package: 'example.com/bad', Test: 'TestFail' },
      {
        Action: 'output',
        Package: 'example.com/bad',
        Test: 'TestFail',
        Output: '    bad_test.go:4: go leak\n',
      },
      { Action: 'fail', Package: 'example.com/bad', Test: 'TestFail' },
      // Missing package terminal event -> reader rejects as unfinished package.
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  const rejGoRun = await runOnce(
    t,
    command({ format: 'go-json', reports: 'stdout' }),
    plan({ exit: 1, print: rejGo }),
  );
  using rejGoWatch = watchCommands(
    rejGoRun.reports,
    [{ name: 'tests', format: 'go-json' }],
    () => undefined,
    () => null,
  );
  const rejGoCmd = rejGoWatch.answer({
    folder: join(rejGoRun.reports, 'kept'),
    passed: new Set(),
  }).commands![0]!;
  assert.deepEqual(rejGoCmd.failed, []);
  assert.equal(rejGoCmd.reasons, undefined);
  assert.ok(rejGoCmd.problems.some((line) => /unreadable/u.test(line)));

  // Direct reader check: none of the four readers invokes `onFailure` on a rejected report.
  const rejJest = JSON.stringify({
    success: false,
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: '/repo/a.test.ts',
        status: 'failed',
        assertionResults: [
          { ancestorTitles: [], title: 'seen', status: 'failed', failureMessages: ['jest leak'] },
          'not-an-object',
        ],
      },
    ],
  });
  for (const [label, readerFn, bytes] of [
    ['junit-xml', junitXml, Buffer.from(rejectedMidParse)],
    ['trx', trx, Buffer.from(rejectedTrx)],
    ['jest-json', jestJson, Buffer.from(rejJest)],
    ['go-json', goJson, Buffer.from(rejGo)],
  ] as const) {
    let calls = 0;
    assert.throws(() => readerFn(bytes, () => (calls += 1)), UnreadableReport, label);
    assert.equal(calls, 0, `${label} must not invoke onFailure on a rejected report`);
  }
});
