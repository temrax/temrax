import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reportReader } from '../src/commands/formats/index.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { judgeReports, STDOUT_REPORT } from '../src/commands/judge.ts';
import { EXIT } from '../src/outcome.ts';
import { command, commandWorld, configuration, runOnce } from './support/test-command.ts';

const goJson = reportReader('go-json')!;

// Go 1.27.5, go test -json -count=1. TestSum/adds runs in parallel and
// compares 2 + 2 with 4 (pass) or 3 (fail). TestSum/pending always skips.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/go/${name}.jsonl`, import.meta.url), 'utf8');
const read = (text: string) => goJson(Buffer.from(text));
const passed = fixture('pass');
const failed = fixture('fail');
const line = (Action: string, Test?: string, Package = 'shop') =>
  JSON.stringify({ Action, Package, Test }) + '\n';
const start = line('start');
const run = line('run', 'TestSum');
const done = line('pass', 'TestSum');
const finish = line('pass');
const fresh = start + run + done + finish;

const attr = line('attr', 'TestSum');
const output = (Output: string) =>
  JSON.stringify({ Action: 'output', Package: 'shop', Test: 'TestSum', Output }) + '\n';
const stock = '{"Action":"attr","Package":"shop","Test":"TestSum","Key":"stock","Value":"2"}\n';

test('Go attributes leave the running test and its result unchanged', () => {
  // Go omits Key and Value when they are empty and echoes attributes as output.
  const prefix = start + run + stock + output('=== ATTR  TestSum stock 2\n') + attr;
  assert.deepEqual(read(prefix + done + finish), [{ id: 'shop/TestSum', outcome: 'passed' }]);
  assert.deepEqual(read(prefix + line('skip', 'TestSum') + finish), [
    { id: 'shop/TestSum', outcome: 'skipped' },
  ]);
  const failed = prefix + output('wrong total\n') + line('fail', 'TestSum') + line('fail');
  const messages: string[] = [];
  assert.deepEqual(
    goJson(Buffer.from(failed), (_, message) => messages.push(message)),
    [{ id: 'shop/TestSum', outcome: 'failed' }],
  );
  assert.deepEqual(messages, ['wrong total']);
});

test('a split Go attribute echo consumes no failure space and a lookalike stays visible', () => {
  const value = 'x'.repeat(1500);
  const echo = '=== ATTR  TestSum stock ' + value + '\n';
  const split =
    stock.replace('"2"', JSON.stringify(value)) +
    output(echo.slice(0, 1024)) +
    output(echo.slice(1024));
  const message = '=== ATTR  TestSum wrong total';
  const failed =
    start +
    run +
    split.repeat(18) +
    output(message + '\n') +
    line('fail', 'TestSum') +
    line('fail');
  const messages: string[] = [];
  goJson(Buffer.from(failed), (_, text) => messages.push(text));
  assert.deepEqual(messages, [message]);
});

test('Go attributes require a running test and cannot replace its result or mask unknown actions', () => {
  const pause = line('pause', 'TestSum');
  const resume = line('cont', 'TestSum');
  for (const input of [
    start + stock + run + done + finish,
    start + run + line('attr') + done + finish,
    start + run + line('attr', 'Other') + done + finish,
    start + run + pause + stock + resume + done + finish,
    start + run + stock + finish,
    start + run + done + stock + finish,
    start + run + stock + line('unknown', 'TestSum') + done + finish,
    start + run + stock.replace('"stock"', 'true') + done + finish,
    start + run + stock.replace('"2"', '2') + done + finish,
  ])
    assert.throws(() => read(input), UnreadableReport, input);
});

// Go 1.27.5 with -trimpath. sum has TestAdd, TestTable and its two
// parallel children, plus a skip. tax has TestAdd and TestRound. Neither
// the empty test file nor the package without test files adds a case.
const green = fixture('green');
const red = fixture('red');
const cached = fixture('cached');
const events = (pkg: string, input = green) =>
  input.split('\n').filter((row) => row.includes(`"Package":"example.com/store/${pkg}"`));
const stream = (rows: string[]) => rows.join('\n') + '\n';

function judge(input: string | Buffer) {
  const bytes = Buffer.from(input);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'go',
      refusal: null,
      problems: [],
      exit: 0,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: 'stdout',
      reports: [{ path: STDOUT_REPORT, size: bytes.length, sha256 }],
    },
    goJson,
    () => bytes,
  );
}

test('recorded Go packages give the same seven results in either interleaving', () => {
  const tax = events('tax');
  const sum = events('sum');
  const alternating = sum
    .flatMap((row, i) => [row, ...tax.slice(i, i + 1)])
    .concat(tax.slice(sum.length));
  for (const input of [green, stream([...events('empty'), ...alternating, ...events('doc')])]) {
    assert.deepEqual(judge(input), { passed: 6, skipped: 1, failed: [], flaky: [], problems: [] });
    assert.deepEqual(
      read(input)
        .map((item) => item.id)
        .filter((id) => id.endsWith('/TestAdd'))
        .sort(),
      ['example.com/store/sum/TestAdd', 'example.com/store/tax/TestAdd'],
    );
  }
  for (const pkg of ['empty', 'doc']) {
    const result = judge(stream(events(pkg)));
    assert.equal(result.passed, 0);
    assert.deepEqual(result.failed, []);
    assert.ok(result.problems.length > 0);
  }
});

test('a good Go package cannot hide a failed test, build, panic, timeout or package failure', () => {
  assert.ok(judge(red).failed.some((id) => id.includes('TestRound')));
  for (const failure of [
    start + run + done + line('fail'),
    fixture('build'),
    fixture('panic'),
    fixture('timeout'),
  ]) {
    const result = judge(stream(events('sum')) + failure);
    assert.ok(result.failed.length > 0 || result.problems.length > 0);
  }
});

test('a truncated, malformed, contradictory or cached stream cannot prove a fresh pass', () => {
  const rows = green.trimEnd().split('\n');
  const incomplete = stream(rows.slice(0, -1));
  const insertFailure = (pkg: string, name?: string) => {
    const path = 'example.com/store/' + pkg;
    const index = rows.findIndex((row) => {
      const event = JSON.parse(row);
      return event.Action === 'pass' && event.Package === path && event.Test === name;
    });
    assert.ok(index >= 0);
    return stream(rows.toSpliced(index, 0, line('fail', name, path).trimEnd()));
  };
  for (const input of [
    green.slice(0, -5),
    incomplete,
    '',
    green.replace('\n', '\ninvalid\n'),
    green + '42\n',
    Buffer.concat([Buffer.from(green), Buffer.from([0xff, 10])]),
    insertFailure('sum', 'TestAdd'),
    insertFailure('tax'),
    cached,
    stream(events('sum')) + stream(events('tax', cached)),
  ]) {
    assert.throws(() => goJson(Buffer.from(input)), UnreadableReport);
    const result = judge(input);
    assert.equal(result.passed, 0);
    assert.deepEqual(result.failed, []);
    assert.ok(result.problems.length > 0);
  }
});

test('Go reports reach the command adapter on stdout even when the tool always exits zero', async (t) => {
  const own = command({ format: 'go-json', reports: 'stdout' });
  const evidence = async (print: string) => {
    const result = await runOnce(t, own, { 'plan.json': JSON.stringify({ print }) });
    assert.equal(result.exit, 0);
    return result.evidence;
  };
  assert.deepEqual(await evidence(green), { total: 7, passed: 6, failed: 0, skipped: 1 });
  assert.ok((await evidence(red)).failed >= 1);
  assert.equal(await evidence(cached), 'tool_failed');
});

test('private-looking log text cannot hide a named Go failure or change a pass', async (t) => {
  const log = 'Bearer ' + 'x'.repeat(20);
  const output = JSON.stringify({
    Action: 'output',
    Package: 'shop',
    Test: 'TestSum',
    Output: 'log: "Action": "pass" ' + log + '\n',
  });
  const prefix = start + run + output + '\n';
  const own = configuration([command({ format: 'go-json', reports: 'stdout' })]);
  for (const failed of [true, false]) {
    const print = prefix + (failed ? line('fail', 'TestSum') + line('fail') : done + finish);
    const result = await commandWorld(t, { 'plan.json': JSON.stringify({ print }) }, own).verify();
    assert.equal(result.exit, failed ? EXIT.domainBlocked : EXIT.passed);
    assert.equal(result.line.reason, failed ? 'red_evidence' : null);
    assert.deepEqual(result.line.commands[0].failed, failed ? ['shop/TestSum'] : []);
    assert.deepEqual(result.line.commands[0].problems, []);
    assert.ok(!JSON.stringify(result.line).includes(log));
  }
  assert.throws(
    () => read(start + line('run', log) + line('pass', log) + finish),
    UnreadableReport,
  );
  assert.throws(
    () =>
      read(
        prefix +
          '{"Action":"fail","Act\\u0069on":"pass","Package":"shop","Test":"TestSum"}\n' +
          finish,
      ),
    UnreadableReport,
  );
});

test('the same complete Go package is red if the process stops between packages', async (t) => {
  const print = stream(events('sum'));
  const own = configuration([command({ format: 'go-json', reports: 'stdout' })]);
  for (const exit of [1, 137, 0]) {
    const plan = { 'plan.json': JSON.stringify({ print, exit }) };
    const result = await commandWorld(t, plan, own).verify();
    assert.equal(result.line.commands[0].exit, exit);
    assert.deepEqual(result.line.commands[0].problems, []);
    assert.deepEqual(result.line.commands[0].failed, []);
    assert.equal(result.exit, exit === 0 ? EXIT.passed : EXIT.domainBlocked);
    assert.equal(result.line.reason, exit === 0 ? null : 'red_evidence');
    if (exit === 0) assert.match(result.line.green, /^[0-9a-f]{64}$/u);
    else assert.equal(result.line.green, null);
  }
});

test('Go counts each subtest and the parent once, including a parallel failure', () => {
  for (const [stream, outcome] of [
    [passed, 'passed'],
    [failed, 'failed'],
  ] as const) {
    assert.deepEqual(read(stream), [
      { id: 'example.com/shop/TestSum/pending', outcome: 'skipped' },
      { id: 'example.com/shop/TestSum/adds', outcome },
      { id: 'example.com/shop/TestSum', outcome },
    ]);
  }
});

test('interleaved packages with identical test names keep separate results', () => {
  const second = (action: string, name?: string) => line(action, name, 'tax');
  const stream =
    start +
    second('start') +
    run +
    second('run', 'TestSum') +
    second('skip', 'TestSum') +
    done +
    finish +
    second('pass');
  assert.deepEqual(read(stream.replaceAll('\n', '\r\n')), [
    { id: 'tax/TestSum', outcome: 'skipped' },
    { id: 'shop/TestSum', outcome: 'passed' },
  ]);
  assert.deepEqual(read(start + run + done + run + done + finish), [
    ...read(fresh),
    ...read(fresh),
  ]);
});

test('package summaries and printed output alone prove no test ran', () => {
  for (const stream of [
    start + line('skip'),
    start + finish,
    start + '{"Action":"output","Package":"shop","Output":"--- PASS: TestSum"}\n' + finish,
  ])
    assert.deepEqual(read(stream), []);
});

test('a build error, interrupted test or package failure survives a passing sibling', () => {
  const build = '{"ImportPath":"shop","Action":"build-fail"}\n';
  for (const tail of [
    build,
    build + start + '{"Action":"fail","Package":"shop","FailedBuild":"shop"}\n',
    start + run + line('fail'),
    start + run + done + line('fail'),
    start + run + line('fail', 'TestSum') + finish,
  ]) {
    const failures = read(passed + tail).filter((entry) => entry.outcome === 'failed');
    assert.equal(failures.length, 1);
  }
});

test('a cached package invalidates the stream even when every test has a timestamp', () => {
  const cached = passed.replace(/\d+\.\d+s\\n/u, '(cached)\\n');
  assert.throws(() => read(cached), /cached/u);
  assert.equal(read(passed.replace('later', '(cached)')).length, 3);
});

test('a passing package cannot hide a truncated, malformed or contradictory event', () => {
  const pause = line('pause', 'TestSum');
  for (const tail of [
    start,
    start + run + finish,
    start + done + finish,
    start + run + run + done + finish,
    start + run + done + done + finish,
    start + run + pause + done + finish,
    start + run + line('cont', 'TestSum') + done + finish,
    start + run + done + line('skip'),
    start + line('unknown') + finish,
    start + start + finish,
    fresh + finish,
    fresh.slice(0, -1),
    start + '{"Action":"fail","Action":"pass","Package":"shop"}\n',
    start + '{"Action":"pass","Package":"shop","FailedBuild":"broken"}\n',
    start + '{"Action":"output","Package":"shop"}\n' + finish,
    '{"Action":"build-fail"}\n',
    '{"Action":"start"}\n',
    'null\n',
    '[]\n',
    'not JSON\n',
    '\n',
  ])
    assert.throws(() => read(passed + tail), UnreadableReport, tail);
  assert.throws(() => goJson(Buffer.from([0xff, 10])), UnreadableReport);
});
