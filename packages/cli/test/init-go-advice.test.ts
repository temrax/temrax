import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { commands } from '../src/presets/go.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const source = 'package demo\nimport "testing"\nfunc TestDemo(t *testing.T) {}\n';

test('following the Go suite advice keeps unit tests in this and later modules', async (t) => {
  const files = {
    'go.mod': 'module example.com/demo\n',
    'unit/main_test.go': source,
    'e2e/main_test.go': source,
    'more tools/go.mod': 'module example.com/tools\n',
    'more tools/main_test.go': source,
  };
  const { root, host, lines } = makeHost(t);
  const repo = makeRepository(root, files);
  const advice = commands({
    paths: Object.keys(files).sort(),
    read: (name) => files[name as keyof typeof files] ?? null,
  });
  if (typeof advice === 'string') assert.fail(advice);
  const options = advice.notRun![0]!.reason.split('`')[1]!;
  const argv = [...options.matchAll(/"([^"]+)"|(\S+)/gu)].map((word) => word[1] ?? word[2]!);
  assert.equal(await run(['init', '--repository', repo, ...argv], host), 0, lines.at(-1));
  const saved = JSON.parse(readFileSync(join(repo, 'temrax.config.json'), 'utf8')).evidence.stack;
  assert.deepEqual(
    saved.commands.map(({ args }: { args: string[] }) => args),
    [
      ['test', '-json', './e2e/...'],
      ['test', '-json', '-count=1', '-run=.', '-skip=', '-short=false', './unit/...'],
      [
        '-C',
        'more tools',
        'test',
        '-json',
        '-count=1',
        '-run=.',
        '-skip=',
        '-short=false',
        './...',
      ],
    ],
  );
  for (const command of saved.commands) {
    assert.equal(command.tool, 'go');
    assert.equal(command.format, 'go-json');
    assert.equal(command.reports, 'stdout');
  }
  assert.deepEqual(saved.environment, advice.environment);
});

test('Go does not offer an incomplete command list if another module cannot be quoted', () => {
  const answer = commands({
    paths: [
      'e2e/main_test.go',
      'go.mod',
      'tools$extra/go.mod',
      'tools$extra/main_test.go',
      'unit/main_test.go',
    ],
    read: () => source,
  });
  if (typeof answer === 'string') assert.fail(answer);
  const reason = answer.notRun![0]!.reason;
  assert.match(reason, /e2e.*all/iu);
  assert.doesNotMatch(reason, /--test-command/u);
});
