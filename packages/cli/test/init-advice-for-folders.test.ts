// What `temrax init` says to somebody who has to do the next step: the printed example works as it is typed
// in the root, and a file that Git would leave out of the setup commit is named. Every project is invented.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { EXIT } from '../src/outcome.ts';
import { inFolder } from '../src/presets/index.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import type { Files } from './support/test-command.ts';

const node = (scripts: object, runner: string): Files => ({
  'web/package.json': JSON.stringify({
    name: 'web',
    scripts,
    devDependencies: { [runner]: '1.0.0' },
  }),
  'web/package-lock.json': '{"lockfileVersion":3}',
  'web/test/sum.test.js': "test('sum', () => {});\n",
});

test('an example for a project in a folder works as it is printed, typed in the root', async (t) => {
  for (const [folder, tool, files] of [
    ['web', 'npx', node({ test: 'jest && echo done' }, 'jest')],
    ['web', 'npx', node({ test: 'node build.js | mocha' }, 'mocha')],
    ['svc', 'go', { 'svc/go.mod': 'module example.org/x\n', 'svc/x.go': 'package x\n' }],
    [
      'my app',
      'dotnet',
      { 'my app/A.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n', 'my app/A.cs': 'class A {}\n' },
    ],
  ] as [string, string, Files][]) {
    const one = project(t, files);
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.refused);
    const example = /--test-command .*?--test-folder (?:"[^"]*"|[\w/-]+)/u.exec(
      answer.message,
    )?.[0];
    assert.ok(example, answer.message);
    const typed = await one.init(...commandWords(example)!);
    assert.equal(typed.exit, EXIT.passed, `${example}: ${typed.answer.message}`);
    const [command] = one.commands();
    assert.deepEqual([command!.cwd, command!.tool], [folder, tool]);
    // A build server that outlives the command keeps the run from ending.
    assert.equal(command!.args!.includes('--disable-build-servers'), tool === 'dotnet');
  }
  // Rust prints its example in double quotes (V1.189).
  const apart = '[workspace]\nmembers = ["../elsewhere"]\n';
  const rust = await project(t, {
    'lib/Cargo.toml': apart,
    'lib/src/lib.rs': '#[test]\nfn x() {}\n',
  });
  assert.match(
    (await rust.init()).answer.message,
    /--test-reports "target\/nextest\/ci\/junit\.xml" --test-folder lib`/u,
  );
  // The same project in the root needs none.
  const root = Object.fromEntries(
    Object.entries(node({ test: 'jest && echo done' }, 'jest')).map(([name, text]) => [
      name.slice(4),
      text,
    ]),
  );
  assert.doesNotMatch((await project(t, root).init()).answer.message, /--test-folder/u);
  // Without an example the folder is named, and a suite that is left out says where it runs.
  const own = await project(t, node({ test: './run.sh jest' }, 'jest')).init();
  assert.match(own.answer.message, /Add --test-folder with "web"/u);
  const goFiles = {
    'svc/go.mod': 'module example.org/x\n',
    'svc/x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
    'svc/test/e2e/y_test.go': 'package e2e\n\nimport "testing"\n\nfunc TestY(t *testing.T) {}\n',
  };
  const left = await project(t, goFiles).init();
  assert.match(JSON.stringify(left.answer.notRun), /--test-reports stdout --test-folder svc/u);
  const printed = left.answer.notRun[0].reason.split('`')[1];
  const fresh = project(t, goFiles);
  const configured = await fresh.init(...commandWords(printed.replace(/^temrax init /u, ''))!);
  assert.equal(configured.exit, EXIT.passed, JSON.stringify(configured.answer));
  assert.deepEqual(
    fresh.commands().map(({ cwd, args }) => [cwd, args?.at(-1)]),
    [
      ['svc', '.'],
      ['svc', './test/e2e/...'],
    ],
  );
  const saved = JSON.parse(readFileSync(join(fresh.folder, 'temrax.config.json'), 'utf8'));
  assert.deepEqual(saved.evidence.stack.environment, [
    'GOPATH',
    'GOMODCACHE',
    'GOCACHE',
    'GOPRIVATE',
    'XDG_CACHE_HOME',
    'APPDATA',
  ]);
});

test('a folder that an example names already counts from the project, whatever its place', () => {
  const go = '--test-command "go test ./..."';
  const pytest = `--test-command "python -m pytest -m 'not live'" --test-reports "{reports}/pytest.xml"`;
  for (const [text, expected] of [
    // Before and after the command, bare and in quotes.
    [
      `${go} --test-reports stdout --test-folder sub`,
      `${go} --test-reports stdout --test-folder web/sub`,
    ],
    [
      `--test-folder sub ${go} --test-reports stdout`,
      `--test-folder web/sub ${go} --test-reports stdout`,
    ],
    [`${pytest} --test-folder sub.`, `${pytest} --test-folder web/sub.`],
    [`${pytest} --test-folder "my app".`, `${pytest} --test-folder "web/my app".`],
    // Without one it stands at the end, before the full stop of the sentence.
    [`Run ${go} --test-reports stdout.`, `Run ${go} --test-reports stdout --test-folder web.`],
    [`${pytest}. Then commit.`, `${pytest} --test-folder web. Then commit.`],
    // Once for all commands, or once for each.
    [`${go} ${go}`, `${go} ${go} --test-folder web`],
    [
      `${go} ${go} --test-folder 'a' --test-folder 'b'`,
      `${go} ${go} --test-folder web/a --test-folder web/b`,
    ],
    // Two examples in one text, and a sentence about the options.
    [
      `For A \`${go}\`, for B \`${pytest}\`.`,
      `For A \`${go} --test-folder web\`, for B \`${pytest} --test-folder web\`.`,
    ],
    [
      'Name it with --test-command and --test-reports.',
      'Name it with --test-command and --test-reports.',
    ],
  ] as const) {
    assert.equal(inFolder(text, 'web'), expected);
    assert.equal(inFolder(text, '.'), text);
  }
  assert.equal(
    inFolder('--test-command "mix test"', 'my app'),
    '--test-command "mix test" --test-folder "my app"',
  );
});

test('an example for a project inside another one names the whole way to it', async (t) => {
  const mix = 'defmodule A.MixProject do\nend\n';
  const manifest = (name: string) =>
    JSON.stringify({ name, scripts: { test: 'jest' }, devDependencies: { jest: '1.0.0' } });
  for (const [folder, files] of [
    ...['api/sub', 'api/my sub', 'my api/sub'].map((folder): [string, Files] => [
      folder,
      {
        [`${folder.split('/')[0]}/mix.exs`]: mix,
        [`${folder}/mix.exs`]: mix,
        [`${folder}/test/a_test.exs`]: 'defmodule ATest do\nend\n',
      },
    ]),
    [
      'app/my sub',
      {
        'app/pubspec.yaml': 'name: app\n',
        'app/my sub/pubspec.yaml': 'name: sub\n',
        'app/my sub/test/sum_test.dart': 'void main() {}\n',
      },
    ],
    [
      'web/my tools',
      {
        'web/package.json': manifest('web'),
        'web/package-lock.json': '{"lockfileVersion":3}',
        'web/sum.test.js': "test('sum', () => {});\n",
        'web/my tools/package.json': manifest('tools'),
        'web/my tools/package-lock.json': '{"lockfileVersion":3}',
        'web/my tools/one.test.js': "test('one', () => {});\n",
      },
    ],
  ] as [string, Files][]) {
    const { exit, answer } = await project(t, files).init();
    // Beside the planned tests of "web" the JavaScript example adds its own.
    const workspace = folder === 'web/my tools';
    assert.equal(exit, workspace ? EXIT.passed : EXIT.refused);
    if (!workspace) {
      const mixed = await project(t, {
        ...files,
        'svc/go.mod': 'module example.org/x\n',
        'svc/x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
      }).init();
      assert.equal(mixed.exit, EXIT.passed);
      const left = mixed.answer.notRun.find((item: { folder: string }) => item.folder === folder);
      assert.match(left.reason, /temrax init --add --test-/u);
      assert.match(left.reason, new RegExp(`--test-folder "?${folder}"?`, 'u'));
    }
    const reason = workspace
      ? answer.notRun.find((left: { folder: string }) => left.folder === folder)?.reason
      : answer.message;
    if (workspace) assert.match(reason, /to include it, run temrax init --add --test-command/u);
    const example = /(?:--add )?(?:--test-[a-z]+ (?:"[^"]*"|'[^']*'|[\w@./-]+) ?)+/u.exec(
      reason ?? '',
    )?.[0];
    assert.ok(example, `${folder}: ${JSON.stringify(answer)}`);
    const fresh = project(t, files);
    const typed = await fresh.init(...commandWords(example)!);
    assert.equal(typed.exit, EXIT.passed, `${example}: ${typed.answer.message}`);
    assert.deepEqual(
      fresh.commands().map(({ cwd }) => cwd),
      workspace ? ['web', folder] : [folder],
    );
  }
});

test('init names every file of the setup that Git ignores, until it is tracked', async (t) => {
  const crate: Files = {
    'Cargo.toml': '[package]\nname = "sum"\nversion = "0.1.0"\nedition = "2021"\n',
    'Cargo.lock': 'version = 4\n',
    'src/lib.rs': '#[test]\nfn sum() {}\n',
  };
  const quiet = project(t, crate);
  assert.equal((await quiet.init()).answer.ignored, undefined);
  assert.doesNotMatch(quiet.shown(), /Git ignores/u);

  const rules = ['# local', '.config/', '.claude/*', '!.claude/settings.json', ''].join('\n');
  const one = project(t, { ...crate, '.gitignore': rules });
  const { exit, answer } = await one.init();
  assert.equal(exit, EXIT.passed);
  const skills = ['temrax-spec', 'temrax-define', 'temrax-ship'];
  const ignored = [
    ...skills.map((name) => `.claude/skills/${name}/SKILL.md`),
    '.config/nextest.toml',
  ];
  assert.deepEqual([...answer.ignored].sort(), [...ignored].sort());
  const said = one.shown();
  assert.match(said, /\.config\/nextest\.toml \("\.config\/" in \.gitignore, line 2\)/u);
  assert.match(
    said,
    /Without \.config\/nextest\.toml the tests cannot run in any other checkout\./u,
  );
  // The printed command settles it, also for a later setup.
  const command = /git (add --force .*)$/mu.exec(said)![1]!;
  assert.deepEqual((await one.init()).answer.ignored.length, ignored.length);
  git(one.folder, command.split(' '));
  assert.equal((await one.init()).answer.ignored, undefined);
  assert.ok(existsSync(join(one.folder, '.config', 'nextest.toml')));
});
