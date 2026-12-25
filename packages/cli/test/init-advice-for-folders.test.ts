// What `temrax init` says to somebody who has to do the next step: the printed example works as it is typed
// in the root, and a file that Git would leave out of the setup commit is named. Every project is invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const shown: string[] = [];
  const terminal = () => ({ show: (text: string) => shown.push(text), ask: async () => '' });
  return {
    folder,
    shown: () => shown.splice(0).join('\n'),
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], { ...host, terminal });
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    commands: () =>
      evidenceSettings(
        resolveConfig({ project: readFileSync(join(folder, 'temrax.config.json'), 'utf8') }),
      ).stack.commands ?? [],
  };
}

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
  // Rust prints its example in other quotes.
  const apart = '[workspace]\nmembers = ["../elsewhere"]\n';
  const rust = await project(t, {
    'lib/Cargo.toml': apart,
    'lib/src/lib.rs': '#[test]\nfn x() {}\n',
  });
  assert.match((await rust.init()).answer.message, /--test-reports '[^']*' --test-folder lib`/u);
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
  const left = await project(t, {
    'svc/go.mod': 'module example.org/x\n',
    'svc/x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
    'svc/test/e2e/y_test.go': 'package e2e\n\nimport "testing"\n\nfunc TestY(t *testing.T) {}\n',
  }).init();
  assert.match(JSON.stringify(left.answer.notRun), /--test-reports stdout --test-folder svc/u);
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
