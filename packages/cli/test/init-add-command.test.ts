// `temrax init --add` extends what setup planned or has saved. Nothing that ran before goes. Every project is invented.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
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

test('the line of a notice, typed as printed, adds its suite and keeps the others', async (t) => {
  const jest = (name: string, script: string): Files => ({
    [`${name}/package.json`]: JSON.stringify({
      name,
      scripts: { test: script },
      devDependencies: { jest: '1.0.0' },
    }),
    [`${name}/package-lock.json`]: '{"lockfileVersion":3}',
    [`${name}/sum.test.js`]: "test('sum', () => {});\n",
  });
  const dart: Files = {
    'app/pubspec.yaml': 'name: app\n',
    'app/test/sum_test.dart': 'void main() {}\n',
  };
  const tagged: Files = {
    'svc/test/e2e/y_test.go': 'package e2e\n\nimport "testing"\n\nfunc TestY(t *testing.T) {}\n',
  };
  for (const [folder, files] of [
    ['api', { ...go, ...mix }],
    ['app', { ...go, ...dart }],
    ['ui', { ...go, ...jest('web', 'jest'), ...jest('ui', 'jest && echo done') }],
    ['svc', { ...go, ...tagged }],
    ['scripts', { ...go, 'scripts/test_sum.py': 'def test_sum():\n    assert 1 == 1\n' }],
  ] as [string, Files][]) {
    const one = project(t, files);
    const { answer } = await one.init();
    const before = one.commands();
    const { reason } = answer.notRun[0];
    const printed =
      /temrax init ((?:--add|(?:--test-[a-z]+ (?:"[^"]*"|[\w/-]+(?:\.\w+)*))| )+)/u.exec(
        reason,
      )?.[1];
    assert.match(printed ?? '', /^--add /u, reason);
    const typed = await one.init(...commandWords(printed!.trim())!);
    assert.equal(typed.exit, EXIT.passed, `${printed}: ${typed.answer.message}`);
    const after = one.commands();
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.length, before.length + 1, reason);
    assert.equal(after.at(-1)!.cwd, folder);
    assert.deepEqual(typed.answer.notRun ?? [], [], folder);
  }
  // A root with the Node adapter has no list, so its notice still asks for every suite.
  const root = await project(t, { ...node, ...jest('ui', 'jest') }).init();
  assert.match(root.answer.notRun[0].reason, /for every suite in one setup/u);
  assert.doesNotMatch(root.answer.notRun[0].reason, /--add/u);
});

test('another report of a command that is there is refused, and only a true repeat changes nothing', async (t) => {
  const one = project(t, { 'pair.cjs': '// writes two reports\n' });
  const named = (report: string, ...more: string[]) => [
    ...['--test-command', 'node pair.cjs', '--test-reports', report],
    ...more,
  ];
  assert.equal((await one.init(...named('unit.xml'))).exit, EXIT.passed);
  const before = one.commands();
  for (const other of [
    named('integration.xml'),
    named('unit.xml', '--test-format', 'jest-json'),
    named('stdout', '--test-format', 'exit-code'),
  ]) {
    const { exit, answer } = await one.init('--add', ...other);
    assert.equal(exit, EXIT.refused, JSON.stringify(answer));
    assert.match(answer.message, /already runs this command as "node".*another report or format/u);
    assert.deepEqual(one.commands(), before);
  }
  const repeat = await one.init('--add', ...named('unit.xml'));
  assert.equal(repeat.exit, EXIT.passed);
  assert.deepEqual(repeat.answer.changed, []);
});

test('the notices fit the finished plan, also for two technologies in one folder', async (t) => {
  const web: Files = {
    'web/package.json': '{"name":"web","scripts":{"test":"node --test"}}',
    'web/package-lock.json': '{"lockfileVersion":3}',
    'web/sum.test.js': "test('sum', () => {});\n",
  };
  const at = (folder: string, files: Files): Files =>
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [
        folder === '.' ? name : `${folder}/${name}`,
        text,
      ]),
    );
  const elixir: Files = {
    'mix.exs': 'defmodule A.MixProject do\nend\n',
    'test/a_test.exs': 'defmodule ATest do\nend\n',
  };
  const dart: Files = { 'pubspec.yaml': 'name: app\n', 'test/sum_test.dart': 'void main() {}\n' };
  for (const [first, second] of [
    ['.', '.'],
    ['my api', 'app'],
  ] as const) {
    const files = { ...web, ...at(first, elixir), ...at(second, dart) };
    const lines = Object.fromEntries(
      (await project(t, files).init()).answer.notRun.map(
        (left: { technology: string; reason: string }) => [
          left.technology,
          commandWords(/temrax init (--add [^`]+)/u.exec(left.reason)![1]!)!,
        ],
      ),
    );
    const one = project(t, files);
    const names = (answer: { notRun?: { technology: string }[] }) =>
      (answer.notRun ?? []).map(({ technology }) => technology);
    for (const [technology, left] of [
      ['Elixir', ['Dart or Flutter']],
      ['Dart or Flutter', []],
      ['Elixir', []],
      ['Dart or Flutter', []],
    ] as [string, string[]][]) {
      const { exit, answer } = await one.init(...lines[technology]!);
      assert.equal(exit, EXIT.passed, JSON.stringify(answer));
      assert.deepEqual(names(answer), left, technology);
    }
    assert.deepEqual(
      one.commands().map(({ tool }) => tool),
      ['npm', 'mix', 'dart'],
    );
    // The owner's own options for the same program count as well.
    const edited = lines['Elixir']!.map((word: string) =>
      word === 'mix test' ? 'mix test --cover' : word,
    );
    assert.deepEqual(names((await project(t, files).init(...edited)).answer), ['Dart or Flutter']);
  }
});
