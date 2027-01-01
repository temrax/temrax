// V1.466: a printed setup command replaces the whole setup. Each case follows the printed line, if
// there is one, and compares the tests that ran or were found before with those that run afterwards.
import assert from 'node:assert/strict';
import test from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { commands as rust } from '../src/presets/rust.ts';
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
const classic: Files = {
  'old/Old.csproj': '<Project><ItemGroup><Reference Include="xunit" /></ItemGroup></Project>',
  'old/OldTest.cs': '',
};
const poetry: Files = {
  'pyproject.toml': '[tool.poetry]\nname = "shop"\n',
  'poetry.lock': '',
  'tests/test_sum.py':
    'import unittest\nclass Sum(unittest.TestCase):\n  def test_sum(self): pass\n',
};

// Written by hand: every suite of the project, and the line that runs all of them, if there is one.
const places: readonly {
  readonly name: string;
  readonly files: Files;
  readonly line: string | null;
}[] = [
  {
    name: 'Bazel alone',
    files: bazel,
    line: '--test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"',
  },
  { name: 'Bazel beside Node (542a)', files: { ...node, ...bazel }, line: null },
  {
    name: '.NET with one project',
    files: dotnet('Core.Tests'),
    line: '--test-command "dotnet test --project ./test/Core.Tests/Core.Tests.csproj --no-restore -p:UseSharedCompilation=false --results-directory {reports} --report-trx --report-trx-filename dotnet.trx" --test-format trx --test-reports "{reports}/dotnet.trx"',
  },
  {
    name: '.NET with two projects (810)',
    files: dotnet('Core.Tests', 'Billing.Tests'),
    line: null,
  },
  {
    name: 'Elixir alone',
    files: elixir(),
    line: '--test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME',
  },
  { name: 'Elixir beside Node', files: { ...node, ...elixir() }, line: null },
  { name: 'Elixir in two folders', files: { ...elixir('a/'), ...elixir('b/') }, line: null },
  { name: 'Elixir beside Bazel', files: { ...bazel, ...elixir() }, line: null },
  {
    name: 'Elixir beside a type check that Temrax runs',
    files: { 'package.json': '{}', 'tsconfig.json': '{}', ...elixir() },
    line: null,
  },
  {
    name: 'classic .NET alone',
    files: classic,
    line: '--test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"',
  },
  { name: 'classic .NET beside Elixir', files: { ...classic, ...elixir() }, line: null },
  {
    name: 'Python without pytest',
    files: poetry,
    line: '--test-command "poetry run python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml" --test-reports "{reports}/pytest.xml"',
  },
  {
    name: 'Node with a custom reporter',
    files: { ...node, 'package.json': script('node --test --test-reporter=./own.mjs') },
    line: '--test-command "node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml" --test-reports "{reports}/node.xml"',
  },
  {
    name: 'Node with a custom reporter and a coverage threshold (803b)',
    files: {
      ...node,
      'package.json': script(
        "node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-exclude='**/*.test.*' --test-reporter=./own.mjs",
      ),
    },
    line: null,
  },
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
    line: null,
  },
  {
    name: 'a test runner with a check behind it',
    files: { ...node, 'package.json': script('node --test --watch && tsc --noEmit') },
    line: null,
  },
  { name: 'Python without pytest beside Bazel', files: { ...poetry, ...bazel }, line: null },
];

const printed = (answer: { message?: string; notRun?: { reason: string }[] }) =>
  [answer.message ?? '', ...(answer.notRun ?? []).map(({ reason }) => reason)].join('\n');

for (const { name, files, line } of places)
  test(`V1.466: ${name} ${line === null ? 'gets a request for one command' : 'keeps its ready line'}`, async (t) => {
    const p = project(t, files);
    const text = printed((await p.init()).answer);
    if (line === null) {
      assert.doesNotMatch(text, /--test-command ["']/u);
      assert.match(text, /one command that runs all suites together/u);
      assert.doesNotMatch(text, /\.\.(?:\s|$)| \. /u);
      return;
    }
    assert.ok(text.includes(line), text);
    assert.doesNotMatch(text, /one command that runs all suites together/u);
    // Followed word for word, the one suite is what runs.
    commitAll(p.folder, { 'test.sh': '#!/bin/sh\n', 'test-framework.cmd': '@exit /b 1\n' });
    const followed = await p.init(...commandWords(line)!);
    assert.equal(followed.exit, 0, JSON.stringify(followed.answer));
    assert.equal(p.commands().length, 1);
    assert.equal(followed.answer.notRun, undefined);
  });

test('V1.466: a second run of setup prints no line that ends the saved commands', async (t) => {
  const p = project(t, {
    'go.mod': 'module example.org/x\n',
    'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
  });
  assert.equal((await p.init()).exit, 0);
  commitAll(p.folder, elixir('shop/'));
  const text = JSON.stringify((await p.init()).answer);
  assert.match(text, /shop\/mix\.exs/u);
  assert.doesNotMatch(text, /--test-command \\?["']/u);
  assert.match(text, /\\"evidence\.stack\\" of temrax\.config\.json/u);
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

test('V1.466: Rust names an example only for the one project that holds all tests', () => {
  const crate = '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n';
  const answer = (...folders: string[]) => {
    const files: Record<string, string> = {
      'Cargo.toml': crate + '[workspace]\n',
      'src/lib.rs': '',
    };
    for (const folder of folders) {
      files[`${folder}/Cargo.toml`] = crate;
      files[`${folder}/src/lib.rs`] = '#[test]\nfn one() {}\n';
    }
    return String(rust({ paths: Object.keys(files).sort(), read: (path) => files[path] ?? null }));
  };
  assert.match(answer('tools'), /For example: `temrax init --test-command .*--test-folder tools`/u);
  const two = answer('tools', 'web');
  assert.match(two, /does not hold: tools, web\..*--test-folder for each project/u);
  assert.doesNotMatch(two, /--test-command "/u);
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
  // One line that names every suite stays.
  const all = `Run ${line} ${line}.`;
  const suites = { isReplaceable: true, isSetUp: false };
  assert.equal(wholeSuiteAdvice(all, { ...suites, count: 2 }), all);
  assert.doesNotMatch(wholeSuiteAdvice(all, { ...suites, count: 3 }), /mix test/u);
});
