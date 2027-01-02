// V1.471: a command that somebody names replaces the automatic setup, and setup says once what that
// would have run or has found. The projects and the expected names were written before the code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { TestCommandConfig } from '@temrax/schema/config';
import { commandWords } from '../src/commands/command-line.ts';
import { folderExamples, goFiles, modules } from './support/init-advice-examples.ts';
import { project } from './support/init-project.ts';
import { commitAll, type Files } from './support/test-command.ts';

const dotnet =
  '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n    <IsTestProject>true</IsTestProject>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" />\n    <PackageReference Include="xunit" Version="2.9.2" />\n    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />\n  </ItemGroup>\n</Project>\n';
const pom = (body: string) =>
  `<project>\n  <modelVersion>4.0.0</modelVersion>\n  ${body}\n</project>\n`;
const module = (name: string) =>
  pom(
    `<parent><groupId>com.example</groupId><artifactId>demo</artifactId><version>1.0.0</version></parent>\n  <artifactId>${name}</artifactId>`,
  );
const web: Files = {
  'web/package.json':
    '{ "name": "web", "version": "1.0.0", "scripts": { "test": "node --test" } }\n',
  'web/app.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
};
const bazel = (name: string): Files => ({
  'MODULE.bazel': `module(name = "${name}")\n`,
  'BUILD.bazel': 'cc_test(name = "math_test", srcs = ["math_test.cc"])\n',
  'math_test.cc': 'int main() { return 0; }\n',
  'test.sh': '#!/bin/sh\nexit 0\n',
});
const wrapper = '--test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"';
const go: Files = {
  'go.mod': 'module example.com/demo\n\ngo 1.24\n',
  'math_test.go': 'package demo\nimport "testing"\nfunc TestAdd(t *testing.T) {}\n',
};

test('setup examples are for projects with no planned checks', async (t) => {
  const omitted: [string, Files, string, string][] = [
    ['Bazel', bazel('demo'), 'bazel-testlogs', './test.sh'],
    [
      'Elixir',
      {
        'mix.exs': 'defmodule A.MixProject do\nend\n',
        'test/a_test.exs': 'defmodule ATest do\nend\n',
      },
      'junit_formatter',
      'mix test',
    ],
    [
      'Dart or Flutter',
      { 'pubspec.yaml': 'name: app\n', 'test/sum_test.dart': 'void main() {}\n' },
      'test_junit.dart',
      'dart run',
    ],
    [
      'C or C++',
      { 'CMakeLists.txt': 'project(math)\n', 'tests/test_math.cpp': 'int main() { return 0; }\n' },
      'CTest',
      'ctest',
    ],
    [
      '.NET',
      {
        'Demo.Tests.csproj': dotnet.replace(
          '<IsTestProject>',
          "<IsTestProject Condition=\"'$(Run)' == 'true'\">",
        ),
        'Test.cs': 'class Test {}',
      },
      'IsTestProject',
      'dotnet test',
    ],
    [
      'Rust',
      {
        'Cargo.toml':
          'cargo-features = ["edition2024"]\n[package]\nname = "demo"\nversion = "1.0.0"\n',
        'src/lib.rs': '#[test]\nfn x() {}\n',
      },
      'cargo-features',
      'cargo +nightly',
    ],
    [
      'Python',
      {
        'manage.py': 'from django.core.management import execute_from_command_line\n',
        'tests/test_demo.py': 'def test_x(): pass\n',
        'pyproject.toml': '[project]\nname="demo"\ndependencies=["Django"]\n',
      },
      'Django',
      'python -m pytest',
    ],
    [
      'JavaScript',
      {
        'app/package.json': JSON.stringify({
          name: 'app',
          scripts: { test: 'FOO=$BAR jest' },
          devDependencies: { jest: '29.0.0' },
        }),
        'app/package-lock.json': '{"lockfileVersion":3}',
        'app/test/app.test.js': "test('ok', () => {});\n",
      },
      'shell syntax',
      'npx --no-install jest',
    ],
  ];
  const service = Object.fromEntries(
    Object.entries(go).map(([file, text]) => ['svc/' + file, text]),
  );
  for (const [technology, files, step, command] of omitted) {
    const javascript = technology === 'JavaScript';
    const folder = javascript ? 'app' : '.';
    const mixed = project(t, { ...files, ...(javascript ? service : web) });
    const { exit, answer } = await mixed.init('--json');
    assert.equal(exit, 0, technology);
    assert.deepEqual(
      mixed.commands().map(({ cwd, tool }) => [cwd, tool]),
      [javascript ? ['svc', 'go'] : ['web', 'npm']],
    );
    const [left] = answer.notRun;
    assert.equal(left.technology, technology);
    assert.equal(left.folder, folder);
    assert.ok(left.reason.includes(step), left.reason);
    assert.match(left.reason, /every check/u);
    assert.doesNotMatch(JSON.stringify(answer), /--test-command "/u);
    mixed.shown();
    assert.equal((await mixed.init()).exit, 0, technology);
    const text = mixed.shown();
    assert.ok(text.includes(`${technology} tests in "${folder}" do not run`), text);
    assert.ok(text.includes(step), text);
    assert.match(text, /every check/u);
    assert.doesNotMatch(text, /--test-command "/u);

    const refused = await project(t, files).init();
    assert.equal(refused.exit, 3, technology);
    assert.ok(
      refused.answer.message.includes(
        (javascript ? '' : 'temrax init ') + '--test-command "' + command,
      ),
      refused.answer.message,
    );
    if (technology === 'Bazel')
      assert.ok(refused.answer.message.includes('temrax init ' + wrapper));
  }
});

const cases: readonly {
  readonly name: string;
  readonly files: Files;
  readonly options: string | readonly string[];
  /** The automatic suites that are not among the named commands, with their folder. */
  readonly replaced: readonly (readonly [name: string, folder: string])[];
  /** What was found and is not set up, with its folder. */
  readonly found?: readonly (readonly [technology: string, folder: string, file?: string])[];
  /** What the note must not call missing. */
  readonly covered?: string;
}[] = [
  {
    name: '1 .NET with two test projects',
    files: {
      'Billing.Tests/Billing.Tests.csproj': dotnet,
      'Billing.Tests/BillingTests.cs': 'public class BillingTests {}\n',
      'Core.Tests/Core.Tests.csproj': dotnet,
      'Core.Tests/CoreTests.cs': 'public class CoreTests {}\n',
    },
    options: [
      ...['--test-folder', 'Core.Tests', '--test-command'],
      'dotnet test ./Core.Tests.csproj -f net10.0 --no-restore --disable-build-servers --results-directory {reports} --logger "trx;LogFileName=dotnet-1.trx"',
      ...['--test-format', 'trx', '--test-reports', '{reports}/dotnet-1.trx'],
    ],
    replaced: [['dotnet-1', 'Billing.Tests']],
    covered: 'Core.Tests',
  },
  {
    name: '2 Maven with two modules and web/',
    files: {
      'pom.xml': pom(
        '<groupId>com.example</groupId>\n  <artifactId>demo</artifactId>\n  <version>1.0.0</version>\n  <packaging>pom</packaging>\n  <modules><module>api</module><module>billing</module></modules>',
      ),
      'api/pom.xml': module('api'),
      'api/src/test/java/ApiTest.java': 'class ApiTest {}\n',
      'billing/pom.xml': module('billing'),
      'billing/src/test/java/BillingTest.java': 'class BillingTest {}\n',
      ...web,
    },
    options:
      '--test-command "mvn --batch-mode --no-transfer-progress -pl api test" --test-reports "api/target/surefire-reports/TEST-*.xml"',
    replaced: [
      ['maven', '.'],
      ['javascript', 'web'],
    ],
  },
  {
    name: '3 Gradle with two modules',
    files: {
      'settings.gradle.kts': 'rootProject.name = "demo"\ninclude("core", "billing")\n',
      'build.gradle.kts': 'subprojects { apply(plugin = "java") }\n',
      'core/build.gradle.kts': 'plugins { java }\n',
      'core/src/test/java/CoreTest.java': 'class CoreTest {}\n',
      'billing/build.gradle.kts': 'plugins { java }\n',
      'billing/src/test/java/BillingTest.java': 'class BillingTest {}\n',
    },
    options:
      '--test-command "gradle :core:test" --test-reports "core/build/test-results/test/TEST-*.xml"',
    replaced: [['gradle', '.']],
  },
  {
    name: '4 tox with two environments',
    files: {
      'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
      'tox.ini':
        '[tox]\nenvlist = unit, integration\n\n[testenv:unit]\ncommands = pytest tests/unit\n\n[testenv:integration]\ncommands = pytest tests/integration\n',
      'tests/unit/test_math.py': 'def test_add(): assert 1 + 1 == 2\n',
      'tests/integration/test_api.py': 'def test_api(): assert True\n',
    },
    options:
      '--test-command "python -B -m pytest -p no:cacheprovider --junitxml={reports}/unit.xml tests/unit" --test-reports "{reports}/unit.xml"',
    replaced: [['python', '.']],
    found: [['Python', 'tests/integration', 'tox.ini']],
  },
  {
    name: '5 npm with two test scripts',
    files: {
      'package.json': JSON.stringify({
        name: 'demo',
        version: '1.0.0',
        scripts: {
          test: 'node --test test/unit.test.mjs',
          'test:integration': 'node --test test/integration.test.mjs',
        },
      }),
      'package-lock.json':
        '{ "name": "demo", "version": "1.0.0", "lockfileVersion": 3, "packages": {} }\n',
      'test/unit.test.mjs': 'import test from "node:test"; test("unit", () => {});\n',
      'test/integration.test.mjs': 'import test from "node:test"; test("integration", () => {});\n',
    },
    options:
      '--test-command "npm run test -- --test-reporter=junit --test-reporter-destination={reports}/unit.xml" --test-reports "{reports}/unit.xml"',
    replaced: [
      ['node', '.'],
      ['node-test-integration', '.'],
    ],
  },
  {
    name: '6 CMake with a switched-on option',
    files: {
      'CMakeLists.txt':
        'cmake_minimum_required(VERSION 3.20)\nproject(demo LANGUAGES CXX)\ninclude(CTest)\noption(BUILD_TESTS "Build extra tests" OFF)\nadd_test(NAME smoke COMMAND echo ok)\nif(BUILD_TESTS)\n  add_test(NAME extra COMMAND echo extra)\nendif()\n',
      'main.cpp': 'int main() { return 0; }\n',
    },
    options:
      '--test-command "ctest --test-dir build --output-junit {reports}/ctest.xml" --test-reports "{reports}/ctest.xml"',
    replaced: [['ctest', '.']],
    found: [['C or C++', '.', 'CMakeLists.txt']],
  },
  {
    name: '7 sbt with two modules',
    files: {
      'build.sbt':
        'ThisBuild / scalaVersion := "3.4.0"\nlazy val core = project in file("core")\nlazy val billing = project in file("billing")\nlazy val root = (project in file(".")).aggregate(core, billing)\n',
      'core/src/test/scala/CoreSpec.scala': 'class CoreSpec\n',
      'billing/src/test/scala/BillingSpec.scala': 'class BillingSpec\n',
    },
    options: '--test-command "sbt core/test" --test-reports "core/target/test-reports/TEST-*.xml"',
    replaced: [['sbt', '.']],
  },
  {
    name: '8 Bazel beside Node',
    files: { ...bazel('demo'), ...web },
    options: wrapper,
    replaced: [['javascript', 'web']],
    found: [['Bazel', '.', 'MODULE.bazel']],
  },
  {
    name: '9 one Go suite, named as Temrax would',
    files: go,
    options:
      '--test-command "go test -json -count=1 -run=. -skip= -short=false ./..." --test-format go-json --test-reports stdout',
    replaced: [],
  },
  {
    name: '10 Bazel alone, which recognition refuses',
    files: bazel('only-bazel'),
    options: wrapper,
    replaced: [],
    found: [['Bazel', '.']],
  },
  {
    // run.js checks something of its own and then starts the workspaces.
    name: '11 a launcher of the root in front of a workspace',
    files: {
      'package.json': '{ "workspaces": ["packages/*"], "scripts": { "test": "node run.js" } }\n',
      'package-lock.json': '{ "lockfileVersion": 3, "packages": {} }\n',
      'run.js':
        'require("./check.cjs");\nrequire("node:child_process").execSync("npm test --workspaces");\n',
      'check.cjs': 'require("node:assert").equal(1, 2, "totals disagree");\n',
      'packages/a/package.json': '{ "name": "a", "scripts": { "test": "node --test" } }\n',
      'packages/a/cart.test.js': 'require("node:test")("cart", () => {});\n',
    },
    options:
      '--test-command "npm --workspace=packages/a run test -- --test-reporter=junit --test-reporter-destination={reports}/node-packages-a.xml" --test-reports "{reports}/node-packages-a.xml"',
    replaced: [['the script "test"', '.']],
  },
];

// Compare saved checks as a multiset. An extra suite may move the other generated names.
function missingChecks(before: readonly TestCommandConfig[], after: readonly TestCommandConfig[]) {
  const check = ({ name: _name, cwd = '.', ...rest }: TestCommandConfig) => ({ cwd, ...rest });
  const remaining = after.map(check);
  return before.filter((command) => {
    const index = remaining.findIndex((candidate) => isDeepStrictEqual(candidate, check(command)));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

// One suggestion can contain several --test-command options. Replay them together, without a shell.
function printedOptions(text: string) {
  const group = /(?:--test-[a-z]+[ \t]+(?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w@./-]*[\w/-]|\.)[ \t]*)+/gu;
  return [...text.matchAll(group)]
    .map((match) => match[0].trim())
    .filter((options) => /--test-command[ \t]+["']/u.test(options));
}

test('following each printed setup in a fresh copy keeps every previously planned check', async (t) => {
  const examples = [
    ...cases,
    ...folderExamples.map(([folder, tool, files]) => ({ name: tool + ' in ' + folder, files })),
    { name: 'nested Go', files: goFiles },
    { name: 'Go with two modules', files: modules },
  ];
  const followed: string[] = [];
  for (const { name, files } of examples) {
    const initial = project(t, files);
    const { exit, answer } = await initial.init();
    assert.ok(exit === 0 || exit === 3, name);
    const before = exit === 0 ? initial.commands() : [];
    // A missing baseline must not make the comparison pass vacuously.
    if (files === goFiles)
      assert.deepEqual(
        before.map((c) => c.cwd),
        ['svc'],
      );
    if (files === modules)
      assert.deepEqual(
        before.map((c) => c.args?.at(-1)),
        ['./unit/...', './...'],
      );
    const notes: string[] = [
      initial.shown(),
      answer.message ?? '',
      ...(answer.notRun ?? []).map((item: { reason: string }) => item.reason),
    ];
    const advice = new Set(notes.flatMap(printedOptions));
    if (name === '8 Bazel beside Node') {
      const negative = project(t, files);
      const replaced = await negative.init(...commandWords(wrapper)!);
      assert.equal(replaced.exit, 0);
      assert.deepEqual(
        missingChecks(before, negative.commands()).map((c) => [c.cwd, c.tool]),
        [['web', 'npm']],
      );
    }
    for (const line of advice) {
      const words = commandWords(line);
      assert.ok(words, line);
      const copy = project(t, files);
      const applied = await copy.init(...words);
      assert.equal(applied.exit, 0, name + ' ' + line + ' ' + applied.answer.message);
      const after = copy.commands();
      assert.ok(after.length > 0, name);
      assert.deepEqual(missingChecks(before, after), [], name + ' ' + line);
      followed.push(name);
    }
  }
  assert.deepEqual(followed, [
    '10 Bazel alone, which recognition refuses',
    'npx in web',
    'npx in web',
    'go in svc',
    'dotnet in my app',
    'nested Go',
    'Go with two modules',
  ]);
});

for (const { name, files, options, replaced, found = [], covered } of cases)
  test(`V1.471: ${name}`, async (t) => {
    const p = project(t, files);
    const words = typeof options === 'string' ? commandWords(options)! : options;
    const { exit, answer } = await p.init(...words);
    const shown = p.shown();
    // The named command alone is written, as it is without the look.
    assert.equal(exit, 0, JSON.stringify(answer));
    const line = commandWords(words[words.indexOf('--test-command') + 1]!)!;
    assert.deepEqual(
      p.commands().map(({ tool, args = [] }) => [tool, ...args]),
      [line],
    );
    if (replaced.length + found.length === 0) {
      assert.equal(answer.message, undefined);
      assert.equal(answer.notRun, undefined);
      assert.doesNotMatch(shown, /replaces the automatic setup/u);
      return;
    }
    const { message } = answer;
    assert.match(message, /Your command replaces the automatic setup\./u);
    assert.match(message, /Check that it also runs these tests\./u);
    for (const [suite, folder] of [...replaced, ...found])
      assert.ok(message.includes(`${suite} in "${folder}"`), message);
    const named = message.match(/ in "[^"]*"/gu);
    assert.equal(named.length, replaced.length + found.length, message);
    if (covered) assert.ok(!message.includes(covered), message);
    for (const [technology, folder, file] of found)
      if (file !== undefined)
        assert.ok(
          answer.notRun.some(
            (item: { technology: string; folder: string; file: string }) =>
              item.technology === technology && item.folder === folder && item.file === file,
          ),
          JSON.stringify(answer.notRun),
        );
    // Once in the terminal, and nothing to copy anywhere.
    assert.equal(shown.split(message).length, 2, shown);
    assert.match(shown, /Next, review the setup files/u);
    assert.doesNotMatch(JSON.stringify([message, answer.notRun]) + shown, /--test-command/u);
  });

// Not in the table of the order: the Node adapter checks the types beside the tests.
test('V1.471: the note names the type check that the command replaces', async (t) => {
  const typescript = {
    version: '5.9.3',
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
    integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
    bin: { tsc: 'bin/tsc' },
  };
  const manifest = {
    scripts: { test: 'node --test' },
    devDependencies: { typescript: '5.9.3' },
  };
  const p = project(t, {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: { '': manifest, 'node_modules/typescript': typescript },
    }),
    'tsconfig.json': '{}',
    'cart.test.mjs': 'import test from "node:test"; test("cart", () => {});\n',
  });
  // The setup that is there already ends as well.
  assert.equal((await p.init()).exit, 0);
  commitAll(p.folder, {});
  const { exit, answer } = await p.init(
    ...commandWords('--test-command "npm run own" --test-reports "own.xml"')!,
  );
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.match(answer.message, /would have run javascript in "\.", the type check in "\."\./u);
});
