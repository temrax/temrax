// V1.466: a printed setup command replaces the whole setup. Each case follows the printed line, if
// there is one, and compares the tests that ran or were found before with those that run afterwards.
import assert from 'node:assert/strict';
import test from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { wholeSuiteAdvice, withoutReadyLines } from '../src/presets/whole-suite.ts';
import { suiteProblem } from '../src/suite-problem.ts';
import { project } from './support/init-project.ts';
import { commitAll, type Files } from './support/test-command.ts';

const script = (test: string) => JSON.stringify({ scripts: { test } });
const node: Files = {
  'package.json': script('node --test'),
  'cart.test.js': 'require("node:test")("cart", () => {});\n',
};
const bazel: Files = {
  'MODULE.bazel': 'module(name = "shop")\n',
  'billing/BUILD': 'py_test(\n    name = "billing_test",\n)\n',
};
const elixir = (folder = ''): Files => ({
  [`${folder}mix.exs`]: 'defmodule Shop.MixProject do\nend\n',
  [`${folder}test/shop_test.exs`]: 'defmodule ShopTest do\nend\n',
});
const dotnet = (...names: string[]): Files => ({
  'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
  'Directory.Build.targets': '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
  ...Object.fromEntries(
    names.flatMap((name) => [
      [
        `test/${name}/${name}.csproj`,
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
      ],
      [`test/${name}/UnitTests.cs`, 'public class UnitTests { [Fact] public void Passes() {} }\n'],
    ]),
  ),
});
const dart: Files = {
  'pubspec.yaml': 'name: shop\n',
  'test/shop_test.dart': 'void main() {}\n',
};
const go: Files = {
  'go.mod': 'module example.org/x\n',
  'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
};
const poetry: Files = {
  'pyproject.toml': '[tool.poetry]\nname = "shop"\n',
  'poetry.lock': '',
  'tests/test_sum.py':
    'import unittest\nclass Sum(unittest.TestCase):\n  def test_sum(self): pass\n',
};

const scala = (build: string): Files => ({
  'build.sbt': build,
  'billing/src/test/scala/BillSuite.scala': 'class BillSuite\n',
  'tax/src/test/scala/VatSuite.scala': 'class VatSuite\n',
});
const vstest = (...names: string[]): Files =>
  Object.fromEntries(
    names.flatMap((name) => [
      [
        `${name}/${name}.csproj`,
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>true</IsTestProject><TargetFramework>$([System.String]::Copy(\'net8.0\'))</TargetFramework></PropertyGroup></Project>\n',
      ],
      [`${name}/CalcTests.cs`, 'public class CalcTests {}\n'],
    ]),
  );

// Written by hand: what each project holds, and the one line that runs all of it, if it is simple.
const places: readonly {
  readonly name: string;
  readonly files: Files;
  readonly line?: string;
}[] = [
  // Exactly one suite, and a command that runs the whole project by its nature.
  {
    name: 'Bazel alone',
    files: bazel,
    line: '--test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"',
  },
  {
    name: 'Elixir alone',
    files: elixir(),
    line: '--test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME',
  },
  {
    name: 'Dart alone',
    files: dart,
    line: '--test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment DART_SDK',
  },
  // Each of these printed a line that left something out.
  { name: 'Bazel beside Node (542a)', files: { ...node, ...bazel } },
  { name: '.NET with two projects (810)', files: dotnet('Core.Tests', 'Billing.Tests') },
  {
    name: 'Node with a coverage threshold (803b)',
    files: {
      ...node,
      'package.json': script(
        "node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-exclude='**/*.test.*' --test-reporter=./own.mjs",
      ),
    },
  },
  {
    name: 'Node with its own reporter beside a second test script',
    files: {
      ...node,
      'package.json': JSON.stringify({
        scripts: {
          test: 'node --test --test-reporter=./own.mjs cart.test.js',
          'test:integration': 'node --test integration/session.test.js',
        },
      }),
      'integration/session.test.js': 'require("node:test")("session", () => {});\n',
    },
  },
  {
    name: 'sbt with its own test task over two modules (553)',
    files: scala(
      'lazy val root = (project in file(".")).aggregate(billing, tax)\nTest / test / aggregate := false\nTest / test := (tax / Test / test).value\n',
    ),
  },
  { name: '.NET with VSTest and two projects (570a)', files: vstest('Calc.Tests', 'Web.Tests') },
  {
    name: 'Python with two tox environments (687d)',
    files: {
      'requirements.txt': 'django\npytest\npytest-django\n',
      'demo_settings.py': '',
      'unit/test_fast.py': 'def test_fast(): pass\n',
      'integration/test_slow.py': 'def test_slow(): assert False\n',
      'tox.ini':
        '[tox]\nenvlist = unit,integration\n[testenv:unit]\ncommands = pytest --ds=demo_settings --ignore=integration\n[testenv:integration]\ncommands = pytest --ds=demo_settings --ignore=unit\n',
    },
  },
  {
    name: 'CMake with a test option and an unknown folder (639)',
    files: {
      'CMakeLists.txt':
        'cmake_minimum_required(VERSION 3.21)\nproject(shop CXX)\nenable_testing()\noption(BUILD_TESTS "Run tests" OFF)\nadd_executable(shop_test shop_test.cpp)\nadd_subdirectory(${WIDGET_ROOT} widgets)\nif(BUILD_TESTS)\n  add_test(NAME shop COMMAND shop_test)\nendif()\n',
      'shop_test.cpp': 'int main() { return 1; }\n',
    },
  },
  {
    name: 'RSpec outside spec/ (687e)',
    files: {
      Gemfile: "gem 'rspec'\n",
      'Gemfile.lock': 'GEM\n  specs:\n    rspec (3.13.0)\n',
      'spec/one_spec.rb': 'RSpec.describe("one") { it("runs") {} }\n',
      'other/two_spec.rb': 'RSpec.describe("two") { it("runs") {} }\n',
    },
  },
  {
    name: 'Rust in two projects outside the workspace',
    files: {
      'Cargo.toml': '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n',
      'src/lib.rs': '',
      ...Object.fromEntries(
        ['tools', 'web'].flatMap((folder) => [
          [`${folder}/Cargo.toml`, '[package]\nname = "y"\nversion = "0.1.0"\nedition = "2021"\n'],
          [`${folder}/src/lib.rs`, '#[test]\nfn one() {}\n'],
        ]),
      ),
    },
  },
  { name: 'Elixir beside Node', files: { ...node, ...elixir() } },
  { name: 'Elixir in two folders', files: { ...elixir('a/'), ...elixir('b/') } },
  { name: 'Elixir beside Bazel', files: { ...bazel, ...elixir() } },
  {
    name: 'Elixir beside a type check that Temrax runs',
    files: { 'package.json': '{}', 'tsconfig.json': '{}', ...elixir() },
  },
  {
    name: 'Dart with device tests',
    files: { ...dart, 'integration_test/app_test.dart': 'void main() {}\n' },
  },
  { name: 'Python without pytest', files: poetry },
  {
    name: 'a unit script beside a type check and browser tests',
    files: {
      'package.json': JSON.stringify({
        scripts: {
          test: 'npm run types && npm run test:unit && node scripts/e2e.js',
          types: 'tsc --noEmit',
          'test:unit': 'vitest run',
        },
        devDependencies: { vitest: '3.0.0' },
      }),
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'cart.test.js': '',
    },
  },
  {
    name: 'Python tests without a project file beside Go',
    files: { ...go, 'scripts/test_helper.py': 'def test_helper(): pass\n' },
  },
  {
    name: 'a Python test and a test script without a project',
    files: { 'check/test_sum.py': 'def test_sum(): pass\n', 'test.sh': '#!/bin/sh\n' },
  },
];

const ready = /--test-command \\?["']/u;
const together = /one command that runs all suites and checks together/iu;

for (const { name, files, line } of places)
  test(`V1.466: ${name} ${line ? 'keeps its ready line' : 'gets a request for one command'}`, async (t) => {
    const p = project(t, files);
    const text = JSON.stringify((await p.init()).answer);
    if (line === undefined) {
      assert.doesNotMatch(text, ready);
      assert.match(text, together);
      assert.doesNotMatch(text, /delete temrax\.config\.json|[^.]\.\.\s| \. /u);
      return;
    }
    assert.ok(JSON.parse(text).message.includes(line), text);
    assert.doesNotMatch(text, together);
    // Followed word for word, the one suite is what runs.
    commitAll(p.folder, { 'test.sh': '#!/bin/sh\n' });
    const followed = await p.init(...commandWords(line)!);
    assert.equal(followed.exit, 0, JSON.stringify(followed.answer));
    assert.equal(p.commands().length, 1);
    assert.equal(followed.answer.notRun, undefined);
  });

test('V1.466: a second run of setup prints no line that ends the saved commands', async (t) => {
  const p = project(t, go);
  assert.equal((await p.init()).exit, 0);
  commitAll(p.folder, elixir('shop/'));
  const text = JSON.stringify((await p.init()).answer);
  assert.match(text, /shop\/mix\.exs/u);
  assert.doesNotMatch(text, ready);
  assert.match(text, together);
});

test('V1.466: a change of a Node project to Mocha names the checks that have to stay', async (t) => {
  const p = project(t, { ...node, 'tsconfig.json': '{}' });
  assert.equal((await p.init()).exit, 0);
  commitAll(p.folder, {
    'package.json': JSON.stringify({
      scripts: { test: 'mocha' },
      devDependencies: { mocha: '11.0.0' },
    }),
  });
  const hint = suiteProblem('node', p.folder)!.hint;
  assert.match(
    hint,
    /on the default branch, with every check that runs today, such as the type check/u,
  );
  assert.doesNotMatch(hint, /--test-command/u);
  const { answer } = await p.init();
  assert.doesNotMatch(
    JSON.stringify(answer),
    /--test-command \\?["']|delete temrax\.config\.json/u,
  );
});

test('V1.466: the text around a removed line stays whole', () => {
  const line = '--test-command "mix test" --test-reports "a.xml"';
  for (const [text, left] of [
    [
      `Found X. Name its test command, for example ${line}. This runs only "a"; "b" is not part of it.`,
      'Found X.',
    ],
    [
      `Commit test.sh that runs all, then run \`temrax init ${line}\`, or pass another runner.`,
      'Commit test.sh that runs all, or pass another runner.',
    ],
    [
      `Add pytest (then run \`temrax init ${line}\`), or name another command.`,
      'Add pytest, or name another command.',
    ],
    [
      `Found X. If pytest collects it, you can instead run temrax init ${line}. See CI.`,
      'Found X. See CI.',
    ],
    [`For A run \`temrax init ${line}\`, for B run \`temrax init ${line}\`. Choose.`, 'Choose.'],
    [
      'Name it with --test-command and --test-reports.',
      'Name it with --test-command and --test-reports.',
    ],
  ] as const)
    assert.equal(withoutReadyLines(text), left);
});

test('V1.466: only a known command of the one suite stays', () => {
  const simple = { isSetUp: false, suites: 1, projects: 1 };
  const text = (command: string) => `Run --test-command "${command}" --test-reports "a.xml".`;
  const stays = (command: string, found = simple) =>
    wholeSuiteAdvice(text(command), found) === text(command);
  assert.ok(stays('mix test'));
  for (const other of ['mix test --only fast', 'sbt test', 'npx jest', './test.sh {reports} unit'])
    assert.ok(!stays(other), other);
  for (const found of [{ isSetUp: true }, { suites: 2 }, { projects: 2 }])
    assert.ok(!stays('mix test', { ...simple, ...found }), JSON.stringify(found));
  // Nothing was found, so nothing can be lost by an example.
  assert.ok(stays('npx jest', { ...simple, suites: 0 }));
});
