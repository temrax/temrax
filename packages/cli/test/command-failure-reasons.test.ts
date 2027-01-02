// V1.140: Failure reason beside the failed test's name (JUnit XML, Go JSON, Jest JSON, TRX) and
// compile-error reporting when a command exits non-zero without writing any report.
import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
import { reportReader } from '../src/commands/formats/index.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { junitAnswer, junitXml } from '../src/commands/formats/junit-xml.ts';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { readXml } from '../src/commands/formats/xml.ts';
import { indexPath, judgeReports, type ReportIndex } from '../src/commands/judge.ts';
import { cures, runCure } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  holding,
  PASSED,
  runOnce,
  suite,
} from './support/test-command.ts';

const fixture = (...parts: string[]) =>
  readFileSync(join(import.meta.dirname, 'fixtures', 'reports', ...parts));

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

  // 3. Per-test line cap and char cut: the line that no longer fits is cut with a mark.
  const manyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}: detail text`).join('\n');
  const cappedByLines = firstLinesBounded(manyLines);
  assert.equal(cappedByLines.split('\n').length, MAX_TEST_MESSAGE_LINES);
  assert.ok(cappedByLines.startsWith('line 1: detail text'));
  assert.ok(!cappedByLines.includes('line 17:'));

  const boundaryLines = [
    'a'.repeat(400),
    'b'.repeat(400),
    'c'.repeat(400), // 400 + 1 + 400 + 1 + 198 = 1000 -> line 3 is cut
  ].join('\n');
  const cappedByChars = firstLinesBounded(boundaryLines);
  assert.equal(cappedByChars, `${'a'.repeat(400)}\n${'b'.repeat(400)}\n${'c'.repeat(197)}…`);
  assert.equal(cappedByChars.length, MAX_TEST_MESSAGE_CHARS);

  // Single oversized line truncates with ellipsis rather than returning empty.
  const singleHuge = 'x'.repeat(MAX_TEST_MESSAGE_CHARS + 100);
  const cappedSingle = firstLinesBounded(singleHuge);
  assert.equal(cappedSingle.length, MAX_TEST_MESSAGE_CHARS);
  assert.ok(cappedSingle.endsWith('…'));

  // 4. Total budget across many failed tests caps aggregate length cleanly.
  const manyFailures = Array.from({ length: 20 }, (_, i) => ({
    name: `Test${i + 1}`,
    message: `${'m'.repeat(450)}\nsecond line`,
  }));
  const reasons = formatFailureReasons(manyFailures);
  const totalChars = reasons.reduce((sum, entry) => sum + entry.reason.length, 0);
  assert.ok(totalChars <= MAX_TOTAL_MESSAGE_CHARS, `totalChars ${totalChars} exceeded limit`);
  assert.equal(reasons.length, 20, 'every shown failure keeps the beginning of its message');
  assert.ok(
    reasons.some((entry) => entry.reason.length < 462),
    'the total budget cannot hold all 20 in full',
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

test('Mocha setup reasons do not displace a real failure in another report', async (t) => {
  const write = {
    'target/a.xml':
      '<testsuite tests="0" errors="1" skipped="-1">' +
      '<testcase name="before all"><failure>setup broke</failure></testcase></testsuite>',
    'target/b.xml': suite('<testcase name="keeps"><failure>expected 5</failure></testcase>'),
  };
  const run = await runOnce(t, command(), plan({ exit: 1, write }));
  using watch = watchCommands(
    run.reports,
    [command()],
    () => undefined,
    () => null,
  );
  const answer = watch.answer({
    folder: join(run.reports, 'kept'),
    passed: new Set(),
    setupCheck: true,
  }).commands![0]!;
  assert.deepEqual(answer.failed, ['keeps']);
  assert.deepEqual(answer.reasons, [
    { index: 0, name: 'keeps', reason: 'expected 5' },
    { name: 'before all', reason: 'setup broke' },
  ]);
  assert.equal(answer.reports?.length, 1);
  assert.match(answer.problems.join(' '), /unreadable: the total "skipped"/u);
});

test('Mocha xunit with exit zero keeps the unreadable report problem in the local answer', async (t) => {
  const xml =
    '<testsuite tests="0" failures="0" errors="1" skipped="-1">' +
    '<testcase name="before all"><failure>setup broke</failure></testcase></testsuite>';
  const run = await runOnce(t, command(), plan({ exit: 0, write: { 'target/a.xml': xml } }));
  using watch = watchCommands(
    run.reports,
    [command()],
    () => undefined,
    () => null,
  );
  const answer = watch.answer({ folder: join(run.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.match(answer.problems.join(' '), /unreadable: the total "skipped"/u);
  assert.deepEqual(answer.failed, []);
  assert.equal(answer.reasons, undefined);
  assert.equal(answer.reports, undefined);
});

test('Mocha xunit shows the failed hook locally without accepting its negative total as evidence', async (t) => {
  const hook = '<testcase name="before all"><failure>setup broke</failure></testcase>';
  const xml =
    '<testsuite name="Mocha Tests" tests="0" failures="0" errors="1" skipped="-1">' +
    hook +
    '</testsuite>';
  const red = await runOnce(t, command(), plan({ exit: 1, write: { 'target/a.xml': xml } }));
  assert.equal(red.evidence, 'tool_failed');
  using watch = watchCommands(
    red.reports,
    [command()],
    () => undefined,
    () => null,
  );
  const answer = watch.answer({ folder: join(red.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(answer.failed, ['before all']);
  assert.deepEqual(answer.reasons, [{ index: 0, name: 'before all', reason: 'setup broke' }]);

  for (const bad of [
    xml.replace('-1', '-2'),
    xml.replace('-1', '-01'),
    xml.replace(hook, '<testcase name="pass"/>').replace('errors="1"', 'errors="0"'),
    xml.replace('errors="1"', 'errors="-1"'),
    xml.replace('tests="0"', 'tests="3"'),
    xml.replace('skipped=', 'disabled="-1" skipped='),
    xml.replace('</testsuite>', '<failure/></testsuite>'),
  ]) {
    const messages: string[] = [];
    assert.throws(
      () => junitAnswer(Buffer.from(bad), (_, msg) => messages.push(msg)),
      UnreadableReport,
    );
    assert.deepEqual(messages, []);
  }
  for (const valid of [PASSED, FAILED, xml.replace('-1', '0')])
    assert.deepEqual(junitAnswer(Buffer.from(valid)), junitXml(Buffer.from(valid)));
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
  const junitWorld = commandWorld(
    t,
    plan({ exit: 1, write: { 'target/a.xml': junitWithMessage } }),
    configuration([command()]),
  );
  const junitRes = await junitWorld.verify();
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
  const junitState = join(junitWorld.home, '.temrax', 'state');
  const junitAllowed = new Set([
    ...(junitRes.line.commands[0].output ? [junitRes.line.commands[0].output] : []),
    ...(junitRes.line.commands[0].reports ?? []),
  ]);
  for (const needle of [secret, 'expected: <3> but was: <4>']) {
    for (const file of holding(junitState, needle)) {
      assert.ok(junitAllowed.has(file), `failure text leaked into state file ${file}`);
    }
  }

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
        Output: `    Authorization: ${['Bearer', 'z'.repeat(24)].join(' ')}\n`,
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
  const goWorld = commandWorld(
    t,
    plan({ exit: 1, print: goEvents }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  );
  const goRes = await goWorld.verify();
  assert.equal(goRes.line.reason, 'red_evidence');
  assert.deepEqual(goRes.line.commands[0].failed, ['example.com/calc/TestSum']);
  assert.deepEqual(goRes.line.commands[0].reasons, [
    {
      index: 0,
      name: 'example.com/calc/TestSum',
      reason: '    calc_test.go:11: got 4, want 3\n[withheld]',
    },
  ]);
  assert.ok(!JSON.stringify(goRes.line).includes('z'.repeat(24)));
  const goState = join(goWorld.home, '.temrax', 'state');
  const goAllowed = new Set([
    ...(goRes.line.commands[0].output ? [goRes.line.commands[0].output] : []),
    ...(goRes.line.commands[0].reports ?? []),
  ]);
  for (const needle of ['z'.repeat(24), 'got 4, want 3']) {
    for (const file of holding(goState, needle)) {
      assert.ok(goAllowed.has(file), `go failure text leaked into state file ${file}`);
    }
  }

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
  const jestWorld = commandWorld(
    t,
    plan({ exit: 1, write: { '{reports}/jest.json': jestReport } }),
    configuration([command({ format: 'jest-json', reports: [{ files: '{reports}/*.json' }] })]),
  );
  const jestRes = await jestWorld.verify();
  assert.equal(jestRes.line.reason, 'red_evidence');
  assert.deepEqual(jestRes.line.commands[0].failed, ['sum > adds two numbers', 'broken.test.ts']);
  assert.deepEqual(jestRes.line.commands[0].reasons, [
    { index: 0, name: 'sum > adds two numbers', reason: 'Expected: 3\nReceived: 4' },
    { index: 1, name: 'broken.test.ts', reason: 'broken.test.ts: TS1005: "}" expected' },
  ]);
  const jestState = join(jestWorld.home, '.temrax', 'state');
  const jestAllowed = new Set([
    ...(jestRes.line.commands[0].output ? [jestRes.line.commands[0].output] : []),
    ...(jestRes.line.commands[0].reports ?? []),
  ]);
  for (const file of holding(jestState, 'TS1005')) {
    assert.ok(jestAllowed.has(file), `jest failure text leaked into state file ${file}`);
  }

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
  const trxWorld = commandWorld(
    t,
    plan({ exit: 1, write: { '{reports}/out.trx': trxReport } }),
    configuration([command({ format: 'trx', reports: [{ files: '{reports}/*.trx' }] })]),
  );
  const trxRes = await trxWorld.verify();
  assert.equal(trxRes.line.reason, 'red_evidence');
  assert.deepEqual(trxRes.line.commands[0].failed, ['CartTests.EmptyTotal']);
  assert.deepEqual(trxRes.line.commands[0].reasons, [
    {
      index: 0,
      name: 'CartTests.EmptyTotal',
      reason: 'Assert.Equal() Failure: Expected 0, Actual 1',
    },
  ]);
  const trxState = join(trxWorld.home, '.temrax', 'state');
  const trxAllowed = new Set([
    ...(trxRes.line.commands[0].output ? [trxRes.line.commands[0].output] : []),
    ...(trxRes.line.commands[0].reports ?? []),
  ]);
  for (const file of holding(trxState, 'Assert.Equal() Failure')) {
    assert.ok(trxAllowed.has(file), `trx failure text leaked into state file ${file}`);
  }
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

  // 2. Non-zero exit with empty stdout on a stdout-report command (e.g. broken go.mod on stderr),
  //    paired with green (exit 0) empty stdout which must report unreadable stdout and hide stderr:
  const stdoutCompile = await commandWorld(
    t,
    plan({
      exit: 2,
      complain: `\x1b[31mgo: go.mod:2: unknown directive: bogus\x1b[0m\naws=${secret}\n`,
    }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  ).verify();
  assert.equal(stdoutCompile.line.reason, 'red_evidence');
  assert.deepEqual(stdoutCompile.line.commands[0].problems, [
    'The command ended with exit code 2 before writing any test report.',
    'go: go.mod:2: unknown directive: bogus\n[withheld]',
  ]);
  assert.ok(!JSON.stringify(stdoutCompile.line.commands[0].problems).includes('unreadable'));
  assert.ok(!JSON.stringify(stdoutCompile.line).includes(secret));

  const stdoutGreenEmpty = await commandWorld(
    t,
    plan({ exit: 0, complain: 'stderr note must not appear in green no_results problems\n' }),
    configuration([command({ format: 'go-json', reports: 'stdout' })]),
  ).verify();
  assert.equal(stdoutGreenEmpty.line.reason, 'no_results');
  assert.ok(
    stdoutGreenEmpty.line.commands[0].problems.some((line: string) => /unreadable/u.test(line)),
  );
  assert.ok(
    !JSON.stringify(stdoutGreenEmpty.line.commands[0].problems).includes('stderr note must not'),
  );
  assert.ok(
    !JSON.stringify(stdoutGreenEmpty.line.commands[0].problems).includes('ended with exit code'),
  );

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

test('trial QA R1-R6: 8-bit CSI, C1/DEL, strip-before-redact, straddling/unclosed PEM, exact-fit & overflow bounds', () => {
  // R1: 7-bit CSI, 8-bit CSI (U+009B), OSC BEL & ST, C0, DEL, C1, CRLF, UTF-8 + plain twin.
  const hostile =
    '\x1b[31mred\x1b[0m \x9b1;32m8bit\x9b0m \x1b]0;bel\x07\x1b]0;st\x1b\\ok\x00\x07\x08\x7f\x85\x9f\r\ncafé 日本語';
  const r1Reasons = formatFailureReasons([{ index: 0, name: 't', message: hostile }]);
  assert.equal(r1Reasons[0]?.reason, 'red 8bit ok\ncafé 日本語');
  assert.equal(lastLinesBounded(Buffer.from(hostile, 'utf8')), 'red 8bit ok\ncafé 日本語');
  const plainUtf8 = 'AssertionError: expected café\ngot 日本語';
  assert.equal(
    formatFailureReasons([{ index: 0, name: 't', message: plainUtf8 }])[0]?.reason,
    plainUtf8,
  );

  // R2: all 6 fixed-secret recognizers + nearest permitted non-secret twins.
  const secrets = [
    ['sk', 'a'.repeat(20)].join('-'),
    ['ghp', 'B'.repeat(24)].join('_'),
    ['AKIA', '1'.repeat(16)].join(''),
    ['Bearer', 'c'.repeat(20)].join(' '),
    ['https://', 'alice', ':', 'pass42', '@api.example.test/v1'].join(''),
    ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' '),
  ];
  const r2Input = [
    'keep: https://api.example.test/v1',
    `a=${secrets[0]}`,
    'keep: Bearer short',
    `b=${secrets[1]}`,
    `c=${secrets[2]}`,
    `Authorization: ${secrets[3]}`,
    `url=${secrets[4]}`,
    secrets[5],
  ].join('\n');
  const r2Out = lastLinesBounded(Buffer.from(r2Input, 'utf8'));
  assert.equal(
    r2Out,
    [
      'keep: https://api.example.test/v1',
      '[withheld]',
      'keep: Bearer short',
      '[withheld]',
      '[withheld]',
      '[withheld]',
      '[withheld]',
      '[withheld]',
    ].join('\n'),
  );
  for (const s of secrets) assert.ok(!r2Out.includes(s));

  // R3: indented/prefixed closed PEM, unclosed PEM, 25-line tail-straddling PEM, and >32 KiB tail-straddling PEM.
  const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const indented = [
    'before',
    `  | ${pemBegin}`,
    '  | indentedBodySecret01',
    `  | ${pemEnd}`,
    'after',
  ].join('\n');
  assert.equal(
    formatFailureReasons([{ index: 0, name: 't', message: indented }])[0]?.reason,
    'before\n[withheld]\n[withheld]\n[withheld]\nafter',
  );
  const unclosed = ['before', pemBegin, 'unclosedBody1', 'unclosedBody2'].join('\n');
  assert.equal(
    formatFailureReasons([{ index: 0, name: 't', message: unclosed }])[0]?.reason,
    'before\n[withheld]\n[withheld]\n[withheld]',
  );
  const straddle25 = [
    'line 1',
    'line 2',
    pemBegin,
    ...Array.from({ length: 7 }, (_, i) => `pemBody25_${i}`),
    pemEnd,
    ...Array.from({ length: 14 }, (_, i) => `err ${i + 1}`),
  ].join('\n');
  const tail25 = lastLinesBounded(Buffer.from(straddle25, 'utf8'));
  assert.ok(!tail25.includes('pemBody25_'));
  assert.ok(tail25.includes('[withheld]'));
  assert.ok(tail25.includes('err 1') && tail25.endsWith('err 14'));

  // >32 KiB straddling PEM: begin lies before the 32 KiB raw tail slice, end + error lie at the end.
  const straddle32k = [
    'header',
    pemBegin,
    ...Array.from(
      { length: 900 },
      (_, i) => `longKeyChunk${String(i).padStart(4, '0')}_${'K'.repeat(40)}`,
    ),
    pemEnd,
    'final compiler error',
  ].join('\n');
  const tail32k = lastLinesBounded(Buffer.from(straddle32k, 'utf8'));
  assert.ok(!tail32k.includes('longKeyChunk'));
  assert.ok(tail32k.includes('[withheld]'));
  assert.ok(tail32k.endsWith('final compiler error'));

  // R4: strip-before-redact against ANSI/C0-obfuscated secrets and PEM headers.
  const splitSk = `key=\x1b[31msk-\x1b[0m${'d'.repeat(10)}\x00${'e'.repeat(10)}`;
  const splitBearer = `Authorization: \x1b[1mBearer\x1b[0m ${'f'.repeat(10)}\x1b[32m${'g'.repeat(10)}\x1b[0m`;
  const splitPem = `-----\x1b[33mBEGIN\x1b[0m PRIVATE KEY-----\nobfBody999\n-----END PRIVATE KEY-----`;
  const r4Text = `normal line\n${splitSk}\n${splitBearer}\n${splitPem}\nafter ok`;
  const r4Reason =
    formatFailureReasons([{ index: 0, name: 't', message: r4Text }])[0]?.reason ?? '';
  assert.equal(
    r4Reason,
    'normal line\n[withheld]\n[withheld]\n[withheld]\n[withheld]\n[withheld]\nafter ok',
  );
  const r4Tail = lastLinesBounded(Buffer.from(r4Text, 'utf8'));
  assert.equal(
    r4Tail,
    'normal line\n[withheld]\n[withheld]\n[withheld]\n[withheld]\n[withheld]\nafter ok',
  );
  for (const leak of ['d'.repeat(10), 'f'.repeat(10), 'obfBody999']) {
    assert.ok(!r4Reason.includes(leak) && !r4Tail.includes(leak));
  }

  // R5: exact-fit 16 lines / 1000 chars twin, 12x100 char overflow, independent aggregate (8000) & tail (1600) bounds.
  const exact16 = [
    ...Array.from({ length: 15 }, (_, i) => String.fromCodePoint(97 + i).repeat(62)),
    'z'.repeat(55),
  ].join('\n'); // 62*15 + 55 + 15 = 1000
  assert.equal(exact16.length, 1000);
  assert.equal(
    formatFailureReasons([{ index: 0, name: 't', message: exact16 }])[0]?.reason,
    exact16,
  );
  const twelve100 = Array.from({ length: 12 }, (_, i) => String(i % 10).repeat(100)).join('\n');
  const cutTwelve =
    formatFailureReasons([{ index: 0, name: 't', message: twelve100 }])[0]?.reason ?? '';
  assert.equal(cutTwelve.split('\n').length, 10);
  assert.ok(cutTwelve.endsWith('999…') && cutTwelve.length === 1000);
  // Independent aggregate cap check: eight 1000-character messages fill 8000; a 9th still gets its own.
  const eight1000 = Array.from({ length: 8 }, (_, i) => ({
    index: i,
    name: `T${i}`,
    message: String(i).repeat(1000),
  }));
  const lengths = (entries: Parameters<typeof formatFailureReasons>[0]) =>
    formatFailureReasons(entries).map((entry) => entry.reason.length);
  assert.deepEqual(lengths(eight1000), Array(8).fill(1000));
  const short = { index: 8, name: 'T8', message: 'expected 12 got 3' };
  assert.deepEqual(lengths([...eight1000, short]), [...Array(7).fill(1000), 983, 17]);
  assert.equal(formatFailureReasons([...eight1000, short])[8]?.reason, 'expected 12 got 3');
  // Twenty long ones, the most an answer shows: each keeps 400, and the total still holds.
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    index: i,
    name: `T${i}`,
    message: 'y'.repeat(5000),
  }));
  assert.deepEqual(lengths(twenty), Array(20).fill(400));

  // R6: compile-tail exact-fit 20 lines, 30-line overflow, 15x150 char overflow, independent 1600/1601 char twin, empty/ANSI-only.
  const exact20 = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join('\n');
  assert.equal(lastLinesBounded(Buffer.from(exact20, 'utf8')), exact20);
  const thirty = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const tail30 = lastLinesBounded(Buffer.from(thirty, 'utf8'));
  assert.equal(tail30.split('\n').length, 20);
  assert.ok(tail30.startsWith('line 11\n') && tail30.endsWith('\nline 30'));
  const fifteen150 = Array.from(
    { length: 15 },
    (_, i) => `${String(i).padStart(2, '0')}_${'q'.repeat(147)}`,
  ).join('\n');
  const tail15 = lastLinesBounded(Buffer.from(fifteen150, 'utf8'));
  assert.ok(tail15.length <= 1600);
  assert.ok(tail15.endsWith(`14_${'q'.repeat(147)}`));
  const exact1600 = 'h'.repeat(1600);
  assert.equal(lastLinesBounded(Buffer.from(exact1600, 'utf8')), exact1600);
  const over1601 = lastLinesBounded(Buffer.from('h'.repeat(1601), 'utf8'));
  assert.equal(over1601, `${'h'.repeat(1599)}…`);
  assert.equal(over1601.length, 1600);
  assert.equal(lastLinesBounded(Buffer.from('', 'utf8')), '');
  assert.equal(lastLinesBounded(Buffer.from('\x1b[31m\x1b[0m\x00\r\n', 'utf8')), '');
});

test('trial QA R7-R11: XML capture cap + well-formedness past 8192 and all 4 readers on real fixtures & edge cases', () => {
  // R7: entities + CDATA + child separation, 12,000-char cap with sibling, malformed after 8,192 throws.
  const mixedXml = readXml(
    Buffer.from('<root>a &lt; b &amp; c&#10;<![CDATA[<tag>&lt;]]><child>inner</child></root>'),
  );
  assert.equal(mixedXml.text, 'a < b & c\n<tag>&lt;');
  assert.equal(mixedXml.children[0]?.text, 'inner');
  const bigXml = readXml(Buffer.from(`<root><big>${'x'.repeat(12_000)}</big><sib>ok</sib></root>`));
  assert.equal(bigXml.children[0]?.text.length, 8192);
  assert.equal(bigXml.children[1]?.text, 'ok');
  for (const bad of [
    `<root>${'x'.repeat(9000)}&undefined;</root>`,
    `<root>${'x'.repeat(9000)}&#27;</root>`,
    `<root>${'x'.repeat(9000)}]]></root>`,
  ]) {
    assert.throws(() => readXml(Buffer.from(bad)), UnreadableReport);
  }

  // R8: JUnit XML deduplication, distinct message+body, attr-only, body-only, error/rerun/prefixed/Node attr, exclusions.
  const collect = (
    fn: (b: Uint8Array, on?: (i: number, m: string) => void) => readonly unknown[],
    bytes: Uint8Array,
  ) => {
    const out: [number, string][] = [];
    const cases = fn(bytes, (i, m) => out.push([i, m]));
    return { cases, out };
  };
  const r8 = collect(
    junitXml,
    Buffer.from(
      '<testsuites><testsuite>' +
        '<testcase name="dedup"><failure message="boom">Error: boom\n  at A</failure></testcase>' +
        '<testcase name="both"><failure message="headline">stack only</failure></testcase>' +
        '<testcase name="attrOnly"><failure type="E" message="msg only"/></testcase>' +
        '<testcase name="err"><error>err body</error></testcase>' +
        '<testcase name="rerun"><rerunFailure message="rerun msg"/></testcase>' +
        '<testcase name="rerunErr"><rerunError>rerun err body</rerunError></testcase>' +
        '<testcase name="ns"><x:failure>ns body</x:failure></testcase>' +
        '<testcase name="nodeAttr" failure="node failure attr"/>' +
        '<testcase name="emptyFail"><failure/><system-out>stdout noise</system-out></testcase>' +
        '<testcase name="skipped"><skipped message="skip reason"/></testcase>' +
        '<testcase name="flaky"><flakyFailure message="flaky noise"/></testcase>' +
        '</testsuite></testsuites>',
    ),
  );
  assert.deepEqual(r8.out, [
    [0, 'Error: boom\n  at A'],
    [1, 'headline\nstack only'],
    [2, 'E: msg only'],
    [3, 'err body'],
    [4, 'rerun msg'],
    [5, 'rerun err body'],
    [6, 'ns body'],
    [7, 'node failure attr'],
  ]);
  const phpRed = collect(junitXml, fixture('php', 'phpunit-red-failure.xml'));
  assert.ok(phpRed.out.length >= 1);
  const bunRed = collect(junitXml, fixture('javascript', 'bun-red.xml'));
  assert.ok(bunRed.out.length >= 1);
  const mavenFlaky = collect(
    junitXml,
    fixture(
      'java',
      'maven-flaky',
      'billing',
      'surefire-reports',
      'TEST-example.billing.InvoiceTest.xml',
    ),
  );
  assert.deepEqual(mavenFlaky.out, []);

  // R9: Go JSON real fixtures (fail, build, panic, timeout), interleaved packages, standalone build-fail.
  const goFail = collect(goJson, fixture('go', 'fail.jsonl'));
  assert.equal(goFail.out.length, 1);
  assert.match(goFail.out[0]![1], /sum_test\.go:8: addition/u);
  assert.ok(!goFail.out[0]![1].includes('=== RUN') && !goFail.out[0]![1].includes('--- FAIL:'));
  const goBuild = collect(goJson, fixture('go', 'build.jsonl'));
  assert.equal(goBuild.out.length, 1);
  assert.match(goBuild.out[0]![1], /undefined: missing/u);
  const goPanic = collect(goJson, fixture('go', 'panic.jsonl'));
  assert.ok(goPanic.out.some(([, m]) => m.includes('panic: round')));
  const goTimeout = collect(goJson, fixture('go', 'timeout.jsonl'));
  assert.ok(goTimeout.out.some(([, m]) => m.includes('panic: test timed out')));
  const interleaved =
    [
      { Action: 'start', Package: 'shop' },
      { Action: 'start', Package: 'tax' },
      { Action: 'run', Package: 'shop', Test: 'TestSum' },
      { Action: 'run', Package: 'tax', Test: 'TestSum' },
      { Action: 'output', Package: 'shop', Test: 'TestSum', Output: 'shop pass noise\n' },
      { Action: 'output', Package: 'tax', Test: 'TestSum', Output: 'tax_test.go:9: wrong\n' },
      { Action: 'pass', Package: 'shop', Test: 'TestSum' },
      { Action: 'fail', Package: 'tax', Test: 'TestSum' },
      { Action: 'pass', Package: 'shop' },
      { Action: 'fail', Package: 'tax' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  const goInter = collect(goJson, Buffer.from(interleaved));
  assert.deepEqual(goInter.out, [[1, 'tax_test.go:9: wrong']]);
  const standaloneBuild =
    [
      { Action: 'build-output', ImportPath: 'example.com/alone', Output: 'alone.go:1: bad\n' },
      { Action: 'build-fail', ImportPath: 'example.com/alone' },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n';
  assert.deepEqual(collect(goJson, Buffer.from(standaloneBuild)).out, [[0, 'alone.go:1: bad']]);

  // R10: Jest JSON real fixtures + flaky pass exclusion + empty failureMessages.
  const jestRed = collect(jestJson, fixture('javascript', 'jest-red.json'));
  assert.ok(jestRed.out.length >= 1);
  const jestTs = collect(jestJson, fixture('javascript', 'jest-compile-error-ts.json'));
  assert.ok(jestTs.out.some(([, m]) => m.includes('TS2552')));
  const jestFlaky = collect(jestJson, fixture('javascript', 'jest-retry-flaky.json'));
  assert.deepEqual(jestFlaky.out, []);
  const jestEmpty = JSON.stringify({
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
          { ancestorTitles: [], title: 'empty', status: 'failed', failureMessages: [] },
        ],
      },
    ],
  });
  assert.deepEqual(collect(jestJson, Buffer.from(jestEmpty)).out, []);

  // R11: TRX real fixtures (failed, native-failed, xunit skip ErrorInfo) + Message-only/StackTrace-only/empty.
  const trxFail = collect(trx, fixture('dotnet', 'failed.trx'));
  assert.ok(trxFail.out.length >= 1);
  const trxNative = collect(trx, fixture('dotnet', 'native-failed.trx'));
  assert.ok(trxNative.out.length >= 1);
  const trxXunit = collect(trx, fixture('dotnet', 'xunit.trx'));
  assert.deepEqual(trxXunit.out, []);
  const trxEdge =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010"><Results>' +
    '<UnitTestResult executionId="11111111-1111-1111-1111-111111111111" testName="MsgOnly" outcome="Failed">' +
    '<Output><ErrorInfo><Message>only msg</Message></ErrorInfo></Output></UnitTestResult>' +
    '<UnitTestResult executionId="22222222-2222-2222-2222-222222222222" testName="StackOnly" outcome="Failed">' +
    '<Output><ErrorInfo><StackTrace>at Line 9</StackTrace></ErrorInfo></Output></UnitTestResult>' +
    '<UnitTestResult executionId="33333333-3333-3333-3333-333333333333" testName="Empty" outcome="Failed"/>' +
    '</Results><ResultSummary outcome="Failed"><Counters total="3" executed="3" passed="0" failed="3"/></ResultSummary></TestRun>';
  assert.deepEqual(collect(trx, Buffer.from(trxEdge)).out, [
    [0, 'only msg'],
    [1, 'at Line 9'],
  ]);
});

test('trial QA R12, R13, R15: single-pass multi-report isolation, cross-report repeated names, >500-char compile tail, silent exit & blocked output', async (t) => {
  // R12: report 0 rejected after failed case, report 1 accepted -> parsed once each, only report 1 at failedIndex 0.
  const badBytes = Buffer.from(
    '<testsuite><testcase name="bad"><failure message="leaked"/></testcase><testcase name="x"><testcase name="y"/></testcase></testsuite>',
  );
  const goodBytes = Buffer.from(
    '<testsuite><testcase name="ok"/><testcase name="good"><failure message="real"/></testcase></testsuite>',
  );
  const { createHash } = await import('node:crypto');
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const multiIndex: ReportIndex = {
    schemaVersion: 1,
    kind: 'command-reports',
    command: 'tests',
    refusal: null,
    problems: [],
    exit: 1,
    process: { runner: 1, parent: 1, command: 2, startedAt: 1, endedAt: 2 },
    expected: [{ files: 'target/*.xml', optional: false, modules: [] }],
    reports: [
      { path: 'target/0.xml', size: badBytes.length, sha256: sha(badBytes) },
      { path: 'target/1.xml', size: goodBytes.length, sha256: sha(goodBytes) },
    ],
  };
  let calls = 0;
  const wrappedReader = (bytes: Uint8Array, onFailure?: (i: number, m: string) => void) => {
    calls += 1;
    return junitXml(bytes, onFailure);
  };
  const received: [number, string, string][] = [];
  const judged = judgeReports(
    multiIndex,
    wrappedReader,
    (n) => (n === 0 ? badBytes : goodBytes),
    (failedIndex, id, message) => received.push([failedIndex, id, message]),
  );
  assert.equal(calls, 2);
  assert.deepEqual(judged.failed, ['good']);
  assert.deepEqual(received, [[0, 'good', 'real']]);
  assert.ok(judged.problems.some((p) => /unreadable/u.test(p)));

  // R13: repeated names across 2 reports with a passing occurrence first + 25 failures all carrying messages.
  const crossRun = await runOnce(
    t,
    command(),
    plan({
      exit: 1,
      write: {
        'target/1.xml': suite(
          '<testcase classname="Sum" name="adds"/>' +
            '<testcase classname="Sum" name="adds"><failure/></testcase>',
        ),
        'target/2.xml': suite(
          '<testcase classname="Sum" name="adds"><failure message="second failed"/></testcase>' +
            '<testcase classname="Sum" name="adds"><failure message="third failed"/></testcase>',
        ),
      },
    }),
  );
  using crossWatch = watchCommands(
    crossRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const crossCmd = crossWatch.answer({ folder: join(crossRun.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.deepEqual(crossCmd.failed, ['Sum adds', 'Sum adds', 'Sum adds']);
  assert.deepEqual(crossCmd.reasons, [
    { index: 1, name: 'Sum adds', reason: 'second failed' },
    { index: 2, name: 'Sum adds', reason: 'third failed' },
  ]);
  assert.deepEqual(formatFailedLines(crossCmd.failed, crossCmd.reasons), [
    'Sum adds',
    'Sum adds: second failed',
    'Sum adds: third failed',
  ]);

  const twentyFive = await runOnce(
    t,
    command(),
    plan({
      exit: 1,
      write: {
        'target/a.xml': suite(
          Array.from(
            { length: 25 },
            (_, i) => `<testcase name="c${i}"><failure message="m${i}"/></testcase>`,
          ).join(''),
        ),
      },
    }),
  );
  using tfWatch = watchCommands(
    twentyFive.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const tfCmd = tfWatch.answer({ folder: join(twentyFive.reports, 'kept'), passed: new Set() })
    .commands![0]!;
  assert.equal(tfCmd.failed.length, 20);
  assert.equal(tfCmd.reasons?.length, 20);
  assert.ok(tfCmd.reasons?.every((r) => (r.index ?? 99) < 20 && !r.reason.includes('m20')));

  // R15: 20-line ~1,200-char tail (> 500 chars, not truncated by shown()), silent exit, and blocked output folder.
  const secret = ['sk', 'r15secret1234567890'].join('-');
  const twelveHundred = Array.from({ length: 20 }, (_, i) =>
    i === 10
      ? `secret=${secret}`
      : `\x1b[31merror line ${String(i + 1).padStart(2, '0')}: ${'e'.repeat(45)}\x1b[0m`,
  ).join('\n');
  const bigCompile = await runOnce(t, command(), plan({ exit: 2, print: `${twelveHundred}\n` }));
  const blockedTarget = join(bigCompile.reports, 'occupied-file');
  writeFileSync(blockedTarget, 'not a folder');
  using bigWatch = watchCommands(
    bigCompile.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const bigCmd = bigWatch.answer({ folder: blockedTarget, passed: new Set() }).commands![0]!;
  assert.equal(bigCmd.output, undefined);
  assert.equal(
    bigCmd.problems[0],
    'The command ended with exit code 2 before writing any test report.',
  );
  assert.ok(
    (bigCmd.problems[1]?.length ?? 0) > 500 &&
      (bigCmd.problems[1]?.length ?? 0) <= MAX_COMPILE_TAIL_CHARS,
  );
  assert.ok(bigCmd.problems[1]?.includes('[withheld]') && !bigCmd.problems[1]?.includes(secret));
  assert.ok(!bigCmd.problems[1]?.includes('\x1b'));

  const silentFail = await runOnce(t, command(), plan({ exit: 1 }));
  using silentWatch = watchCommands(
    silentFail.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const silentCmd = silentWatch.answer({
    folder: join(silentFail.reports, 'kept'),
    passed: new Set(),
  }).commands![0]!;
  assert.deepEqual(silentCmd.problems, [
    'The command ended with exit code 1 before writing any test report.',
  ]);
});

test('independent reading cures F1-F4: 8-bit OSC/ST stripping, single-pass keepReports, repeated JUnit marks, and Gradle cure past 20 problems', async (t) => {
  // F1: 7-bit/8-bit OSC openers (ESC ] and U+009D) with BEL, ESC \, and C1 ST (U+009C) in both outputs.
  for (const sequence of [
    'left\x1b]0;title\x07right',
    'left\x1b]0;title\x1b\\right',
    'left\x1b]0;title\x9cright',
    'left\x9d0;title\x07right',
    'left\x9d0;title\x1b\\right',
    'left\x9d0;title\x9cright',
  ]) {
    assert.equal(firstLinesBounded(sequence), 'leftright');
    assert.equal(lastLinesBounded(Buffer.from(sequence, 'utf8')), 'leftright');
  }

  // F3: repeated <failure> / <error> elements take the first nonempty message.
  const repeatedRun = await runOnce(
    t,
    command(),
    plan({
      exit: 1,
      write: {
        'target/repeated.xml': suite(
          '<testcase name="dupFail"><failure/><failure message="second failure"/></testcase>' +
            '<testcase name="dupErr"><error/><error>second error</error></testcase>' +
            '<testcase name="failThenErr"><failure/><error message="error fallback"/></testcase>' +
            '<testcase name="attrFallback" failure="attr msg"><failure/><failure/></testcase>',
        ),
      },
    }),
  );
  using repeatedWatch = watchCommands(
    repeatedRun.reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const repeatedCmd = repeatedWatch.answer({
    folder: join(repeatedRun.reports, 'kept'),
    passed: new Set(),
  }).commands![0]!;
  assert.deepEqual(repeatedCmd.failed, ['dupFail', 'dupErr', 'failThenErr', 'attrFallback']);
  assert.deepEqual(repeatedCmd.reasons, [
    { index: 0, name: 'dupFail', reason: 'second failure' },
    { index: 1, name: 'dupErr', reason: 'second error' },
    { index: 2, name: 'failThenErr', reason: 'error fallback' },
    { index: 3, name: 'attrFallback', reason: 'attr msg' },
  ]);

  // F2: watchCommands.answer reads and parses each report copy once (keepReports reuses judgeReports' pass).
  const onePassRun = await runOnce(
    t,
    command(),
    plan({
      exit: 1,
      write: {
        'target/0-red.xml': suite('<testcase name="x"><failure message="wrong"/></testcase>'),
        'target/1-green.xml': suite('<testcase name="y"/>'),
      },
    }),
  );
  const copyOpens: string[] = [];
  let parserCalls = 0;
  const countingReader = (format: string) => {
    const inner = reportReader(format);
    if (inner === null) return null;
    return (bytes: Uint8Array, onFailure?: (index: number, message: string) => void) => {
      parserCalls += 1;
      return inner(bytes, onFailure);
    };
  };
  const realOpenSync = fs.openSync;
  Object.assign(fs, {
    openSync(file: fs.PathLike, ...rest: [fs.OpenMode, fs.Mode?]) {
      const text = String(file).replaceAll('\\', '/');
      if (text.includes('/copies/')) copyOpens.push(text.slice(text.indexOf('/copies/')));
      return realOpenSync(file, ...rest);
    },
  });
  syncBuiltinESMExports();
  let onePassCmd;
  try {
    using onePassWatch = watchCommands(
      onePassRun.reports,
      [{ name: 'tests', format: 'junit-xml' }],
      () => undefined,
      () => null,
      undefined,
      undefined,
      countingReader,
    );
    onePassCmd = onePassWatch.answer({
      folder: join(onePassRun.reports, 'kept'),
      passed: new Set(),
    }).commands![0]!;
  } finally {
    Object.assign(fs, { openSync: realOpenSync });
    syncBuiltinESMExports();
  }
  assert.deepEqual(copyOpens, ['/copies/0', '/copies/1']);
  assert.equal(parserCalls, 2);
  assert.equal(onePassCmd.reports?.length, 1);
  assert.deepEqual(onePassCmd.reasons, [{ index: 0, name: 'x', reason: 'wrong' }]);

  // F4: Gradle missing-report problem survives the 20-problem display cap (19 unreadable paths + exit sentence).
  const gradleProblem =
    'Gradle task "test" wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.';
  const makeCappedIndex = async (
    problems: readonly string[],
    print?: string,
  ): Promise<{ readonly cure: string | null; readonly problems: readonly string[] }> => {
    const run = await runOnce(t, command(), plan({ exit: 1, ...(print ? { print } : {}) }));
    const idxFile = join(run.reports, ...indexPath('tests').split('/'));
    const idx = JSON.parse(readFileSync(idxFile, 'utf8')) as ReportIndex;
    const rewritten: ReportIndex = { ...idx, problems };
    mkdirSync(join(run.reports, '.temrax/reports'), { recursive: true });
    writeFileSync(idxFile, JSON.stringify(rewritten));
    using watch = watchCommands(
      run.reports,
      [{ name: 'tests', format: 'junit-xml' }],
      () => undefined,
      () => null,
    );
    const cmds = watch.answer({ folder: join(run.reports, 'kept'), passed: new Set() }).commands!;
    return {
      cure: runCure('red_evidence', [], cmds),
      problems: cmds[0]!.problems,
    };
  };
  const nineteenPaths = Array.from(
    { length: 19 },
    (_, i) => `"dir-${i}" cannot be read, so a report that lies there is missing.`,
  );
  const silentGradle = await makeCappedIndex([...nineteenPaths, gradleProblem]);
  assert.equal(silentGradle.problems.length, 20);
  assert.ok(silentGradle.problems.includes(gradleProblem));
  assert.equal(silentGradle.cure, cures.silentMissingReports);

  const noisyGradle = await makeCappedIndex([...nineteenPaths, gradleProblem], 'compile failed\n');
  assert.ok(noisyGradle.problems.includes(gradleProblem));
  assert.equal(noisyGradle.cure, cures.redMissingReports);

  const noGradle = await makeCappedIndex([
    ...nineteenPaths,
    '"dir-19" cannot be read, so a report that lies there is missing.',
    '"dir-20" cannot be read, so a report that lies there is missing.',
  ]);
  assert.equal(noGradle.problems.length, 20);
  assert.equal(noGradle.cure, cures.silentCommand);
});

test('V1.239: lastLinesBounded discards incomplete overlong fragments so split authenticated URLs cannot leak passwords', () => {
  const authUrl = (user: string, pass: string, path: string) =>
    ['https:', '//', user, ':', pass, '@', 'example.invalid/', path].join('');
  const secretPass = ['split', 'url', 'secret', '4321'].join('-');
  // Scheme/user sit before the 32 KiB cut while the password sits inside the retained tail.
  const noNewline = Buffer.from(
    authUrl('alice', `${'p'.repeat(1000)}${secretPass}`, 'z'.repeat(33_000)),
    'utf8',
  );
  assert.ok(noNewline.length > 32 * 1024);
  assert.equal(lastLinesBounded(noNewline), '');

  // Same overlong line followed by a real short line: incomplete fragment is dropped, complete line kept.
  const followedByShort = Buffer.concat([noNewline, Buffer.from('\n[ERROR] clean tail\n', 'utf8')]);
  const kept = lastLinesBounded(followedByShort);
  assert.equal(kept, '[ERROR] clean tail');
  assert.ok(!kept.includes(secretPass));

  // Valid counterpart: a complete authenticated URL within the 32 KiB window is redacted to [withheld].
  const completeUrl = Buffer.from(
    `${authUrl('alice', secretPass, 'repo.git')}\n[ERROR] done\n`,
    'utf8',
  );
  assert.equal(lastLinesBounded(completeUrl), '[withheld]\n[ERROR] done');

  // Exact line boundary right before the 32 KiB cut preserves the first complete line in the slice.
  const firstInSlice = 'FIRST_LINE_AT_BOUNDARY';
  const exactBoundary = Buffer.from(
    `dropped-prefix\n${firstInSlice}${'\n'.repeat(32 * 1024 - firstInSlice.length)}`,
    'utf8',
  );
  assert.equal(lastLinesBounded(exactBoundary), firstInSlice);
});

test('a red answer leads to the failure: the message up to its error, and the whole report', async (t) => {
  // The error of a wrapped command stands at the end of its message.
  const wrapped = [
    'the report service did not start:',
    '',
    'step 1: preparing the folder',
    'step 2: writing the settings',
    'step 3: loading the sample data',
    'step 4: starting the service',
    'A command failed (exit 1):',
    'what it printed:',
    '',
    'its errors:',
    'no answer on the port after 30 seconds',
  ].join('\n');
  const red = suite(
    `<testcase name="restores"><failure message="${wrapped}"/></testcase><testcase name="adds"><failure message="expected 5, got 4"/></testcase>`,
  );
  const written = 'JUNIT report written to target/a.xml';
  for (const print of [written, `${wrapped}\nexpected 5, got 4`]) {
    const world = commandWorld(
      t,
      plan({ exit: 1, print, write: { 'target/a.xml': red } }),
      configuration([command()]),
    );
    const { line } = await world.verify();
    assert.equal(line.reason, 'red_evidence', JSON.stringify(line));
    const [answer] = line.commands;
    // XML reads a line break inside an attribute as a space; the error itself has to arrive.
    assert.match(answer.reasons[0].reason, /no answer on the port after 30 seconds/u);
    assert.equal(answer.reasons[1].reason, 'expected 5, got 4');
    assert.equal(readFileSync(answer.reports[0], 'utf8'), red);
    assert.equal(readFileSync(answer.output, 'utf8'), print);
    assert.match(line.hint, /under "reasons"/u);
    assert.match(line.hint, /files under "reports"/u);
    assert.match(line.hint, /may still be running; Temrax does not end them\./u);
  }
});
