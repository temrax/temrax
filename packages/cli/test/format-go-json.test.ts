import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { goJson } from '../src/commands/formats/go-json.ts';
import { UnreadableReport } from '../src/commands/formats/types.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/go.ts';
import { commandWorld, configuration } from './support/test-command.ts';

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

test('every Go module needs its own fresh stream with a pass, even on exit zero', async (t) => {
  const answer = commands({
    paths: ['a/go.mod', 'a/sum_test.go', 'b/go.mod', 'b/sum_test.go', 'go.work'],
    read: () => null,
  });
  if (typeof answer === 'string') assert.fail(answer);
  const config = configuration(
    answer.commands.map((entry) => ({
      ...entry,
      tool: 'node',
      args: ['tool.mjs', entry.name, '{reports}'],
    })),
    [...answer.environment],
  );
  const skipped = start + run + line('skip', 'TestSum') + finish;
  for (const [stream, reason] of [
    [passed, null],
    [failed, 'red_evidence'],
    ['', 'no_results'],
    [start + finish, 'no_results'],
    [skipped, 'no_results'],
  ] as const) {
    const world = commandWorld(
      t,
      {
        'go-1': JSON.stringify({ print: passed }),
        'go-2': JSON.stringify({ print: stream }),
      },
      config,
    );
    const result = await world.verify({ GOFLAGS: '-run=^$', GOPROXY: 'unused' });
    assert.equal(
      result.exit,
      reason === null ? EXIT.passed : EXIT.domainBlocked,
      JSON.stringify(result.line),
    );
    assert.equal(result.line.reason, reason);
    if (reason === null) assert.match(result.line.green, /^[0-9a-f]{64}$/u);
    else assert.equal(result.line.green, null);
  }
});
