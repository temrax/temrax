import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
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
