import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { command, commandWorld, configuration, runOnce } from './support/test-command.ts';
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
// The failing runs expect 121. The paired run also checks that Net stays 100.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/dotnet/${name}.trx`, import.meta.url));

function judge(bytes: Buffer) {
  const path = '{reports}/tests.trx';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return judgeReports(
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
}

test('VSTest and Microsoft.Testing.Platform reports count each execution and name failures', () => {
  for (const [name, passed, skipped, failed] of [
    ['xunit', 1, 1, []],
    ['nunit', 1, 0, []],
    ['mstest', 2, 0, []],
    ['native', 1, 0, []],
    ['native-mixed', 1, 1, []],
    ['failed', 1, 0, ['Sum']],
    ['native-failed', 0, 0, ['IncludesTax']],
    ['native-pair', 1, 0, ['IncludesTax']],
  ] as const) {
    const result = judge(fixture(name));
    assert.deepEqual(result, { passed, skipped, failed, flaky: [], problems: [] }, name);
  }
  // T1: <TestEntries> is not cross-checked; a missing entry and an extra entry leave valid UnitTestResult cases readable.
  const withAlteredEntries = fixture('xunit')
    .toString()
    .replace(
      /<TestEntries>[\s\S]*?<\/TestEntries>/u,
      '<TestEntries><TestEntry testId="99999999-9999-9999-9999-999999999999" executionId="99999999-9999-9999-9999-999999999999" testListId="8c84fa94-04c1-424b-9868-57a2d4851a1d"/></TestEntries>',
    );
  assert.deepEqual(judge(Buffer.from(withAlteredEntries)), {
    passed: 1,
    skipped: 1,
    failed: [],
    flaky: [],
    problems: [],
  });
});

const mixed = fixture('xunit').toString();
const read = (text: string) => trx(Buffer.from(text));
function refuse(text: string) {
  assert.throws(() => read(text), UnreadableReport);
  const result = judge(Buffer.from(text));
  assert.equal(result.passed, 0);
  assert.match(result.problems[0]!, /tests\.trx.*unreadable/u);
}

// Reduced VSTest 18.0.1 reports from the same project with and without the target runtime.
test('a failed host with zero counters cannot stand in for an empty completed run', async (t) => {
  const failed = fixture('host-failed').toString();
  const withEmptyResults = failed.replace('<ResultSummary', '<Results/><ResultSummary');
  const withPrivateSentinels = failed
    .replace('Test Run Aborted.', 'PRIVATE_SENTINEL_OUTPUT missing runtime net99.0')
    .replace('Example host could not start', 'PRIVATE_SENTINEL_RUNINFO');
  assert.ok(withPrivateSentinels.includes('PRIVATE_SENTINEL_OUTPUT'));
  assert.ok(withPrivateSentinels.includes('PRIVATE_SENTINEL_RUNINFO'));
  for (const report of [failed, withEmptyResults, withPrivateSentinels]) {
    refuse(report);
    const problem = judge(Buffer.from(report)).problems[0]!;
    assert.match(problem, /run failed without test results.*test host and target runtime/u);
    assert.doesNotMatch(
      problem,
      /Example host|PRIVATE_SENTINEL_OUTPUT|PRIVATE_SENTINEL_RUNINFO|net99\.0/u,
    );
  }
  // Truncated / non-zero counter / nested-result variants must refuse as inconsistent/unexpected,
  // NOT emit the zero-result host-failure diagnosis.
  for (const [label, mutated, pattern] of [
    ['total="1"', failed.replace('total="0"', 'total="1"'), /summary disagrees with results/u],
    ['failed="1"', failed.replace('failed="0"', 'failed="1"'), /inconsistent failed/u],
    ['executed="1"', failed.replace('executed="0"', 'executed="1"'), /inconsistent executed/u],
    ['error="1"', failed.replace('error="0"', 'error="1"'), /unexpected counter error/u],
    ['aborted="1"', failed.replace('aborted="0"', 'aborted="1"'), /unexpected counter aborted/u],
    [
      'nested UnitTestResult in ResultSummary',
      failed.replace(
        '</ResultSummary>',
        '<UnitTestResult executionId="11111111-1111-1111-1111-111111111111" testName="X" outcome="Failed"/></ResultSummary>',
      ),
      /unexpected UnitTestResult/u,
    ],
    [
      'nested InnerResults in ResultSummary',
      failed.replace('</ResultSummary>', '<InnerResults/></ResultSummary>'),
      /unexpected InnerResults/u,
    ],
  ] as const) {
    assert.throws(
      () => read(mutated),
      (error: unknown) =>
        error instanceof UnreadableReport &&
        pattern.test(error.message) &&
        !/test host and target runtime/u.test(error.message),
      label,
    );
  }
  const completed = failed
    .replace('Failed', 'Completed')
    .replace(/<Output>[\s\S]*<\/RunInfos>/u, '');
  assert.deepEqual(read(completed), []);
  assert.ok(judge(Buffer.from(completed)).problems.length);

  // Through commandStack: both host-failed and completed zero-test reports return tool_failed at exit 0 and 1.
  const trxCommand = command({
    name: 'dotnet',
    format: 'trx',
    reports: [{ files: '{reports}/tests.trx' }],
  });
  for (const [label, text] of [
    ['host-failed', failed],
    ['completed-empty', completed],
  ] as const) {
    for (const exit of [0, 1]) {
      const result = await runOnce(t, trxCommand, {
        'plan.json': JSON.stringify({ write: { '{reports}/tests.trx': text }, exit }),
      });
      assert.equal(result.evidence, 'tool_failed', `${label} exit ${exit}`);
    }
  }
});

test('data rows and a skip count once each even when the skip counter is zero', () => {
  const rows = fixture('rows').toString();
  for (const report of [rows, rows.replace('notExecuted="0"', 'notExecuted="1"')]) {
    assert.deepEqual(read(report), [
      { id: 'Rows.Positive(1)', outcome: 'passed' },
      { id: 'Rows.Offline', outcome: 'skipped' },
      { id: 'Rows.Positive(2)', outcome: 'passed' },
    ]);
    for (const row of report.match(/<UnitTestResult [^>]+\/>/gu)!) {
      refuse(report.replace(row, ''));
      refuse(report.replace(row, row + row));
    }
    refuse(report.slice(0, report.indexOf('</Results>')));
    refuse(report + report);
    refuse(
      report.replace('total="3" executed="2" passed="2"', 'total="4" executed="3" passed="3"'),
    );
    refuse(report.replace('outcome="Passed"', 'outcome="Inconclusive"'));
  }
});

test('the SDK byte-order mark and Windows line endings preserve a pass and a skip', () => {
  const windows = '\uFEFF' + mixed.replace(/^\uFEFF/u, '').replace(/\r?\n/gu, '\r\n');
  assert.deepEqual(judge(Buffer.from(windows)), {
    passed: 1,
    skipped: 1,
    failed: [],
    flaky: [],
    problems: [],
  });
});

test('an empty or skipped-only TRX never provides a pass', () => {
  const pass = fixture('native').toString();
  const empty = pass
    .replace(/<Results>[\s\S]*?<\/Results>/u, '<Results/>')
    .replace(/(total|executed|passed)="1"/gu, '$1="0"');
  const skipped = pass
    .replace('outcome="Passed"', 'outcome="NotExecuted"')
    .replace(/(executed|passed)="1"/gu, '$1="0"')
    .replace('notExecuted="0"', 'notExecuted="1"');
  for (const [text, count] of [
    [empty, 0],
    [skipped, 1],
  ] as const) {
    const result = judge(Buffer.from(text));
    assert.equal(result.passed, 0);
    assert.equal(result.skipped, count);
    assert.deepEqual(result.failed, []);
    assert.ok(result.problems.length);
  }
});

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
  const duplicate = baseline.replace(
    '22222222-2222-2222-2222-222222222222',
    '11111111-1111-1111-1111-111111111111',
  );
  refuse(duplicate);
  // Counters describe just the surviving pass if an ID map overwrites a failure.
  refuse(duplicate.replace('outcome="Passed"', 'outcome="Failed"').replaceAll('="2"', '="1"'));
  refuse(baseline.replace('total="2"', 'total="3"'));
  refuse(baseline.replace('Completed', 'Failed'));
  refuse(baseline.replace('failed="0"', 'failed="1"'));
  refuse(baseline.replace('outcome="Passed"', 'outcome="Failed"'));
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
  const child =
    '<UnitTestResult executionId="33333333-3333-3333-3333-333333333333" testName="Inner" outcome="Failed"/>';
  refuse(baseline.replace('/>', '><InnerResults>' + child + '</InnerResults></UnitTestResult>'));
  refuse(baseline.replace('</TestRun>', '<Extra>' + child + '</Extra></TestRun>'));
  refuse(baseline.replace('</Results>', '<TestResultAggregation/></Results>'));
  const single = baseline.replace(/<UnitTestResult [^>]+\/>/u, '').replaceAll('="2"', '="1"');
  assert.deepEqual(read(single), [pass]);
  refuse(single.replace('outcome="Passed"', 'outcome="Timeout"'));
  refuse(
    single.replace('</Results>', child.replace('UnitTestResult', 'WebTestResult') + '</Results>'),
  );
  refuse(single.replace('</Results>', child + '</Results>'));
  const besidePass = baseline
    .replace('outcome="Passed"', 'outcome="NotExecuted"')
    .replace('executed="2" passed="2"', 'executed="1" passed="1" notExecuted="0"');
  assert.deepEqual(read(besidePass), [{ id: 'Total', outcome: 'skipped' }, pass]);
  refuse(besidePass.replace('outcome="NotExecuted"', 'outcome="Inconclusive"'));
  refuse(baseline.replace('Completed', 'Aborted'));
  refuse(baseline.replace('error="0"', 'error="1"'));
  refuse(baseline.replace('error="0"', 'error="0" timeout="1"'));
  refuse(baseline.replace('error="0"', 'error="0" aborted="1"'));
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
  for (const silent of ['api', 'web']) {
    const plan = (name: string) =>
      JSON.stringify({ write: silent === name ? {} : { '{reports}/tests.trx': mixed } });
    const world = commandWorld(t, { api: plan('api'), web: plan('web') }, config);
    const { exit, line } = await world.verify();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
    assert.equal(line.reason, 'no_results');
    assert.equal(line.green, null);
    const detail = line.commands.find((entry: { name: string }) => entry.name === silent);
    assert.equal(detail.exit, 0);
    assert.deepEqual(detail.problems, ['No report at "{reports}/*.trx".']);
  }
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
        'pass.trx': mixed,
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
      assert.deepEqual(first.failed, []);
      assert.deepEqual(second.failed, []);
      assert.deepEqual(second.problems, []);
    } else {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.reason, 'no_results');
      assert.equal(line.green, null);
      assert.deepEqual(second.problems, ['No report at "{reports}/*.trx".']);
    }
  }
});
