import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reportReader } from '../src/commands/formats/index.ts';
import { judgeReports, STDOUT_REPORT } from '../src/commands/judge.ts';
import { EXIT } from '../src/outcome.ts';
import { command, commandWorld, configuration } from './support/test-command.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/reports/go/${name}.jsonl`, import.meta.url), 'utf8');
const passed = fixture('pass');
const failed = fixture('fail');
const line = (Action: string, Test?: string, Package = 'shop') =>
  JSON.stringify({ Action, Package, Test }) + '\n';
const start = line('start');
const run = line('run', 'TestSum');
const finish = line('pass');

test('every Go module needs its own fresh stream with a pass, even on exit zero', async (t) => {
  const config = configuration(
    ['go-1', 'go-2'].map((name) =>
      command({
        name,
        args: ['tool.mjs', name, '{reports}'],
        format: 'go-json',
        reports: 'stdout',
      }),
    ),
  );
  for (const [stream, reason] of [
    [passed, null],
    [failed, 'red_evidence'],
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

// The streams a module can send that name no result, judged as one command's stdout.
const judged = (stream: string) => {
  const bytes = Buffer.from(stream);
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'go-2',
      refusal: null,
      problems: [],
      exit: 0,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: 'stdout',
      reports: [
        {
          path: STDOUT_REPORT,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    },
    reportReader('go-json')!,
    () => bytes,
  );
};

for (const [what, stream, skipped, problem] of [
  ['an empty stream', '', 0, /is unreadable/u],
  ['a package without a test', start + finish, 0, /^The reports name no test\.$/u],
  [
    'only a skipped test',
    start + run + line('skip', 'TestSum') + finish,
    1,
    /^No test ran: 1 skipped, 0 passed\.$/u,
  ],
] as const)
  test('a Go module proves nothing with ' + what, () => {
    const { problems, ...counts } = judged(stream);
    assert.deepEqual(counts, { passed: 0, failed: [], skipped, flaky: [] });
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, problem);
  });
