import assert from 'node:assert/strict';
import child from 'node:child_process';
import { unlinkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readJUnit } from '@temrax/schema/junit';
import { parseConfig } from '@temrax/schema/config';
import type { Execution } from '@temrax/supervisor/execution';
import { environmentProfileDigest, executePlan } from '@temrax/verify';
import { readPytestEvidence } from '@temrax/runner-pytest';
import { run } from '../src/cli.ts';
import { commandTool } from '../src/commands/adapter.ts';
import { jestJson } from '../src/commands/formats/jest-json.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { trx } from '../src/commands/formats/trx.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { EXIT } from '../src/outcome.ts';
import { findProjects } from '../src/presets/index.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, runOnce, commitAll } from './support/test-command.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { currentReceipts } from '../../verify/src/execution.ts';
import { indexJournals } from '../../verify/src/reuse.ts';
import {
  ends,
  executionWorld,
  toyEnvironment,
  toyReport,
  toyTools,
} from '../../verify/test/support/execution.ts';
import { allGreen } from '../../verify/test/support/execution-cases.ts';
import { inventoryAnswer, verificationWorld } from '../../verify/test/support/verification.ts';
import { temporaryFolder, toyGroups, toyContract } from '../../verify/test/support/world.ts';
import { failedCases } from '../src/red-steps.ts';
import { deliverProject } from './support/deliver-command.ts';
import { setup } from './support/delivery.ts';
import {
  pythonFixture,
  tool,
  numbered,
  nodeFiles,
  pyFiles,
  bytes,
  setupCase,
  commandPython,
  posixOnly,
} from './support/plan-rows-542.ts';

test('RS02–RS10: vary each example, required count and summary independently', () => {
  const passed = { status: 'passed', exception: null, pending_message: null };
  const summary = {
    example_count: 1,
    failure_count: 0,
    pending_count: 0,
    errors_outside_of_examples_count: 0,
  };
  const read = (examples: unknown[], counts: object = summary) =>
    rspecJson(bytes({ examples, summary: counts }));
  assert.deepEqual(read([passed]), [{ id: '(no name)', outcome: 'passed' }]);
  const labels = [
    { full_description: 'full', description: 'description', id: 'id' },
    { description: 'description', id: 'id' },
    { id: 'id' },
    {},
  ];
  assert.deepEqual(
    read(
      labels.map((l) => ({ ...passed, ...l })),
      { ...summary, example_count: 4 },
    ),
    ['full', 'description', 'id', '(no name)'].map((id) => ({ id, outcome: 'passed' })),
  );
  for (const input of [
    Buffer.from([255]),
    Buffer.from('{'),
    ...[null, [], 4, 'invalid'].map(bytes),
  ])
    assert.throws(() => rspecJson(input), UnreadableReport);
  for (const record of [
    { summary },
    { examples: [passed] },
    { examples: [passed], summary: false },
    { examples: {}, summary },
  ])
    assert.throws(() => rspecJson(bytes(record)), UnreadableReport);
  for (const field of Object.keys(summary))
    for (const value of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      assert.throws(() => read([passed], { ...summary, [field]: value }), UnreadableReport, field);
    }
  for (const update of [
    { status: undefined },
    { status: 'other' },
    { exception: {} },
    { pending_message: 'unexpected' },
  ])
    assert.throws(() => read([{ ...passed, ...update }]), UnreadableReport);
  for (const update of [
    { example_count: 0 },
    { example_count: 2 },
    { failure_count: 1 },
    { pending_count: 1 },
  ])
    assert.throws(() => read([passed], { ...summary, ...update }), UnreadableReport);
  for (const [status, key] of [
    ['failed', 'failure_count'],
    ['pending', 'pending_count'],
  ] as const) {
    const input = [{ status, id: 'example' }];
    assert.deepEqual(read(input, { ...summary, [key]: 1 }), [
      { id: 'example', outcome: status === 'failed' ? 'failed' : 'skipped' },
    ]);
    assert.throws(() => read(input), UnreadableReport);
  }
});

test('J01–J07: Jest skipped-suite deltas retain every case and every failure signal', async (t) => {
  const assertion = (title: string, status: string) => ({ title, status, ancestorTitles: [] });
  const normal = {
    name: 'suite',
    status: 'passed',
    assertionResults: [assertion('works', 'passed'), assertion('later', 'pending')],
  };
  const skipped = {
    name: 'idle',
    status: 'skipped',
    assertionResults: [assertion('a', 'pending'), assertion('b', 'skipped')],
  };
  const base = {
    success: true,
    numTotalTestSuites: 2,
    numPassedTestSuites: 1,
    numFailedTestSuites: 0,
    numPendingTestSuites: 1,
    numTotalTests: 2,
    numPassedTests: 1,
    numPendingTests: 1,
    numFailedTests: 0,
    numTodoTests: 0,
    testResults: [normal, skipped],
  };
  const read = (change: object) => jestJson(bytes({ ...base, ...change }));
  const expected = ['works', 'later', 'a', 'b'].map((id) => ({
    id,
    outcome: id === 'works' ? 'passed' : 'skipped',
  }));
  assert.deepEqual(read({}), expected);
  assert.deepEqual(read({ numTotalTests: 4, numPendingTests: 3 }), expected);
  const only = {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numTotalTests: 0,
    numPassedTests: 0,
    numPendingTests: 0,
    testResults: [skipped],
  };
  assert.deepEqual(read(only), expected.slice(2));
  const path = '{reports}/test.json';
  const result = await runOnce(t, command({ format: 'jest-json', reports: [{ files: path }] }), {
    'plan.json': JSON.stringify({ write: { [path]: JSON.stringify({ ...base, ...only }) } }),
  });
  assert.equal(result.evidence, 'tool_failed');
  for (const [numTotalTests, numPendingTests] of [
    [2, 3],
    [4, 1],
    [3, 2],
    [1, 0],
  ])
    assert.throws(() => read({ numTotalTests, numPendingTests }), UnreadableReport);
  const one = { testResults: [normal], numTotalTestSuites: 1, numPendingTestSuites: 0 };
  assert.deepEqual(read(one), expected.slice(0, 2));
  assert.throws(() => read({ ...one, numTotalTests: 1, numPendingTests: 0 }), UnreadableReport);
  assert.throws(
    () =>
      read({
        testResults: [normal, { ...skipped, assertionResults: [assertion('bad', 'passed')] }],
        numTotalTests: 3,
        numPassedTests: 2,
      }),
    UnreadableReport,
  );
  const todo = {
    testResults: [
      { ...normal, assertionResults: [...normal.assertionResults, assertion('todo', 'todo')] },
      skipped,
    ],
    numTodoTests: 1,
    numTotalTests: 3,
  };
  assert.equal(read(todo)[2]?.outcome, 'skipped');
  for (const mismatch of [{ numTodoTests: 0 }, { numTotalTests: 2 }])
    assert.throws(() => read({ ...todo, ...mismatch }), UnreadableReport);
  for (const change of [
    { success: false },
    { wasInterrupted: true },
    { numFailedTestSuites: 1 },
    { numRuntimeErrorTestSuites: 1 },
    { numFailedTests: 1 },
    { snapshot: { failure: true } },
    { snapshot: { unmatched: 1 } },
    { snapshot: { unchecked: 1 } },
  ]) {
    assert.ok(
      read(change).some((x) => x.outcome === 'failed'),
      JSON.stringify(change),
    );
  }
  for (const named of [true, false]) {
    const failed = {
      name: 'broken',
      status: 'failed',
      assertionResults: named ? [assertion('fault', 'failed')] : [],
    };
    const extra = Number(named);
    const red = read({
      numTotalTestSuites: 3,
      numFailedTestSuites: 1,
      numFailedTests: extra,
      numTotalTests: 2 + extra,
      testResults: [normal, skipped, failed],
    });
    assert.deepEqual(
      red.filter((x) => x.outcome === 'failed'),
      [{ id: named ? 'fault' : 'broken', outcome: 'failed' }],
    );
  }
});

const dotnet = (name: string) =>
  readFileSync(new URL('./fixtures/reports/dotnet/' + name + '.trx', import.meta.url), 'utf8');
const readTrx = (xml: string) => trx(Buffer.from(xml));
function rejectedTrx(xml: string) {
  assert.throws(
    () => readTrx(xml),
    (e: Error) => e instanceof UnreadableReport && !/test host|target runtime/iu.test(e.message),
  );
}
test('T02–T04: only a consistent empty failed run gives the host diagnosis', () => {
  const original = dotnet('host-failed')
    .replace('Test Run Aborted.', 'private-output')
    .replace('Example host could not start', 'private-info');
  for (const xml of [original, original.replace('<ResultSummary', '<Results/><ResultSummary')]) {
    assert.throws(
      () => readTrx(xml),
      (e: Error) =>
        e instanceof UnreadableReport &&
        /test host.*target runtime/iu.test(e.message) &&
        !/private-|RunInfo|Output|missing/iu.test(e.message),
    );
  }
  for (const name of [
    'total',
    'executed',
    'passed',
    'failed',
    'error',
    'timeout',
    'aborted',
    'notExecuted',
  ]) {
    const attr = name + '="0"';
    for (const value of ['total', 'executed', 'passed', 'failed'].includes(name)
      ? ['1', 'bad', null]
      : ['1']) {
      const changed = original.replace(attr, value === null ? '' : name + '="' + value + '"');
      assert.notEqual(changed, original);
      rejectedTrx(changed);
    }
  }
  for (const marker of ['</Output>', '</ResultSummary>', '</TestRun>'])
    for (const item of ['UnitTestResult', 'InnerResults', 'Results', 'OtherResult']) {
      rejectedTrx(original.replace(marker, '<Details><' + item + '/></Details>' + marker));
    }
});

test('T07–T15: distinct rows, the ordinary result and both skip conventions', async (t) => {
  const source = dotnet('mstest-rows-green');
  assert.deepEqual(
    readTrx(source).map((c) => c.outcome),
    ['passed', 'passed', 'passed'],
  );
  const ordinary = source
    .replace('testName="Zero" outcome="Passed"', 'testName="Zero" outcome="Failed"')
    .replace('outcome="Completed"', 'outcome="Failed"')
    .replace('passed="3" failed="0"', 'passed="2" failed="1"');
  assert.deepEqual(
    readTrx(ordinary).filter((c) => c.outcome === 'failed'),
    [{ id: 'Zero', outcome: 'failed' }],
  );
  const xml = source
    .replace('Total (2,3,5)', 'row one')
    .replace('Total (3,4,7)', 'row two')
    .replace('testName="Zero" outcome="Passed"', 'testName="later" outcome="NotExecuted"')
    .replace('executed="3" passed="3"', 'executed="2" passed="2"');
  const rows = [
    { id: 'row one', outcome: 'passed' },
    { id: 'row two', outcome: 'passed' },
    { id: 'later', outcome: 'skipped' },
  ];
  const counted = xml.replace('notExecuted="0"', 'notExecuted="1"');
  for (const variant of [xml, counted]) assert.deepEqual(readTrx(variant), rows);
  const red = counted
    .replace('outcome="Passed"', 'outcome="Failed"')
    .replace('"row two" outcome="Passed"', '"row two" outcome="Failed"')
    .replace('outcome="Completed"', 'outcome="Failed"')
    .replace('passed="2" failed="0"', 'passed="1" failed="1"');
  assert.deepEqual(readTrx(red), [rows[0], { id: 'row two', outcome: 'failed' }, rows[2]]);
  const result = await runOnce(
    t,
    command({ name: 'dotnet', format: 'trx', reports: [{ files: '{reports}/tests.trx' }] }),
    { 'plan.json': JSON.stringify({ write: { '{reports}/tests.trx': red }, exit: 0 }) },
  );
  assert.deepEqual(result.evidence, { total: 3, passed: 1, failed: 1, skipped: 1 });
  const ids = [...xml.matchAll(/executionId="([^"]+)"/gu)].map((m) => m[1]!);
  assert.equal(ids.length, 4);
  for (const i of [0, 1, 3])
    for (const replacement of [ids[i]!, ids[i]!.toUpperCase()])
      rejectedTrx(xml.replace(ids[2]!, replacement));
  assert.deepEqual(readTrx(xml.replace('row two', 'row one')), [rows[0], rows[0], rows[2]]);
  for (const replacement of [
    '',
    'dataRowInfo="1"',
    'dataRowInfo="-1"',
    'dataRowInfo="1.5"',
    'dataRowInfo="bad"',
  ])
    rejectedTrx(xml.replace('dataRowInfo="2"', replacement));
  for (const changed of [
    'total="4"',
    'total="2"',
    'executed="3"',
    'passed="1"',
    'failed="1"',
    'notExecuted="2"',
  ]) {
    const value = xml.replace(new RegExp(changed.split('=')[0] + '="[0-9]+"', 'u'), changed);
    assert.notEqual(value, xml);
    rejectedTrx(value);
  }
  for (const value of ['Failed', 'InProgress', 'Other'])
    rejectedTrx(xml.replace('outcome="Passed"', 'outcome="' + value + '"'));
  rejectedTrx(red.replace('outcome="Failed"', 'outcome="Passed"'));
  rejectedTrx(xml.replace(ids[0]!, 'bad'));
  rejectedTrx(
    xml.replace(
      'resultType="DataDrivenDataRow" />',
      'resultType="DataDrivenDataRow"><Output><UnitTestResult/></Output></UnitTestResult>',
    ),
  );
});

const xmlCase = (name: string, child = '') =>
  '<testcase classname="tests.test_math" name="' +
  name.replaceAll('<', '&lt;').replaceAll('>', '&gt;') +
  '" time="0.01">' +
  child +
  '</testcase>';
const sum = xmlCase('test_sum');
function report(cases = sum, counts = 'tests="3" failures="0" errors="0" skipped="0"') {
  return Buffer.from(
    '<testsuites><testsuite name="pytest" ' + counts + '>' + cases + '</testsuite></testsuites>',
  );
}
function evidence(report: Buffer, names: string[] | null = ['test_sum'], exit = 0) {
  const listing =
    names === null
      ? null
      : Buffer.from(
          names.map((name) => 'tests/test_math.py::' + name).join('\n') +
            '\n\n' +
            names.length +
            ' test' +
            (names.length === 1 ? '' : 's') +
            ' collected in 0.01s\n',
        );
  return readPytestEvidence({
    members: ['tests/test_math.py'],
    report,
    listing,
    exit,
    exact: true,
  });
}
function why(result: ReturnType<typeof evidence>) {
  return result.outcome === 'refused' ? result.reason : result.outcome;
}

test('Q01–Q07: surplus tests relax only the number of emitted cases', () => {
  const counts = 'tests="3" failures="0" errors="0" skipped="0"';
  const exact = report(sum, counts.replace('3', '1'));
  const extra = report();
  for (const options of [{}, { allowExtraSuiteTests: false }, { allowExtraSuiteTests: true }]) {
    assert.equal(readJUnit(exact, options).cases.length, 1);
    if (options.allowExtraSuiteTests) assert.equal(readJUnit(extra, options).cases.length, 1);
    else assert.throws(() => readJUnit(extra, options), { code: 'invalid_report' });
  }
  const passed = evidence(extra);
  assert.equal(passed.outcome, 'read');
  assert.deepEqual(passed.cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  for (const attr of ['tests="0"', 'failures="1"', 'errors="1"', 'skipped="2"', 'disabled="1"']) {
    const changed = report(
      sum,
      (counts + ' disabled="0"').replace(new RegExp(attr.split('=')[0] + '="[0-9]+"', 'u'), attr),
    );
    assert.throws(() => readJUnit(changed, { allowExtraSuiteTests: true }), {
      code: 'invalid_report',
    });
    assert.equal(why(evidence(changed)), 'unreadable_report', attr);
  }
  for (const attr of counts.split(' '))
    assert.equal(why(evidence(report(sum, counts.replace(attr, '')))), 'inconsistent_report', attr);
  assert.equal(
    why(evidence(report(sum, counts.replace('skipped="0"', 'skipped="1"')))),
    'inconsistent_report',
  );
  for (const [tag, key, wrong] of [
    ['failure', 'failures', 'errors'],
    ['error', 'errors', 'failures'],
  ] as const) {
    const item = xmlCase('test_sum', '<' + tag + ' message="stop"/>');
    const marked = (field: string) => report(item, counts.replace(field + '="0"', field + '="1"'));
    const red = evidence(marked(key), ['test_sum'], 1);
    assert.equal(red.outcome, 'read');
    assert.deepEqual(red.cases, { total: 1, passed: 0, failed: 1, skipped: 0 });
    assert.deepEqual(failedCases('pytest', marked(key)), ['tests.test_math test_sum']);
    assert.throws(() => readJUnit(marked(key)), { code: 'invalid_report' });
    assert.equal(why(evidence(marked(wrong), ['test_sum'], 1)), 'inconsistent_report');
  }
  assert.equal(why(evidence(extra, ['test_sum', 'test_other'])), 'missing_case');
  assert.equal(why(evidence(report(sum + xmlCase('test_other')))), 'foreign_case');
  assert.equal(why(evidence(report(sum + sum))), 'repeated_case');
  assert.equal(why(evidence(extra, null)), 'missing_listing');
});

test('A01–A06: address changes preserve exact identities while literal changes stay distinct', () => {
  const name = (value: string) => 'test_sum[' + value + ']';
  function id(listed: string, actual = listed) {
    const result = evidence(report(xmlCase(name(actual))), [name(listed)]);
    assert.equal(result.outcome, 'read', listed);
    assert.equal(result.cases.passed, 1);
    const value = result.files[0]?.detail?.[0]?.id;
    assert.ok(value);
    return value;
  }
  for (const form of [
    '<Sample object at 0x1111>',
    '<generator object Factory.rows at 0x1111>',
    'left <First object at 0x1111> and <Second object at 0x2222> right',
  ]) {
    const changed = form.replace('11', '33').replace('22', '44');
    assert.equal(
      id(form, changed),
      id(
        form.replace('11', '55').replace('22', '66'),
        form.replace('11', '77').replace('22', '88'),
      ),
    );
    assert.notEqual(id(form), id(form + 'x'));
  }
  for (const left of [
    'n < 1 > 0',
    '0x1',
    'value at 1',
    '<X object at 0x1',
    'X object at 0x1>',
    '<X object at 0x1z>',
    'value 1>',
  ]) {
    const right = left.replace('1', '2');
    assert.notEqual(id(left), id(right));
    assert.equal(why(evidence(report(xmlCase(name(right))), [name(left)])), 'foreign_case');
  }
  for (const pair of [
    ['<A object at 0x1111>', '<B object at 0x1111>'],
    ['<generator object first at 0x2222>', '<generator object second at 0x2222>'],
    ['literal1', 'literal2'],
  ]) {
    const names = pair.map(name);
    const result = evidence(report(names.map((n) => xmlCase(n)).join('')), names);
    assert.equal(result.outcome, 'read');
    assert.equal(new Set(result.files[0]?.detail?.map((x) => x.id)).size, 2);
  }
});

test('R07: irrelevant files leave a real one-to-one decision unchanged', async (t) => {
  const dirs = [
    'node_modules',
    'vendor',
    'fixtures',
    'testdata',
    'examples',
    'build',
    'dist',
    'target',
  ];
  const files = {
    ...nodeFiles,
    'ios/Gemfile': '',
    'ios/spec/a_spec.rb': '',
    ...Object.fromEntries(
      dirs.flatMap((dir) => [
        ['ios/' + dir + '/extra_spec.rb', ''],
        [dir + '/test_other.py', ''],
      ]),
    ),
  };
  const w = setupCase(t, files);
  writeFileSync(join(w.repository, 'test_untracked.py'), '');
  const line = await w.start();
  assert.deepEqual(
    line.notRun?.map((x: { folder: string }) => x.folder),
    ['ios'],
    JSON.stringify(line),
  );
});
test('R17: build omissions, refusals and stray suites share the same output', async (t) => {
  const w = setupCase(t, {
    ...nodeFiles,
    'e2e/pom.xml': '<project><properties><skipTests>true</skipTests></properties></project>',
    'e2e/src/test/java/InvoiceTest.java': '',
    'ios/Gemfile': '',
    'ios/spec/a_spec.rb': '',
    'tools/tests/test_b.py': '',
    'test/another.test.js': '',
  });
  const line = await w.start();
  assert.equal(line.notRun?.length, 3, JSON.stringify(line));
  assert.deepEqual(
    line.notRun.find((x: { folder: string }) => x.folder === 'e2e'),
    {
      technology: 'Java or Kotlin',
      folder: 'e2e',
      file: 'e2e/pom.xml',
      reason: 'sets <skipTests>true</skipTests>',
    },
  );
  for (const folder of ['ios', 'tools', 'e2e']) {
    assert.equal(line.notRun.filter((x: { folder: string }) => x.folder === folder).length, 1);
    assert.ok(w.shown.join('\n').includes(folder));
  }
});
test('R19–R21: only actual Node commands beside markerless Python keep the adapter', async (t) => {
  for (const name of ['sum-test.js', 'sum_test.js', 'spec/SumSpec.js']) {
    const w = setupCase(t, {
      'package.json': JSON.stringify({ scripts: { test: 'node --test ' + name } }),
      [name]: '',
      'test_extra.py': '',
    });
    const answer = await w.start();
    assert.equal(answer.stack, 'node', JSON.stringify(answer));
    assert.deepEqual(
      answer.notRun.map((x: { file: string }) => x.file),
      ['test_extra.py'],
    );
    const shown = w.shown.join('\n');
    assert.doesNotMatch(shown, /temrax init --test-command "python/u);
    assert.match(
      shown,
      /temrax init --test-command "node --test-reporter=junit\b.*--test-command "python/u,
    );
  }
});
test('R23: 21 distinct omissions have a complete JSON listing and a bounded display', async (t) => {
  const w = setupCase(t, {
    ...nodeFiles,
    ...Object.fromEntries(numbered(21, 'test/m', '.test.js').map((name) => [name, ''])),
    ...Object.fromEntries(numbered(21, 'tool', '/test_a.py').map((name) => [name, ''])),
  });
  const first = await w.start();
  assert.equal(first.notRun?.length, 20, JSON.stringify(first));
  assert.equal(first.omitted, 1);
  assert.match(w.shown.join('\n'), /1 more/u);
  const all = await w.start('--json');
  assert.equal(all.notRun?.length, 21);
  assert.equal(new Set(all.notRun.map((item: { folder: string }) => item.folder)).size, 21);
  assert.equal(all.omitted, undefined);
  assert.deepEqual(w.shown, []);
});

test('B02–B05: rule and example directories, nested CMake and a one-file tie', async (t) => {
  for (const [path, kind] of [
    ['BUILD', 'cc'],
    ['BUILD.bazel', 'py'],
    ['BUILD.bazel', 'java'],
    ['tests/BUILD', 'cc'],
    ['test/BUILD.bazel', 'cc'],
    ['examples/BUILD', 'cc'],
    ['examples/sub/BUILD.bazel', 'cc'],
  ] as const) {
    const fixture = setupCase(t, { WORKSPACE: '', [path]: kind + '_test(name="unit")\n' });
    const result = await fixture.start();
    const example = path.startsWith('examples/');
    assert.equal(result.refusal, example ? 'stack_unknown' : 'stack_unsupported', path);
    assert.match(result.message, /Bazel/u);
    assert.doesNotMatch(result.message, /C or C\+\+/u);
    assert.equal(result.message.includes('bazel-testlogs'), !example);
  }
  for (const n of [1, 2]) {
    const files = {
      'MODULE.bazel': '',
      'cpp/CMakeLists.txt':
        'cmake_minimum_required(VERSION 3.21)\nproject(app CXX)\nenable_testing()\nadd_test(NAME a COMMAND a)\n',
      'cpp/a_test.cpp': '',
      ...Object.fromEntries(
        numbered(n, 'sub', '').flatMap((dir) => [
          [dir + '/BUILD', 'cc_test(name="test")\n'],
          [dir + '/x_test.cpp', ''],
        ]),
      ),
    };
    assert.deepEqual(
      findProjects(Object.keys(files).sort())
        .map((p) => p.preset.title)
        .sort(),
      ['Bazel', 'C or C++'],
    );
    const w = setupCase(t, files);
    const line = await w.start();
    if (n === 1) {
      assert.equal(line.notRun?.length, 1, JSON.stringify(line));
      assert.equal(line.notRun[0].technology, 'Bazel');
      assert.equal(JSON.parse(w.config()).evidence.stack.commands[0].cwd, 'cpp');
    } else assert.equal(line.refusal, 'stack_unsupported');
  }
});

test('G37 G41: PATH Python binds the nearest configuration and rejects an invalid one', async (t) => {
  for (const name of ['python', 'python3']) {
    const { home, bin, select } = await commandPython(t, [name]);
    const parent = join(home, 'pyvenv.cfg');
    const near = join(bin, 'pyvenv.cfg');
    const selected = await select();
    const start = JSON.parse(selected.tools.get(commandTool('case0'))!.args[1]!).start;
    assert.equal(start, join(bin, process.platform === 'win32' ? name + '.exe' : name));
    writeFileSync(parent, 'home = ' + home + '\n');
    writeFileSync(near, 'home = relative\n');
    await assert.rejects(select(), { code: 'missing_python' });
    unlinkSync(near);
    const valid = await select();
    assert.ok(valid.tools.get(commandTool('case0'))?.files?.includes(parent));
  }
});

test('G01–G06 G08: the adapter and both command names require Git to exclude the whole environment', async (t) => {
  const routes = ['python', 'python3'];
  const { repository, home, select } = await commandPython(t, routes);
  const dir = join(repository, '.venv');
  pythonFixture(repository, home, '.venv');
  const cfg = join(dir, 'pyvenv.cfg');
  const repo = { repository, git: gitPath() };
  const active = { VIRTUAL_ENV: dir };
  const valid = async () => {
    for (const env of [{}, active]) {
      assert.equal(
        resolvePythonEnvironment(repo, env, process.platform).projectEnvironment,
        '.venv/',
      );
      const profile = await select(env);
      assert.deepEqual(profile.pythonEnvironments, ['.venv/']);
      for (const index of [0, 1])
        assert.ok(profile.tools.get(commandTool('case' + index))?.files?.includes(cfg));
    }
  };
  const reject = async (code: string) => {
    assert.throws(() => resolvePythonEnvironment(repo, active, process.platform), { code });
    await assert.rejects(select(active), { code });
  };
  await valid();
  writeFileSync(join(dir, '.gitignore'), '*\n');
  await valid();
  const ignore = join(repository, '.gitignore');
  const prior = readFileSync(ignore, 'utf8');
  writeFileSync(ignore, prior + '# changed\n');
  await reject('python_env_unignored');
  writeFileSync(ignore, prior);
  const item = '.venv/lib/package.py';
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(repository, item), '');
  git(repository, ['add', '-f', item]);
  await reject('python_env_tracked');
  git(repository, ['commit', '-qm', 'Track a package file']);
  await reject('python_env_tracked');
  git(repository, ['rm', '--cached', '--', item]);
  await reject('python_env_tracked');
  git(repository, ['commit', '-qm', 'Remove tracked package']);
  await valid();
});

test('G10–G13 G15–G16: configuration byte limits, unique keys, allowed home and shadowing', (t) => {
  const w = makeWorld(t, { candidateFiles: { '.gitignore': '.venv/\n' } });
  const home = join(w.root, 'external');
  const dir = join(w.repository, '.venv');
  pythonFixture(w.repository, home, '.venv');
  const cfg = join(dir, 'pyvenv.cfg');
  const data = 'home = ' + home + '\n';
  const read = () =>
    resolvePythonEnvironment(
      { repository: w.repository, git: gitPath() },
      { VIRTUAL_ENV: dir },
      process.platform,
    );
  const valid = () => assert.equal(read().projectEnvironment, '.venv/');
  const invalid = (code = 'python_env_invalid') => assert.throws(read, { code });
  const exact = Buffer.concat([
    Buffer.from(data),
    Buffer.alloc(65536 - Buffer.byteLength(data), 32),
  ]);
  writeFileSync(cfg, exact);
  valid();
  for (const candidate of [
    Buffer.concat([exact, Buffer.from(' ')]),
    Buffer.from([255]),
    data + 'HOME = ' + home + '\n',
    data + 'key = one\nKEY = two\n',
    '',
    'home = \n',
    'home = relative\n',
    'home = ' + join(w.root, 'absent') + '\n',
    'home = ' + w.file('regular', 'example') + '\n',
  ]) {
    writeFileSync(cfg, candidate);
    invalid();
  }
  for (const unsafe of [w.repository, dir, w.root]) {
    writeFileSync(cfg, 'home = ' + unsafe + '\n');
    invalid('python_env_unsafe_home');
  }
  unlinkSync(cfg);
  invalid();
  writeFileSync(cfg, data);
  const near = join(dir, process.platform === 'win32' ? 'Scripts' : 'bin', 'pyvenv.cfg');
  for (const shadow of [
    'home = relative\n',
    'home = ' + w.repository + '\n',
    data + 'version = 3\n',
  ]) {
    writeFileSync(near, shadow);
    invalid('python_env_unsafe_home');
  }
  unlinkSync(near);
  valid();
});

test('G07 G18–G24: local selection examines root through cwd and honors activation', async (t) => {
  const { repository, select, home } = await commandPython(
    t,
    ['python', 'python3'],
    { '.gitignore': 'runtime/\n', 'service/.gitignore': '.venv/\n' },
    'service',
  );
  pythonFixture(repository, home, 'service/.venv');
  assert.deepEqual((await select()).pythonEnvironments, ['service/.venv/']);
  pythonFixture(repository, home, 'runtime');
  await assert.rejects(select(), { code: 'python_env_ambiguous' });
  const active = (name: string) => select({ VIRTUAL_ENV: join(repository, name) });
  for (const dir of ['service/.venv', 'runtime']) {
    const profile = await active(dir);
    assert.deepEqual(profile.pythonEnvironments, [dir + '/']);
    for (const index of [0, 1])
      assert.ok(
        profile.tools
          .get(commandTool('case' + index))
          ?.files?.includes(join(repository, dir, 'pyvenv.cfg')),
      );
  }
  const candidate = { repository, git: gitPath() };
  assert.equal(
    resolvePythonEnvironment(candidate, {}, process.platform).projectEnvironment,
    'runtime/',
  );
  writeFileSync(join(repository, 'service/.venv/pyvenv.cfg'), 'home = relative\n');
  await assert.rejects(active('service/.venv'), { code: 'python_env_invalid' });
  assert.deepEqual((await active('runtime')).pythonEnvironments, ['runtime/']);
});

test('G25 G26 G33: both inventory answers report the selected project environment', async (t) => {
  for (const dir of ['.venv', 'service/.venv']) {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      { '.gitignore': '.venv/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
    );
    const fixture = pythonFixture(w.repository, join(w.root, 'external'), dir);
    const env = { ...w.host.environment, VIRTUAL_ENV: join(w.repository, dir) };
    for (const fail of [true, false]) {
      const execution = (slot: string): Execution =>
        basename(slot) === 'adapter'
          ? adapter
          : async (request) => {
              const answer = await fixture.execution(slot)(request);
              return fail ? { ...answer, stdout: '', code: 1 } : answer;
            };
      const exit = await run(['verify', 'plan', ...w.shared()], {
        ...w.host,
        execution,
        environment: env,
      });
      const answer = w.line();
      assert.equal(exit, fail ? EXIT.domainBlocked : EXIT.passed, w.lines.at(-1));
      assert.equal(answer.pythonEnvironment, dir + '/');
      assert.equal(answer.outcome, fail ? 'blocked' : 'planned');
      if (fail) {
        assert.equal(answer.stage, 'inventory');
        assert.equal(answer.reason, 'inventory_missing');
        assert.equal(answer.green, undefined);
        assert.equal(answer.scaffold, undefined);
      } else {
        assert.equal(answer.inventory.total, 1, JSON.stringify(answer.inventory));
        assert.equal(answer.inventory.notListable, 0);
      }
    }
  }
});

test(
  'G29: a blocked delivery preserves the local environment and the execution reason',
  posixOnly,
  async (t) => {
    const { world, row, target, hostFor, service } = await setup(t, 'python');
    const fixture = pythonFixture(world.work, join(world.world.root, 'external'), '.pytest_cache');
    writeFileSync(fixture.log + '.failure', 'red');
    assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
    const line = world.last();
    assert.equal(line.outcome, 'blocked');
    assert.equal(line.reason, 'red_evidence');
    assert.equal(line.pythonEnvironment, '.pytest_cache/');
    assert.equal(line.green, undefined);
    assert.deepEqual(service.advances(), []);
  },
);

test(
  'G28: fresh command runs report their environment on both green and red',
  posixOnly,
  async (t) => {
    for (const name of ['python', 'python3']) {
      const cmd = {
        name: 'check',
        tool: name,
        args: ['-B', '-m', 'pytest', '--junitxml={reports}/r.xml'],
        reports: [{ files: '{reports}/r.xml' }],
        format: 'junit-xml',
      };
      const w = verifyWorld(
        t,
        {
          schemaVersion: 10,
          evidence: {
            verify: { effectLevel: 'required' },
            stack: { adapter: 'command', commands: [cmd] },
          },
        },
        { '.gitignore': '.venv/\n', 'tests/test_number.py': 'def test_rounding(): pass\n' },
      );
      const fixture = pythonFixture(w.repository, join(w.root, 'external'), '.venv', false);
      for (const fail of [false, true]) {
        if (fail) writeFileSync(fixture.log + '.failure', 'red');
        const exit = await run(['verify', 'run', ...w.shared()], w.host);
        assert.equal(exit, fail ? EXIT.domainBlocked : EXIT.passed, w.lines.at(-1));
        const answer = w.line();
        assert.equal(answer.pythonEnvironment, '.venv/');
        assert.equal(answer.outcome, fail ? 'failed' : 'passed');
        if (fail) {
          assert.equal(answer.reason, 'red_evidence');
          assert.equal(answer.green, null);
        }
        assert.equal(git(w.repository, ['ls-files', '--', '.venv']), '');
      }
    }
  },
);

function pythonGroups(count: number) {
  return toyGroups()
    .slice(1, 1 + count)
    .map((group) => ({
      ...group,
      steps: group.steps.map((step) => ({ ...step, command: { ...step.command, tool: 'python' } })),
    }));
}
function boundTools(t: TestContext) {
  const folder = temporaryFolder(t, 'interpreter');
  const config = join(folder, 'pyvenv.cfg');
  const executable = join(folder, 'python');
  writeFileSync(config, 'home = ' + folder + '\n');
  writeFileSync(executable, 'initial');
  const tools = new Map(toyTools(folder));
  tools.set('python', { executable, args: [], files: [config] });
  return { config, executable, tools, profile: environmentProfileDigest(toyEnvironment, tools) };
}
test('D05–D08 D10: exact dispatch counts on a completed step, last step and retry', async (t) => {
  for (const [count, change, attempt] of [
    [1, 'none', 0],
    [2, 'none', 0],
    [1, 'config', 1],
    [2, 'binary', 2],
    [2, 'config', 1],
    [2, 'retry', 1],
    [2, 'retry', 2],
  ] as const) {
    const { tools, config, executable, profile } = boundTools(t);
    const groups = pythonGroups(count).map((g) => ({
      ...g,
      steps: g.steps.map((step) => ({ ...step, risks: [] })),
    }));
    const w = await verificationWorld(t, { groups, profile, contract: toyContract({ risks: [] }) });
    const inventory = inventoryAnswer(w.world.plan);
    const { digest } = await w.approveCounted(inventory);
    const pass = ends(0, toyReport({ passed: 3, failed: 0 }));
    const fail = ends(1, toyReport({ passed: 2, failed: 1 }));
    const mutate = () => writeFileSync(change === 'binary' ? executable : config, 'changed');
    const changed =
      change === 'retry'
        ? ends(1, toyReport({ passed: 2, failed: 1 }), mutate)
        : ends(0, toyReport({ passed: 3, failed: 0 }), mutate);
    const first = count === 1 || w.stepOf('alpha').id < w.stepOf('beta').id ? 'alpha' : 'beta';
    const second = first === 'beta' ? 'alpha' : 'beta';
    const scripts = {
      [first]:
        change === 'retry' && attempt === 2 ? [fail, changed] : attempt === 1 ? changed : pass,
      [second]: change === 'binary' ? changed : pass,
    };
    const result = await w.verify(inventory, digest, scripts, undefined, undefined, { tools });
    const calls = w.witnessed.map((c) => c.member);
    assert.equal(
      calls.length,
      attempt || count,
      JSON.stringify({ count, change, attempt, calls, result: result.result.reason }),
    );
    if (change === 'none') {
      assert.ok(result.green);
      assert.equal(result.result.verdict, 'passed');
    } else {
      assert.equal(result.green, null);
      assert.equal(result.result.verdict, 'blocked');
      assert.equal(result.result.reason, 'stale_plan');
      assert.equal(result.execution?.outcome, 'executed');
      const stop = result.execution.obligations.find((o) => o.outcome === 'blocked');
      assert.ok(stop?.outcome === 'blocked');
      assert.equal(stop.reason, 'profile_changed');
    }
  }
});
test('D04 D05 D09 D10: profile changes refuse before dispatch and invalidate current receipts', async (t) => {
  for (const count of [1, 2]) {
    const { tools, config, executable, profile } = boundTools(t);
    const world = await executionWorld(t, {
      groups: pythonGroups(count),
      externalReports: true,
      profile,
    });
    const input = world.input(allGreen, { tools });
    const completed = await executePlan(input);
    assert.equal(completed.outcome, 'executed');
    assert.equal(completed.verdict, 'passed');
    assert.equal(world.witnessed.length, count);
    const originals = completed.obligations.map((o) => ({
      step: o.step,
      record: o.outcome === 'passed' ? o.attempts.at(-1)!.record! : '',
    }));
    const index = await indexJournals(input.journal, '', input.store, world.world.store);
    assert.ok(index);
    const current = () => currentReceipts(input, input.admission, originals, index);
    for (const file of [config, executable]) {
      const original = readFileSync(file);
      assert.equal(await current(), true);
      writeFileSync(file, 'different bytes');
      assert.notEqual(environmentProfileDigest(toyEnvironment, tools), profile);
      assert.equal(await current(), false);
      assert.deepEqual(await executePlan(world.input(allGreen, { tools })), {
        outcome: 'refused',
        reason: 'profile_mismatch',
      });
      assert.equal(world.witnessed.length, count);
      writeFileSync(file, original);
      assert.equal(environmentProfileDigest(toyEnvironment, tools), profile);
      assert.equal(await current(), true);
    }
    unlinkSync(config);
    assert.throws(() => environmentProfileDigest(toyEnvironment, tools));
    await assert.rejects(current(), { code: 'ENOENT' });
    mkdirSync(config);
    assert.throws(() => environmentProfileDigest(toyEnvironment, tools));
  }
});

test('L01–L03: command and state directory boundaries are independent', () => {
  const stack = (n: number, version = 10) =>
    JSON.stringify({
      schemaVersion: version,
      evidence: {
        stack: {
          adapter: 'command',
          commands: Array.from({ length: n }, (_, i) => ({ ...tool, name: 'run' + i })),
        },
      },
    });
  for (const n of [32, 33, 64]) assert.doesNotThrow(() => parseConfig(stack(n)));
  assert.throws(() => parseConfig(stack(65)), { code: 'invalid_document' });
  assert.throws(() => parseConfig(stack(1, 9)), { code: 'invalid_document' });
  for (const schemaVersion of [9, 10]) {
    const parse = (len: number) =>
      parseConfig(
        JSON.stringify({ schemaVersion, evidence: { verify: { stateDir: 'd'.repeat(len) } } }),
      );
    assert.doesNotThrow(() => parse(32));
    assert.throws(() => parse(33), { code: 'invalid_document' });
  }
});
test('L05: 64 explicit pairs preserve supplied report order', async (t) => {
  const w = setupCase(t, { 'README.md': 'example' });
  const places = numbered(64, '{reports}/unit-', '.xml');
  const answer = await w.start(
    ...places.flatMap((path) => ['--test-command', 'tool --out=' + path, '--test-reports', path]),
  );
  assert.equal(answer.exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    JSON.parse(w.config()).evidence.stack.commands.map(
      (c: { reports: { files: string }[] }) => c.reports[0]?.files,
    ),
    places,
  );
});
test('R18 R21: retained adapters keep configuration bytes when an uncovered sibling appears', async (t) => {
  for (const files of [nodeFiles, pyFiles]) {
    const w = setupCase(t, files);
    const original = await w.start();
    assert.equal(original.exit, 0);
    const before = w.config();
    const extra = { 'ios/Gemfile': '', 'ios/spec/suite_spec.rb': '' };
    commitAll(w.repository, extra);
    const next = await w.start();
    assert.equal(next.stack, original.stack);
    assert.equal(w.config(), before);
    assert.equal(next.notRun.length, 1);
    assert.equal(next.notRun[0].file, 'ios/Gemfile');
    assert.match(w.shown.join('\n'), /ios/u);
  }
  const w = setupCase(t, nodeFiles);
  assert.equal((await w.start()).stack, 'node');
  const config = w.config();
  commitAll(w.repository, {
    'service/go.mod': 'module example\n',
    'service/a_test.go': 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'test_extra.py': '',
  });
  const answer = await w.start();
  assert.equal(answer.stack, 'node', JSON.stringify(answer));
  assert.equal(w.config(), config);
  assert.deepEqual(answer.notCovered, [{ technology: 'Go', folder: 'service' }]);
  assert.deepEqual(
    answer.notRun.map((x: { file: string }) => x.file),
    ['test_extra.py'],
  );
  const shown = w.shown.join('\n');
  assert.match(shown, /service/u);
  assert.doesNotMatch(shown, /temrax init --test-command "python/u);
  assert.match(
    shown,
    /temrax init --test-command "go test\b.*--test-command "node --test-reporter=junit\b.*--test-command "python/u,
  );
});
