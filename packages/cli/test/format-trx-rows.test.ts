import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { readXml } from '../src/commands/formats/xml.ts';
import { command, runOnce } from './support/test-command.ts';

const report = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/dotnet/${name}.trx`, import.meta.url), 'utf8');
const read = (text: string) => trx(Buffer.from(text));

test('flat MSTest, NUnit and xUnit results keep each execution exactly once', () => {
  for (const [file, expected] of [
    [
      'mstest',
      [
        { id: 'TestMethod1', outcome: 'passed' },
        { id: 'Sum', outcome: 'passed' },
      ],
    ],
    ['nunit', [{ id: 'Sum', outcome: 'passed' }]],
    [
      'xunit',
      [
        { id: 'Invoice.Offline', outcome: 'skipped' },
        { id: 'Invoice.Sum', outcome: 'passed' },
      ],
    ],
    [
      'failed',
      [
        { id: 'Sum', outcome: 'failed' },
        { id: 'TestMethod1', outcome: 'passed' },
      ],
    ],
  ] as const) {
    assert.deepEqual(read(report(file)), expected, file);
  }
});

// Reduced VSTest TRX, net6.0, Test SDK 16.3.0, MSTest 2.0.0. Zero and
// two DataRows for Total. The second row expects 7 in one run and 8 in the other.
test('MSTest counts each row and the ordinary test, excluding the parent', () => {
  for (const [file, expected] of [
    [
      'mstest-rows-green',
      [
        { id: 'Total (2,3,5)', outcome: 'passed' },
        { id: 'Total (3,4,7)', outcome: 'passed' },
        { id: 'Zero', outcome: 'passed' },
      ],
    ],
    [
      'mstest-rows-red',
      [
        { id: 'Zero', outcome: 'passed' },
        { id: 'Total (2,3,5)', outcome: 'passed' },
        { id: 'Total (3,4,8)', outcome: 'failed' },
      ],
    ],
  ] as const) {
    assert.deepEqual(read(report(file)), expected, file);
  }
});

// Mutation tests keep the summary independent of the result under test.
test('the data-row boundary cannot hide a failed or missing execution', async (t) => {
  const parent = '11111111-1111-1111-1111-111111111111';
  const first = '22222222-2222-2222-2222-222222222222';
  const last = '33333333-3333-3333-3333-333333333333';
  const row = (n: number, id: string, mark: string) =>
    `<UnitTestResult testName="Total" executionId="${id}" parentExecutionId="${parent}" resultType="DataDrivenDataRow" dataRowInfo="${n}" outcome="${mark}"/>`;
  const one = row(1, first, 'Passed');
  const two = row(2, last, 'Failed');
  const rows = `<InnerResults>${one}${two}</InnerResults>`;
  const red = `<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results><UnitTestResult executionId="${parent}" testName="Total" resultType="DataDrivenTest" outcome="Failed">${rows}</UnitTestResult></Results>
  <ResultSummary outcome="Failed"><Counters total="2" executed="2" passed="1" failed="1"/></ResultSummary>
 </TestRun>`;
  assert.deepEqual(read(red), [
    { id: 'Total', outcome: 'passed' },
    { id: 'Total', outcome: 'failed' },
  ]);
  const tool = command({
    name: 'dotnet',
    format: 'trx',
    reports: [{ files: '{reports}/tests.trx' }],
  });
  for (const exit of [0, 1]) {
    const result = await runOnce(t, tool, {
      'plan.json': JSON.stringify({ write: { '{reports}/tests.trx': red }, exit }),
    });
    assert.deepEqual(result.evidence, { total: 2, passed: 1, failed: 1, skipped: 0 });
  }
  const skipped = red
    .replace(two, row(2, last, 'NotExecuted'))
    .replace('outcome="Failed"', 'outcome="Passed"')
    .replace('outcome="Failed"', 'outcome="Completed"')
    .replace('executed="2"', 'executed="1"')
    .replace('failed="1"', 'failed="0"');
  assert.deepEqual(read(skipped), [
    { id: 'Total', outcome: 'passed' },
    { id: 'Total', outcome: 'skipped' },
  ]);
  const allSkipped = skipped
    .replace(one, row(1, first, 'NotExecuted'))
    .replace('outcome="Passed"', 'outcome="NotExecuted"')
    .replace('executed="1" passed="1"', 'executed="0" passed="0"');
  assert.deepEqual(read(allSkipped), [
    { id: 'Total', outcome: 'skipped' },
    { id: 'Total', outcome: 'skipped' },
  ]);
  const empty = await runOnce(t, tool, {
    'plan.json': JSON.stringify({ write: { '{reports}/tests.trx': allSkipped }, exit: 0 }),
  });
  assert.equal(empty.evidence, 'tool_failed');
  const outOfOrder = red.replace(one + two, two + one);
  assert.deepEqual(read(outOfOrder), [
    { id: 'Total', outcome: 'failed' },
    { id: 'Total', outcome: 'passed' },
  ]);
  for (const [why, text] of [
    ['green parent over red row', red.replace('outcome="Failed"', 'outcome="Passed"')],
    ['red parent without failed rows', skipped.replace('outcome="Passed"', 'outcome="Failed"')],
    ['summary counts the parent', red.replace('total="2"', 'total="3"')],
    [
      'green summary',
      red.replace('ResultSummary outcome="Failed"', 'ResultSummary outcome="Completed"'),
    ],
    ['missing row', red.replace(two, '')],
    ['empty group', red.replace(rows, '<InnerResults/>')],
    ['two groups', red.replace(rows, rows + '<InnerResults/>')],
    ['outcome on container', red.replace('<InnerResults>', '<InnerResults outcome="Passed">')],
    [
      'invalid link',
      red.replace('parentExecutionId="' + parent + '"', 'parentExecutionId="' + last + '"'),
    ],
    ['orphan row', red.replace(/<Results>[\s\S]*?<\/Results>/u, `<Results>${one}${two}</Results>`)],
    ['missing group marker', red.replace(' resultType="DataDrivenTest"', '')],
    ['missing row marker', red.replace(' resultType="DataDrivenDataRow"', '')],
    ['unlinked row', red.replace(' parentExecutionId="' + parent + '"', '')],
    ['different test ID', red.replace('dataRowInfo="1"', 'testId="' + last + '" dataRowInfo="1"')],
    ['repeated row number', red.replace('dataRowInfo="2"', 'dataRowInfo="1"')],
    ['missing row number', red.replace('dataRowInfo="1"', 'dataRowInfo="3"')],
    ['duplicate sibling ID', red.replace(last, first)],
    ['duplicate parent ID', red.replace(first, parent)],
    ['missing execution ID', red.replace(first, '')],
    ['incomplete row', red.replace(two, row(2, last, 'Timeout'))],
    ['unexpected result', red.replace(one, one.replace('UnitTestResult', 'WebTestResult'))],
    ['wrong place', red.replace(rows, `<Output>${rows}</Output>`)],
    ['hidden result', red.replace(rows, rows + `<Output>${one}</Output>`)],
    ['nested group', red.replace(one, one.replace('/>', '><InnerResults/></UnitTestResult>'))],
  ] as const) {
    assert.notEqual(text, red, why);
    assert.throws(() => read(text), UnreadableReport, why);
  }
});

test('readXml refuses one unclosed root element at EOF and accepts its closed twin', () => {
  const truncated = '<testsuites><testsuite tests="1"><testcase name="a"/></testsuite>';
  assert.throws(() => readXml(Buffer.from(truncated)), UnreadableReport);
  const closed = readXml(Buffer.from(`${truncated}</testsuites>`));
  assert.equal(closed.name, 'testsuites');
  assert.equal(closed.children.length, 1);
});
