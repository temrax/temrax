// `temrax init --add` extends what setup planned or has saved. Nothing that ran before goes. Every project is invented.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { project } from './support/init-project.ts';
import type { Files } from './support/test-command.ts';

const go: Files = {
  'svc/go.mod': 'module example.org/x\n',
  'svc/x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
};
const mix: Files = {
  'api/mix.exs': 'defmodule A.MixProject do\nend\n',
  'api/test/a_test.exs': 'defmodule ATest do\nend\n',
};
const node: Files = {
  'package.json': '{"scripts":{"test":"node --test"}}',
  'package-lock.json': '{"lockfileVersion":3}',
  'sum.test.js': "test('sum', () => {});\n",
};
const line = [
  ...['--test-command', 'mix test', '--test-reports', '_build/test/**/test-junit-report.xml'],
  ...['--test-environment', 'MIX_HOME', '--test-folder', 'api'],
];

test('an added command stands behind the planned ones, before and after the first setup', async (t) => {
  const first = project(t, { ...go, ...mix });
  assert.equal((await first.init()).exit, EXIT.passed);
  const file = join(first.folder, 'temrax.config.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const [planned] = saved.evidence.stack.commands;
  // Another setting of the owner stays, also while the file is not committed.
  writeFileSync(file, JSON.stringify({ ...saved, review: { rounds: 1 } }, null, 2) + '\n');
  const added = await first.init('--add', ...line);
  assert.equal(added.exit, EXIT.passed, JSON.stringify(added.answer));
  assert.deepEqual(added.answer.changed, ['temrax.config.json']);
  assert.deepEqual(added.answer.notRun ?? [], []);
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(after.review, { rounds: 1 });
  assert.deepEqual(after.evidence.stack.commands[0], planned);
  assert.deepEqual(
    first.commands().map(({ name, cwd }) => [name, cwd]),
    [
      [planned.name, 'svc'],
      ['mix', 'api'],
    ],
  );
  assert.deepEqual(after.evidence.stack.environment, [
    ...saved.evidence.stack.environment,
    'MIX_HOME',
  ]);

  const fresh = project(t, { ...go, ...mix });
  assert.equal((await fresh.init('--add', ...line)).exit, EXIT.passed);
  assert.deepEqual(fresh.commands(), first.commands());

  // The same line once more changes nothing, a second command of the same tool gets its own name.
  const text = readFileSync(file, 'utf8');
  assert.deepEqual((await first.init('--add', ...line)).answer.changed, []);
  assert.equal(readFileSync(file, 'utf8'), text);
  const other = line.map((word) => (word === 'mix test' ? 'mix test --only slow' : word));
  assert.equal((await first.init('--add', ...other)).exit, EXIT.passed);
  assert.equal(new Set(first.commands().map(({ name }) => name)).size, 3);

  // Without the switch a named command still replaces the setup, and a saved one still refuses it.
  const alone = project(t, { ...go, ...mix });
  await alone.init(...line);
  assert.deepEqual(
    alone.commands().map(({ cwd }) => cwd),
    ['api'],
  );
  assert.equal((await first.init(...line)).answer.refusal, 'init_conflict');
});

test('a setup without a command list is left as it is', async (t) => {
  const one = project(t, { ...node, ...mix });
  const early = await one.init('--add', ...line);
  assert.equal(early.exit, EXIT.refused);
  assert.match(early.answer.message, /without a list of test commands.*Name every suite/u);
  await one.init();
  const file = join(one.folder, 'temrax.config.json');
  const text = readFileSync(file, 'utf8');
  const late = await one.init('--add', ...line);
  assert.equal(late.answer.refusal, 'init_conflict');
  assert.match(late.answer.message, /no list of test commands that --add can extend/u);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal((await one.init('--add')).answer.refusal, 'missing_option');
});
