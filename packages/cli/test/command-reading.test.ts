import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { teamDiagnostics, watchCommands } from '../src/commands/answer.ts';
import { command, runOnce, suite } from './support/test-command.ts';
import * as formats from '../src/commands/formats/index.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { judgeReports, type ReportIndex } from '../src/commands/judge.ts';

const fixture = (tool: string, name: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', 'reports', tool, name));

const xml = Buffer.from(
  '<testsuite><testcase name="same" file="first.ts"><system-out>passing noise</system-out></testcase>' +
    '<testcase name="same" file="second.ts"><failure>wrong value</failure></testcase>' +
    '<testcase name="same" file="third.ts"><failure/></testcase></testsuite>',
);

function ctestCases(report: string) {
  const reader = formats.reportReader('junit-xml')!;
  const bytes = Buffer.from(report);
  const result = formats.readReport(reader, bytes);
  assert.equal(result.outcome, 'read');
  const plain = formats.readReport(reader, bytes, false);
  assert.equal(plain.outcome, 'read');
  assert.deepEqual(
    result.cases.map(({ outcome }) => outcome),
    plain.cases.map(({ outcome }) => outcome),
  );
  return result.cases;
}

test('CTest gives each failed test its own comparison and leaves other cases alone', () => {
  const cases = ctestCases(fixture('cpp', 'red.xml').toString());
  assert.deepEqual(
    cases.map(({ outcome }) => outcome),
    ['failed', 'failed', 'skipped', 'skipped', 'passed'],
  );
  assert.match(cases[0]!.message!, /total\(3, 4\)\s+Which is: 7\s+12/u);
  assert.match(cases[1]!.message!, /total\(3, 0\)\s+Which is: 3\s+0/u);
  assert.ok(cases.slice(2).every(({ message }) => !message));
});

test('CTest shows the diagnostic after setup output and keeps the crash status', () => {
  const setup = Array.from({ length: 40 }, (_, i) => 'preparing expected delivery ' + i);
  const report = fixture('cpp', 'red.xml')
    .toString()
    .replace('<failure message="Failed"/>', '<failure message="Subprocess aborted"/>')
    .replace(
      /<system-out>[\s\S]*?<\/system-out>/u,
      '<system-out>' +
        [...setup, 'Assertion failed: fee == 50', 'Authorization: Bearer ' + 'z'.repeat(24)].join(
          '\n',
        ) +
        '</system-out>',
    );
  const reason = ctestCases(report)[0]!.message!;
  assert.match(reason, /Subprocess aborted[\s\S]*Assertion failed: fee == 50\n\[withheld\]/u);
  assert.ok(reason.length <= 400);
  assert.equal(
    ctestCases(
      report.replace('<failure message="Subprocess aborted"/>', '<failure>real cause</failure>'),
    )[0]!.message,
    'real cause',
  );
});

test('CTest uses only available output for an empty failure and preserves a real message', () => {
  const report = fixture('cpp', 'red.xml')
    .toString()
    .replace('<failure message="Failed"/>', '<failure/>')
    .replace(/<system-out>[\s\S]*?<\/system-out>/u, '<system-out>Price differs</system-out>');
  assert.equal(ctestCases(report)[0]!.message, 'Price differs');
  assert.equal(
    ctestCases(report.replace('<failure/>', '<failure message="wrong total"/>'))[0]!.message,
    'wrong total',
  );
  const crash = ctestCases(fixture('cpp', 'kinds.xml').toString()).find(
    ({ id }) => id === 'crash crash',
  );
  assert.equal(crash?.message, 'SEGFAULT');
});

function ctestReason(output: string) {
  const report = fixture('cpp', 'red.xml')
    .toString()
    .replace(
      /<system-out>[\s\S]*?<\/system-out>/u,
      () => '<system-out>' + output + '</system-out>',
    );
  return ctestCases(report)[0]!.message;
}

test('CTest withholds the last line only when the reader cuts it short', () => {
  const tail = 'Assertion failed: fee == 50\nBearer ' + 'z'.repeat(3);
  const setup = ' '.repeat(8192 - tail.length - 1) + '\n';
  assert.equal(
    ctestReason(setup + tail + 'z'.repeat(24)),
    'Assertion failed: fee == 50\n[withheld]',
  );
  const last = 'total differs';
  const prefix = ' '.repeat(8192 - last.length - 1) + '\n';
  assert.equal(ctestReason(prefix + last), last);
  assert.equal(ctestReason(prefix + last + '\nmore'), last);
  assert.equal(ctestReason(prefix + last + ' here'), '[withheld]');
  assert.equal(ctestReason(prefix + last + '<![CDATA[ here]]>'), '[withheld]');
});

test('CTest strips written colour codes before checking the diagnostic and the tail', () => {
  const esc = '[NON-XML-CHAR-0x1B]';
  const output = esc + '[32mBearer ' + 'z'.repeat(24) + esc + '[0m';
  assert.equal(ctestReason(output), '[withheld]');
  assert.equal(
    ctestReason(esc + '[31mError: fee' + esc + '[0m\n' + output),
    'Error: fee\n[withheld]',
  );
});

function indexOf(bytes: Uint8Array): ReportIndex {
  return {
    schemaVersion: 1,
    kind: 'command-reports',
    command: 'tests',
    exit: 1,
    process: { runner: 1, parent: 2, command: 3, startedAt: 0, endedAt: 1 },
    expected: 'stdout',
    refusal: null,
    problems: [],
    reports: [
      {
        path: 'result.xml',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ],
  };
}

test('a report copy problem is distinct from a build that wrote no report', () => {
  const judge = (problems: string[]) =>
    judgeReports(
      {
        ...indexOf(xml),
        expected: [{ files: 'result.xml', optional: false, modules: [] }],
        reports: [],
        problems,
      },
      formats.reportReader('junit-xml')!,
      () => assert.fail('no copy to read'),
    );
  for (const problem of [
    'The report "result.xml" cannot be read: too large.',
    '"target" cannot be read, so a report that lies there is missing.',
  ]) {
    assert.deepEqual(judge([problem]), {
      passed: 0,
      failed: [],
      skipped: 0,
      flaky: [],
      problems: [problem],
    });
  }
  assert.deepEqual(judge([]).problems, [
    'The command ended with exit code 1 before writing any test report.',
  ]);
});

test('one read supplies counts and the exact failed occurrence, source and message', () => {
  const reader = formats.reportReader('junit-xml')!;
  let calls = 0;
  const reasons: unknown[] = [];
  const answer = judgeReports(
    indexOf(xml),
    (bytes, sink) => {
      calls++;
      return reader(bytes, sink);
    },
    () => xml,
    (index, id, message, file) => reasons.push([index, id, message, file]),
  );
  assert.equal(calls, 1);
  assert.deepEqual(answer, {
    passed: 1,
    skipped: 0,
    failed: ['same', 'same'],
    flaky: [],
    problems: [],
  });
  assert.deepEqual(reasons, [[0, 'same', 'wrong value', 'second.ts']]);
  const result = formats.readReport(reader, xml);
  assert.equal(result.outcome, 'read');
  assert.deepEqual(
    result.cases.map((c) => [c.outcome, c.file, c.message]),
    [
      ['passed', 'first.ts', undefined],
      ['failed', 'second.ts', 'wrong value'],
      ['failed', 'third.ts', undefined],
    ],
  );
});

test('an unreadable report yields no cases, including a cut tail of a passing XML case', () => {
  const tail = Buffer.from('ECONNREFUSED</system-out></testcase></testsuite>');
  const rejected = formats.readReport(formats.reportReader('junit-xml')!, tail);
  assert.equal(rejected.outcome, 'unreadable');
  assert.ok(rejected.problem.length > 0);
  assert.equal('cases' in rejected, false);
  const late = formats.readReport((_bytes, sink) => {
    sink?.(0, 'discard this');
    throw new UnreadableReport('late refusal');
  }, xml);
  assert.deepEqual(late, { outcome: 'unreadable', problem: 'late refusal' });
});

test('team diagnostics keep names, counts and logs but leave report messages in the local answer', async (t) => {
  const xml = suite(
    '<testcase name="ok"/><testcase name="a"><failure message="expected two"/></testcase>',
  );
  const { reports } = await runOnce(t, command(), {
    'plan.json': JSON.stringify({ exit: 1, print: 'build log', write: { 'target/a.xml': xml } }),
  });
  using watch = watchCommands(
    reports,
    [{ name: 'tests', format: 'junit-xml' }],
    () => undefined,
    () => null,
  );
  const answer = () =>
    watch.answer({ folder: join(reports, 'kept'), passed: new Set() }).commands![0]!;
  const counts = new Map<string, { passed: number; skipped: number }>();
  const logs: string[] = [];
  const team = teamDiagnostics.run(
    { counts, log: (_, bytes) => logs.push(bytes.toString()) },
    answer,
  );
  assert.deepEqual(team.failed, ['a']);
  assert.deepEqual(counts.get('tests'), { passed: 1, skipped: 0 });
  assert.deepEqual(logs, ['build log']);
  assert.equal('reasons' in team, false);
  assert.equal(JSON.stringify(team).includes('expected two'), false);
  assert.deepEqual(answer().reasons, [{ index: 0, name: 'a', reason: 'expected two' }]);
});

test('RSpec keeps an exception on its failed occurrence and publishes none for rejected totals', () => {
  const reader = formats.reportReader('rspec-json')!;
  const bytes = fixture('ruby', 'rspec-runtime-error.json');
  const original = formats.readReport(reader, bytes);
  assert.equal(original.outcome, 'read');
  assert.deepEqual(
    original.cases.filter((entry) => entry.message !== undefined),
    [{ id: 'Billing::Invoice totals a single item', outcome: 'failed', message: 'boom' }],
  );

  const examples = [
    { description: 'same', status: 'passed' },
    { description: 'same', status: 'failed' },
    { description: 'same', status: 'failed', exception: { message: 'second failure' } },
  ];
  const report = (failures: number) =>
    Buffer.from(
      JSON.stringify({
        examples,
        summary: {
          example_count: 3,
          failure_count: failures,
          pending_count: 0,
          errors_outside_of_examples_count: 0,
        },
      }),
    );
  const accepted = report(2);
  const reasons: unknown[] = [];
  const judged = judgeReports(
    indexOf(accepted),
    reader,
    () => accepted,
    (index, name, message) => reasons.push([index, name, message]),
  );
  assert.deepEqual(judged.failed, ['same', 'same']);
  assert.deepEqual(reasons, [[1, 'same', 'second failure']]);
  const rejected = report(1);
  assert.throws(() => reader(rejected, () => assert.fail('rejected message')), UnreadableReport);
  assert.equal(formats.readReport(reader, rejected).outcome, 'unreadable');
});

test('each command format binds messages only to failed cases and never treats retries as failures', () => {
  for (const [format, tool, file] of [
    ['go-json', 'go', 'fail.jsonl'],
    ['trx', 'dotnet', 'failed.trx'],
    ['jest-json', 'javascript', 'jest-red.json'],
  ] as const) {
    const result = formats.readReport(formats.reportReader(format)!, fixture(tool, file));
    assert.equal(result.outcome, 'read', format);
    assert.ok(
      result.cases.some((c) => c.outcome === 'failed' && c.message),
      format,
    );
    assert.ok(result.cases.every((c) => c.outcome === 'failed' || c.message === undefined));
    if (format === 'jest-json')
      assert.ok(result.cases.some((c) => c.outcome === 'failed' && c.file));
  }
  const retry = formats.readReport(
    formats.reportReader('jest-json')!,
    fixture('javascript', 'jest-retry-flaky.json'),
  );
  assert.equal(retry.outcome, 'read');
  assert.ok(retry.cases.some((c) => c.outcome === 'passed' && c.flaky));
  assert.ok(retry.cases.every((c) => c.message === undefined));
});

test('a report exposes only bounded, sanitized failure text and never reuses an earlier result', () => {
  const read = formats.reportReader('junit-xml')!;
  const bytes = Buffer.from(
    '<testsuite><testcase name="x"><failure>\u009b31mwrong\u009b0m\n' +
      'a'.repeat(1800) +
      '</failure></testcase></testsuite>',
  );
  const result = formats.readReport(read, bytes);
  assert.equal(result.outcome, 'read');
  const message = result.cases[0]!.message!;
  assert.equal(message.length, 1000);
  assert.match(message, /^wrong\na+…$/u);
  bytes.fill(0);
  assert.equal(formats.readReport(read, bytes).outcome, 'unreadable');
});

test('a TRX failure belongs to the counted data row and an invalid summary publishes nothing', () => {
  const reader = formats.reportReader('trx')!;
  const report = fixture('dotnet', 'mstest-rows-red.trx');
  const seen: [number, string][] = [];
  const record = (index: number, reason: string) => seen.push([index, reason]);
  const invalid = report.toString('utf8').replace('failed="1"', 'failed="0"');
  assert.throws(() => reader(Buffer.from(invalid), record), UnreadableReport);
  assert.deepEqual(seen, []);
  const cases = reader(report, record);
  assert.deepEqual(cases[2], { id: 'Total (3,4,8)', outcome: 'failed' });
  assert.deepEqual(seen, [[2, 'Assert.AreEqual failed. Expected:<8>. Actual:<7>.']]);
});
