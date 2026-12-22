import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { commandWorld, configuration } from './support/test-command.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/dotnet.ts';
import { reportReader } from '../src/commands/formats/index.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';

const trx = reportReader('trx')!;

// SDK 10.0.100, dotnet new xunit, nunit and mstest, and MSTest.Sdk 4.3.3
// in native platform mode. Each Demo project checks 2 + 2. xUnit also skips
// Offline. MSTest retains the template test and expects 3 in the failing run.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/dotnet/${name}.trx`, import.meta.url));

test('TRX counts each SDK test execution once, including skips with a zero skip counter', () => {
  const outcomes = (name: string) =>
    trx(fixture(name))
      .map((entry) => entry.outcome)
      .sort();
  assert.deepEqual(outcomes('xunit'), ['passed', 'skipped']);
  assert.deepEqual(outcomes('nunit'), ['passed']);
  assert.deepEqual(outcomes('mstest'), ['passed', 'passed']);
  assert.deepEqual(outcomes('native'), ['passed']);
  assert.deepEqual(outcomes('failed'), ['failed', 'passed']);
  assert.equal(trx(fixture('failed')).find((entry) => entry.outcome === 'failed')?.id, 'Sum');
  const failure = fixture('failed')
    .toString()
    .replace('</ResultSummary>', '<RunInfos><RunInfo outcome="Error"/></RunInfos></ResultSummary>');
  assert.equal(trx(Buffer.from(failure)).filter((entry) => entry.outcome === 'failed').length, 1);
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
  assert.equal(read(mixed.replace('notExecuted="0"', 'notExecuted="1"')).length, 2);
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

// Keep the preset's arguments, private report patterns and environment. Replace
// only the SDK with a portable stand-in so even a failing case can exit zero.
const stub = `import {copyFileSync, existsSync} from 'node:fs';
import {join} from 'node:path';
const args = process.argv.slice(2);
const dir = args[args.indexOf('--results-directory') + 1];
const name = args[args.indexOf('--logger') + 1].split('=')[1];
if (!process.env.PATH || process.env.NuGetPackageSourceCredentials_Demo || process.env.VSS_NUGET_EXTERNAL_FEED_ENDPOINTS || args.includes('canary')) process.exit(5);
// A stale report from the first command must never satisfy the second.
if (name === 'dotnet-1.trx') copyFileSync(name, join(dir,'dotnet-2.trx'));
if (existsSync(name)) copyFileSync(name, join(dir, name));`;

test('both projects need a fresh passing TRX, even when the process exits zero', async (t) => {
  const project =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>';
  const answer = commands({ paths: ['One.csproj', 'Two.csproj'], read: () => project });
  if (typeof answer === 'string') assert.fail(answer);
  const config = configuration(
    answer.commands.map((entry) => ({ ...entry, tool: 'node', args: ['sdk.mjs', ...entry.args!] })),
    [...answer.environment],
  );
  const passed = fixture('native').toString();
  const empty = passed
    .replace(/<Results>[\s\S]*?<\/Results>/u, '')
    .replace(/(total|executed|passed)="1"/gu, '$1="0"');
  const skipped = passed
    .replace('outcome="Passed"', 'outcome="NotExecuted"')
    .replace(/(executed|passed)="1"/gu, '$1="0"');
  for (const [second, reason] of [
    [passed, null],
    [fixture('failed').toString(), 'red_evidence'],
    [null, 'no_results'],
    [empty, 'no_results'],
    [skipped, 'no_results'],
  ] as const) {
    const world = commandWorld(
      t,
      {
        'sdk.mjs': stub,
        'dotnet-1.trx': passed,
        ...(second === null ? {} : { 'dotnet-2.trx': second }),
      },
      config,
    );
    const { exit, line } = await world.verify({
      'ProgramFiles(x86)': 'unused',
      NuGetPackageSourceCredentials_Demo: 'canary',
      VSS_NUGET_EXTERNAL_FEED_ENDPOINTS: 'canary',
    });
    assert.equal(exit, reason === null ? EXIT.passed : EXIT.domainBlocked, JSON.stringify(line));
    if (reason === null) assert.match(line.green, /^[0-9a-f]{64}$/u);
    else {
      assert.equal(line.green, null);
      assert.equal(line.reason, reason, JSON.stringify(line));
      const detail = line.commands.find((entry: { name: string }) => entry.name === 'dotnet-2');
      assert.equal(detail.exit, 0);
      if (second === null) assert.match(detail.problems[0], /No report/u);
      if (second === skipped) assert.match(detail.problems[0], /1 skipped/u);
      if (second === empty) assert.match(detail.problems[0], /no test/u);
    }
  }
});
