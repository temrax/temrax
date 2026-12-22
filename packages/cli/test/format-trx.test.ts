import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { command, commandWorld, configuration } from './support/test-command.ts';
import { makeHost } from './support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { reportReader } from '../src/commands/formats/index.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';

const trx = reportReader('trx')!;

// SDK 10.0.100, dotnet new xunit, nunit and mstest, and MSTest.Sdk 4.3.3
// in native platform mode. Each Demo project checks 2 + 2. xUnit also skips
// Offline. MSTest retains the template test and expects 3 in the failing run.
// The native receipt tests expect 120 for 100 plus 20% tax and ignore Offline.
// The failing run expects 121 and has no ignored case.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/dotnet/${name}.trx`, import.meta.url));

test('VSTest and Microsoft.Testing.Platform reports count each execution and name failures', () => {
  const path = '{reports}/tests.trx';
  for (const [name, passed, skipped, failed] of [
    ['xunit', 1, 1, []],
    ['nunit', 1, 0, []],
    ['mstest', 2, 0, []],
    ['native', 1, 0, []],
    ['native-mixed', 1, 1, []],
    ['failed', 1, 0, ['Sum']],
    ['native-failed', 0, 0, ['IncludesTax']],
  ] as const) {
    const bytes = fixture(name);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const result = judgeReports(
      {
        schemaVersion: 1,
        kind: 'command-reports',
        command: 'tests',
        refusal: null,
        problems: [],
        exit: 0,
        process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
        expected: [expectedReports({ files: path }, [])],
        reports: [{ path, size: bytes.length, sha256 }],
      },
      trx,
      () => bytes,
    );
    assert.deepEqual(result, { passed, skipped, failed, flaky: [], problems: [] }, name);
  }
});

const mixed = fixture('xunit').toString();
const read = (text: string) => trx(Buffer.from(text));
const refuse = (text: string) => assert.throws(() => read(text), UnreadableReport);

test('two independent executions with a shared name keep their individual outcomes', () => {
  const baseline = `<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
    <Results>
      <UnitTestResult testName="Total" executionId="11111111-1111-1111-1111-111111111111" outcome="Passed"/>
      <UnitTestResult testName="Total" executionId="22222222-2222-2222-2222-222222222222" outcome="Passed"/>
    </Results>
    <ResultSummary outcome="Completed"><Counters total="2" executed="2" passed="2" failed="0" error="0"/></ResultSummary>
  </TestRun>`;
  const pass = { id: 'Total', outcome: 'passed' };
  assert.deepEqual(read(baseline), [pass, pass]);
  const failed = baseline
    .replace('outcome="Passed"', 'outcome="Failed"')
    .replace('passed="2" failed="0"', 'passed="1" failed="1"');
  refuse(failed);
  assert.deepEqual(read(failed.replace('Completed', 'Failed')), [
    { id: 'Total', outcome: 'failed' },
    pass,
  ]);
  refuse(baseline.replace('outcome="Passed"', ''));
  refuse(baseline.replace(/ executionId="[^"]+"/u, ''));
  refuse(baseline.replace(/executionId="[^"]+"/u, 'executionId="not-a-guid"'));
  refuse(baseline.replace(' testName="Total"', ''));
  refuse(baseline.replace('testName="Total"', 'testName=""'));
  const child = '<UnitTestResult testName="Inner" outcome="Failed"/>';
  refuse(baseline.replace('/>', '><InnerResults>' + child + '</InnerResults></UnitTestResult>'));
  refuse(baseline.replace('</TestRun>', '<Extra>' + child + '</Extra></TestRun>'));
  refuse(baseline.replace('</Results>', '<TestResultAggregation/></Results>'));
  refuse(baseline.replace('Completed', 'Aborted'));
  refuse(baseline.replace('error="0"', 'error="1"'));
  refuse(baseline.replace('total="2"', 'total="two"'));
  refuse(baseline.replace(/<Counters[^>]*\/>/u, ''));
  refuse('');
});

test('execution IDs distinguish cases even when the display names repeat', () => {
  const sameName = mixed.replace('testName="Invoice.Offline"', 'testName="Invoice.Sum"');
  assert.deepEqual(
    read(sameName).map((entry) => entry.id),
    ['Invoice.Sum', 'Invoice.Sum'],
  );
  const [first, second] = [...sameName.matchAll(/executionId="([^"]+)"/gu)].map(
    (match) => match[1]!,
  );
  refuse(sameName.replace(second!, first!.toUpperCase()));
  refuse(mixed.replace(first!, ''));
});

test('only consistent summaries and complete reports can prove success', () => {
  for (const count of [0, 1])
    assert.deepEqual(
      read(mixed.replace('notExecuted="0"', 'notExecuted="' + count + '"'))
        .map((entry) => entry.outcome)
        .sort(),
      ['passed', 'skipped'],
    );
  for (const [from, to] of [
    ['total="2"', 'total="3"'],
    ['executed="1"', 'executed="2"'],
    ['passed="1"', 'passed="0"'],
    ['notExecuted="0"', 'notExecuted="2"'],
    ['failed="0"', 'failed="1"'],
    ['aborted="0"', 'aborted="1"'],
    ['outcome="Completed"', 'outcome="Failed"'],
    ['outcome="Passed"', 'outcome="Failed"'],
    ['</Results>', '<InnerResults><UnitTestResult outcome="Failed"/></InnerResults></Results>'],
    ['</TestRun>', '<Results/></TestRun>'],
    ['</TestRun>', '<ResultSummary outcome="Failed"/></TestRun>'],
    ['outcome="Warning"', 'outcome="Error"'],
    ['<Results>', '<Results outcome="Failed">'],
  ] as const)
    refuse(mixed.replace(from, to));
  refuse(mixed.slice(0, mixed.indexOf('<ResultSummary')) + '</TestRun>');
  refuse(mixed.slice(0, -12));
  refuse('<testsuite/>');
});

test('no other outcome is a pass or a skip', () => {
  for (const mark of [
    'PassedButRunAborted',
    'InProgress',
    'Pending',
    'Timeout',
    'Aborted',
    'NotRunnable',
    'Error',
    'Inconclusive',
    'Warning',
    'Disconnected',
    'Completed',
    'Unknown',
    '',
  ])
    refuse(mixed.replace('outcome="Passed"', `outcome="${mark}"`));
});

test('each command needs a fresh passing TRX even on exit zero', async (t) => {
  const config = configuration(
    ['api', 'web'].map((name) =>
      command({
        name,
        args: ['tool.mjs', name, '{reports}'],
        format: 'trx',
        reports: [{ files: '{reports}/*.trx' }],
      }),
    ),
  );
  const passed = fixture('native').toString();
  for (const present of [true, false]) {
    const witness = join(makeHost(t).root, 'order');
    // Whichever command runs first writes a passing report. Only the second may omit it.
    const tool = `import { appendFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [name, reports] = process.argv.slice(2);
const witness = ${JSON.stringify(witness)};
if (${present} || !existsSync(witness)) copyFileSync('pass.trx', join(reports, 'tests.trx'));
appendFileSync(witness, name + '\\n');`;
    const world = commandWorld(
      t,
      {
        'pass.trx': passed,
        'tool.mjs': tool,
      },
      config,
    );
    const { exit, line } = await world.verify();
    const order = readFileSync(witness, 'utf8').trim().split('\n');
    assert.deepEqual([...order].sort(), ['api', 'web']);
    const [first, second] = order.map((name) =>
      line.commands.find((entry: { name: string }) => entry.name === name),
    );
    assert.deepEqual(first.problems, []);
    assert.equal(second.exit, 0);
    if (present) {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'passed');
      assert.match(line.green, /^[0-9a-f]{64}$/u);
    } else {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.reason, 'no_results');
      assert.equal(line.green, null);
      assert.deepEqual(second.problems, ['No report at "{reports}/*.trx".']);
    }
  }
});
