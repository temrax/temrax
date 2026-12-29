import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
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

const CONCRETE_LINE = /--test-command\s+"[^"<]/u;

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return {
    folder,
    commit(more: Files) {
      commitAll(folder, more);
    },
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    commands: () =>
      evidenceSettings(
        resolveConfig({ project: readFileSync(join(folder, 'temrax.config.json'), 'utf8') }),
      ).stack.commands ?? [],
  };
}

function printedInitArgs(message: string): readonly string[] {
  const backticked = /`(temrax init --test-command [^`]+)`/u.exec(message);
  const bare = /temrax init --test-command "[^"]+"(?: --test-[a-z]+ (?:"[^"]+"|[^\s.,;)]+))+/u.exec(
    message,
  );
  const raw = backticked?.[1] ?? bare?.[0];
  assert.ok(raw, `expected copyable temrax init line in:\n${message}`);
  const words = commandWords(raw);
  assert.ok(words && words[0] === 'temrax' && words[1] === 'init', `bad words: ${raw}`);
  return words.slice(2);
}

async function assertPrintedLineInitializes(
  p: ReturnType<typeof project>,
  message: string,
  extraCommit?: Files,
) {
  if (extraCommit) p.commit(extraCommit);
  const args = printedInitArgs(message);
  const applied = await p.init(...args);
  assert.equal(
    applied.exit,
    EXIT.passed,
    `copied line failed (${JSON.stringify(args)}): ${JSON.stringify(applied.answer)}`,
  );
}

test('V1.301 .NET refusals stay refused and name a copyable temrax init line for THIS project', async (t) => {
  // 1. MTP missing Microsoft.Testing.Extensions.TrxReport (naps2 / acmebot shape)
  const missingTrx = project(t, {
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    'tests/App.Tests/App.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit.v3" Version="2.0.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'tests/App.Tests/SampleTests.cs': 'public class SampleTests {}',
  });
  const missingTrxRes = await missingTrx.init();
  assert.equal(missingTrxRes.exit, EXIT.refused);
  assert.equal(missingTrxRes.answer.refusal, 'stack_unsupported');
  assert.match(missingTrxRes.answer.message, CONCRETE_LINE);
  assert.match(
    missingTrxRes.answer.message,
    /--test-command "dotnet test --project \.\/tests\/App\.Tests\/App\.Tests\.csproj .*--report-trx --report-trx-filename dotnet\.trx" --test-format trx --test-reports "\{reports\}\/dotnet\.trx"/u,
  );
  await assertPrintedLineInitializes(missingTrx, missingTrxRes.answer.message);

  // 2. MTP runner property without global.json test.runner (aspnetcore / Maui.Markup shape)
  const noGlobalRunner = project(t, {
    'App.sln': '',
    'tests/E2E.Tests/E2E.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject><EnableNUnitRunner>true</EnableNUnitRunner></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="NUnit" Version="4.0.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'tests/E2E.Tests/FirstTests.cs': 'public class FirstTests {}',
  });
  const noGlobalRes = await noGlobalRunner.init();
  assert.equal(noGlobalRes.exit, EXIT.refused);
  assert.equal(noGlobalRes.answer.refusal, 'stack_unsupported');
  assert.match(noGlobalRes.answer.message, CONCRETE_LINE);
  assert.match(
    noGlobalRes.answer.message,
    /--test-command "dotnet test --project \.\/tests\/E2E\.Tests\/E2E\.Tests\.csproj .*--report-trx --report-trx-filename dotnet\.trx" --test-format trx --test-reports "\{reports\}\/dotnet\.trx"/u,
  );
  await assertPrintedLineInitializes(noGlobalRunner, noGlobalRes.answer.message);

  // 3. Conditional PackageReference (graphql-dotnet/server shape) & conditional IsTestProject (protobuf-net shape)
  const condPkg = project(t, {
    'Api.sln': '',
    'tests/Api.Tests/Api.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      '  <ItemGroup Condition="\'$(TargetFramework)\' == \'netcoreapp2.1\'"><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'tests/Api.Tests/ApiTests.cs': 'public class ApiTests {}',
  });
  const condPkgRes = await condPkg.init();
  assert.equal(condPkgRes.exit, EXIT.refused);
  assert.equal(condPkgRes.answer.refusal, 'stack_unsupported');
  assert.match(condPkgRes.answer.message, CONCRETE_LINE);
  assert.match(
    condPkgRes.answer.message,
    /--test-command "dotnet test \.\/tests\/Api\.Tests\/Api\.Tests\.csproj --no-restore --disable-build-servers --results-directory \{reports\} --logger trx" --test-format trx --test-reports "\{reports\}\/\*\*\/\*\.trx"/u,
  );
  await assertPrintedLineInitializes(condPkg, condPkgRes.answer.message);

  const condIsTest = project(t, {
    'Protobuf.sln': '',
    'src/BuildToolsUnitTests/BuildToolsUnitTests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      "  <PropertyGroup Condition=\"'$(Configuration)' == 'Release'\"><IsTestProject>true</IsTestProject></PropertyGroup>",
      '  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'src/BuildToolsUnitTests/UnitTests.cs': 'public class UnitTests {}',
  });
  const condIsTestRes = await condIsTest.init();
  assert.equal(condIsTestRes.exit, EXIT.refused);
  assert.equal(condIsTestRes.answer.refusal, 'stack_unsupported');
  assert.match(condIsTestRes.answer.message, CONCRETE_LINE);
  assert.match(
    condIsTestRes.answer.message,
    /--test-command "dotnet test \.\/src\/BuildToolsUnitTests\/BuildToolsUnitTests\.csproj --no-restore --disable-build-servers --results-directory \{reports\} --logger trx" --test-format trx --test-reports "\{reports\}\/\*\*\/\*\.trx"/u,
  );
  await assertPrintedLineInitializes(condIsTest, condIsTestRes.answer.message);
});

test('V1.301 Rust refusals stay refused and name a copyable temrax init line with real workspace folder', async (t) => {
  // 1. Tracked .config/nextest.toml without [profile.ci.junit] in nested src-tauri (cc-switch shape)
  const noJunitNested = project(t, {
    'src-tauri/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
    'src-tauri/Cargo.lock': '# lock\n',
    'src-tauri/.config/nextest.toml': '[profile.ci]\nfail-fast = false\n',
    'src-tauri/src/lib.rs': '#[test]\nfn works() {}\n',
  });
  const noJunitRes = await noJunitNested.init();
  assert.equal(noJunitRes.exit, EXIT.refused);
  assert.equal(noJunitRes.answer.refusal, 'stack_unsupported');
  assert.match(noJunitRes.answer.message, CONCRETE_LINE);
  assert.match(
    noJunitRes.answer.message,
    /--test-command "cargo nextest run --frozen --profile ci --workspace" --test-reports "target\/nextest\/ci\/junit\.xml" --test-folder src-tauri/u,
  );
  await assertPrintedLineInitializes(noJunitNested, noJunitRes.answer.message);

  // 2. cargo-features without rust-toolchain.toml in native/src (Magisk shape)
  const nightly = project(t, {
    'native/src/Cargo.toml':
      'cargo-features = ["edition2024"]\n[package]\nname = "magisk"\nversion = "0.1.0"\nedition = "2021"\n',
    'native/src/Cargo.lock': '# lock\n',
    'native/src/src/lib.rs': '#[test]\nfn ok() {}\n',
  });
  const nightlyRes = await nightly.init();
  assert.equal(nightlyRes.exit, EXIT.refused);
  assert.equal(nightlyRes.answer.refusal, 'stack_unsupported');
  assert.match(nightlyRes.answer.message, CONCRETE_LINE);
  assert.match(
    nightlyRes.answer.message,
    /--test-command "cargo \+nightly nextest run --frozen --profile ci --workspace" --test-reports "target\/nextest\/ci\/junit\.xml" --test-folder native\/src/u,
  );
  await assertPrintedLineInitializes(nightly, nightlyRes.answer.message);

  // 3. Most tests in independent crates outside workspace in src-tauri (ns-emu-tools shape)
  const outside = project(t, {
    'src-tauri/Cargo.toml': '[workspace]\nmembers = ["app"]\nexclude = ["crates/streamline-fg"]\n',
    'src-tauri/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
    'src-tauri/app/src/lib.rs': 'pub fn x() {}\n',
    'src-tauri/crates/streamline-fg/Cargo.toml':
      '[package]\nname = "fg"\nversion = "0.1.0"\nedition = "2021"\n',
    'src-tauri/crates/streamline-fg/src/lib.rs': '#[test]\nfn a() {}\n#[test]\nfn b() {}\n',
  });
  const outsideRes = await outside.init();
  assert.equal(outsideRes.exit, EXIT.refused);
  assert.equal(outsideRes.answer.refusal, 'stack_unsupported');
  assert.match(outsideRes.answer.message, CONCRETE_LINE);
  assert.match(
    outsideRes.answer.message,
    /--test-command "cargo nextest run --profile ci --workspace" --test-reports "target\/nextest\/ci\/junit\.xml" --test-folder src-tauri\/crates\/streamline-fg/u,
  );
  await assertPrintedLineInitializes(outside, outsideRes.answer.message);
});

test('V1.301 Ruby, Django, C/C++, Lua, and skipped Maven refusals stay refused and name a copyable line', async (t) => {
  // 1. Ruby Minitest with nested Rakefile (rails/rails shape) and RSpec + nested Rails Minitest (database_consistency shape)
  const rubyMinitest = project(t, {
    Gemfile: 'source "https://rubygems.org"\ngem "minitest"\n',
    'actioncable/Rakefile': 'require "rake/testtask"\nRake::TestTask.new do |t|\nend\n',
    'actioncable/test/channel/base_test.rb':
      'require "minitest/autorun"\nclass BaseTest < Minitest::Test; end\n',
  });
  const rubyRes = await rubyMinitest.init();
  assert.equal(rubyRes.exit, EXIT.refused);
  assert.equal(rubyRes.answer.refusal, 'stack_unsupported');
  assert.match(rubyRes.answer.message, CONCRETE_LINE);
  assert.match(
    rubyRes.answer.message,
    /--test-command "bundle exec rake test 'TESTOPTS=--junit --junit-filename=\{reports\}\/minitest\.xml'" --test-reports "\{reports\}\/minitest\.xml" --test-folder actioncable/u,
  );
  await assertPrintedLineInitializes(rubyMinitest, rubyRes.answer.message);

  const rubyMixed = project(t, {
    Gemfile: 'source "https://rubygems.org"\ngem "rspec"\ngem "minitest"\n',
    'spec/app_spec.rb': 'RSpec.describe "app" do; it("ok") {}; end\n',
    'rails6-example/bin/rails': '#!/usr/bin/env ruby\n',
    'rails6-example/test/app_test.rb':
      'require "minitest/autorun"\nclass AppTest < Minitest::Test; end\n',
  });
  const rubyMixedRes = await rubyMixed.init();
  assert.equal(rubyMixedRes.exit, EXIT.refused);
  assert.equal(rubyMixedRes.answer.refusal, 'stack_unsupported');
  assert.match(rubyMixedRes.answer.message, CONCRETE_LINE);
  assert.match(
    rubyMixedRes.answer.message,
    /--test-command "bundle exec rspec --format json --out \{reports\}\/rspec\.json" --test-reports "\{reports\}\/rspec\.json"/u,
  );
  assert.match(
    rubyMixedRes.answer.message,
    /--test-format rspec-json --test-format junit-xml --test-folder \. --test-folder rails6-example/u,
  );
  await assertPrintedLineInitializes(rubyMixed, rubyMixedRes.answer.message);

  // 2. Python Django manage.py without pytest (dbdb.io shape using uv), Poetry without pytest (synapse shape), and __main__ CLI unittest (node shape)
  const djangoUv = project(t, {
    'pyproject.toml': '[project]\nname = "dbdb"\nversion = "0.1.0"\ndependencies = ["django"]\n',
    'uv.lock': 'version = 1\n',
    'manage.py': '#!/usr/bin/env python\nimport django\n',
    'app/tests.py':
      'from django.test import TestCase\nclass T(TestCase):\n    def test_ok(self): pass\n',
  });
  const djangoRes = await djangoUv.init();
  assert.equal(djangoRes.exit, EXIT.refused);
  assert.equal(djangoRes.answer.refusal, 'stack_unsupported');
  assert.match(djangoRes.answer.message, CONCRETE_LINE);
  assert.match(
    djangoRes.answer.message,
    /--test-command "uv run --offline --no-sync python -B -m pytest -o cache_dir=\{reports\}\/pytest-cache --junitxml=\{reports\}\/pytest\.xml" --test-reports "\{reports\}\/pytest\.xml"/u,
  );
  await assertPrintedLineInitializes(djangoUv, djangoRes.answer.message);

  const poetryNoPytest = project(t, {
    'pyproject.toml':
      '[tool.poetry]\nname = "synapse"\nversion = "1.0.0"\n[tool.poetry.dependencies]\npython = "^3.11"\n',
    'poetry.lock': '[[package]]\nname = "twisted"\nversion = "24.0.0"\n',
    'tests/test_app.py':
      'import unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\n',
  });
  const poetryRes = await poetryNoPytest.init();
  assert.equal(poetryRes.exit, EXIT.refused);
  assert.equal(poetryRes.answer.refusal, 'stack_unsupported');
  assert.match(poetryRes.answer.message, CONCRETE_LINE);
  assert.match(
    poetryRes.answer.message,
    /--test-command "poetry run python -B -m pytest -o cache_dir=\{reports\}\/pytest-cache --junitxml=\{reports\}\/pytest\.xml" --test-reports "\{reports\}\/pytest\.xml"/u,
  );
  await assertPrintedLineInitializes(poetryNoPytest, poetryRes.answer.message);

  const cliMainUnittest = project(t, {
    'setup.py': 'from setuptools import setup\nsetup(name="tool")\n',
    'tests/script_test.py':
      'import argparse, unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\nif __name__ == "__main__":\n    argparse.ArgumentParser().parse_args()\n',
  });
  const cliMainRes = await cliMainUnittest.init();
  assert.equal(cliMainRes.exit, EXIT.refused);
  assert.equal(cliMainRes.answer.refusal, 'stack_unsupported');
  assert.match(cliMainRes.answer.message, CONCRETE_LINE);
  assert.match(
    cliMainRes.answer.message,
    /--test-command "\.\/test\.sh \{reports\}" --test-reports "\{reports\}\/junit\.xml"/u,
  );
  await assertPrintedLineInitializes(cliMainUnittest, cliMainRes.answer.message, {
    'test.sh': '#!/bin/sh\nexit 0\n',
  });

  // 3. C/C++ CMake without CTest in nested app (FairEmail shape) & gyp with tools/test.py (nodejs/node shape)
  const cmakeNoCtest = project(t, {
    'app/CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.20)\nproject(cld3)\nadd_executable(cld3_tests src/cld3_test.cc)\n',
    'app/src/cld3_test.cc': 'int main() { return 0; }\n',
  });
  const cmakeRes = await cmakeNoCtest.init();
  assert.equal(cmakeRes.exit, EXIT.refused);
  assert.equal(cmakeRes.answer.refusal, 'stack_unsupported');
  assert.match(cmakeRes.answer.message, CONCRETE_LINE);
  assert.match(cmakeRes.answer.message, /cld3_tests/u);
  assert.match(
    cmakeRes.answer.message,
    /--test-command "ctest --output-junit \{reports\}\/ctest\.xml" --test-reports "\{reports\}\/ctest\.xml" --test-folder app/u,
  );
  await assertPrintedLineInitializes(cmakeNoCtest, cmakeRes.answer.message);

  const gypProject = project(t, {
    'node.gyp': "{'targets': []}\n",
    'tools/test.py': '#!/usr/bin/env python3\n',
    'test/addons/abort/binding.cc': '#include <cassert>\n',
  });
  const gypRes = await gypProject.init();
  assert.equal(gypRes.exit, EXIT.refused);
  assert.equal(gypRes.answer.refusal, 'stack_unsupported');
  assert.match(gypRes.answer.message, CONCRETE_LINE);
  assert.match(gypRes.answer.message, /tools\/test\.py/u);
  assert.match(
    gypRes.answer.message,
    /--test-command "\.\/test\.sh \{reports\}" --test-reports "\{reports\}\/junit\.xml"/u,
  );
  await assertPrintedLineInitializes(gypProject, gypRes.answer.message, {
    'test.sh': '#!/bin/sh\nexit 0\n',
  });

  // 4. Lua standalone suite with specl specs (luaposix shape)
  const luaSpecl = project(t, {
    'luaposix-1.rockspec': 'package = "luaposix"\n',
    'lib/posix/init.lua': 'return {}\n',
    'spec/posix_spec.yaml': 'specify posix:\n  - context ok:\n      - it works: true\n',
  });
  const luaRes = await luaSpecl.init();
  assert.equal(luaRes.exit, EXIT.refused);
  assert.equal(luaRes.answer.refusal, 'stack_unsupported');
  assert.match(luaRes.answer.message, CONCRETE_LINE);
  assert.match(luaRes.answer.message, /specl/iu);
  assert.match(luaRes.answer.message, /spec\/posix_spec\.yaml/u);
  await assertPrintedLineInitializes(luaSpecl, luaRes.answer.message, {
    'test.sh': '#!/bin/sh\nexit 0\n',
  });

  // 5. Maven project with <skipTests>true</skipTests> (macrozheng/mall shape)
  const skippedMaven = project(t, {
    'pom.xml': [
      '<project>',
      '  <modelVersion>4.0.0</modelVersion>',
      '  <groupId>com.example</groupId><artifactId>mall</artifactId><version>1.0</version>',
      '  <properties><skipTests>true</skipTests></properties>',
      '</project>',
    ].join('\n'),
    'src/test/java/AppTest.java': 'class AppTest {}',
  });
  const mavenRes = await skippedMaven.init();
  assert.equal(mavenRes.exit, EXIT.refused);
  assert.equal(mavenRes.answer.refusal, 'stack_unknown');
  assert.match(mavenRes.answer.message, CONCRETE_LINE);
  assert.match(
    mavenRes.answer.message,
    /--test-command "mvn --batch-mode --no-transfer-progress -DskipTests=false test" --test-reports "\*\*\/target\/surefire-reports\/TEST-\*\.xml"/u,
  );
  await assertPrintedLineInitializes(skippedMaven, mavenRes.answer.message);
});

test('V1.301 edge cases: quoted .NET paths, unverified Ruby/CMake guesses, and nested Python folders', async (t) => {
  // 1. .NET MTP and VSTest project paths with spaces round-trip cleanly without nested double quotes
  const mtpSpace = project(t, {
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    'tests/My Unit/Unit.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit.v3" Version="2.0.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'tests/My Unit/UnitTests.cs': 'public class UnitTests {}',
  });
  const mtpSpaceRes = await mtpSpace.init();
  assert.equal(mtpSpaceRes.exit, EXIT.refused);
  assert.match(mtpSpaceRes.answer.message, /--project '\.\/tests\/My Unit\/Unit\.Tests\.csproj'/u);
  await assertPrintedLineInitializes(mtpSpace, mtpSpaceRes.answer.message);
  assert.equal(mtpSpace.commands()[0]?.args?.[2], './tests/My Unit/Unit.Tests.csproj');

  const vstestSpace = project(t, {
    'Unit.sln': '',
    'test/A B/Unit.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
      '  <ItemGroup Condition="\'$(TargetFramework)\' == \'net8.0\'"><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'test/A B/UnitTests.cs': 'public class UnitTests {}',
  });
  const vstestSpaceRes = await vstestSpace.init();
  assert.equal(vstestSpaceRes.exit, EXIT.refused);
  assert.match(vstestSpaceRes.answer.message, /dotnet test '\.\/test\/A B\/Unit\.Tests\.csproj'/u);
  await assertPrintedLineInitializes(vstestSpace, vstestSpaceRes.answer.message);
  assert.equal(vstestSpace.commands()[0]?.args?.[1], './test/A B/Unit.Tests.csproj');

  // Path containing a single quote cannot safely nest inside single-quoted inner arg: suppress line
  const singleQuotePath = project(t, {
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    "tests/O'Brien/Unit.Tests.csproj": [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit.v3" Version="2.0.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    "tests/O'Brien/UnitTests.cs": 'public class UnitTests {}',
  });
  const sqRes = await singleQuotePath.init();
  assert.equal(sqRes.exit, EXIT.refused);
  assert.doesNotMatch(sqRes.answer.message, CONCRETE_LINE);

  // 2. Ruby nested Rakefile without Rake::TestTask (or with commented Rake::TestTask) never guesses rake test
  const rubyNoTestTask = project(t, {
    Gemfile: 'gem "minitest"\n',
    'unit/Rakefile': 'task :docs do\nend\n',
    'unit/test/foo_test.rb': 'require "minitest/autorun"\nclass Check < Minitest::Test; end\n',
  });
  const rubyNoTaskRes = await rubyNoTestTask.init();
  assert.equal(rubyNoTaskRes.exit, EXIT.refused);
  assert.doesNotMatch(rubyNoTaskRes.answer.message, /bundle exec rake test/u);

  const rubyCommentedTask = project(t, {
    Gemfile: 'gem "minitest"\n',
    'unit/Rakefile': '# Rake::TestTask.new do |t|\n# end\ntask :docs do\nend\n',
    'unit/test/foo_test.rb': 'require "minitest/autorun"\nclass Check < Minitest::Test; end\n',
  });
  const rubyCommentRes = await rubyCommentedTask.init();
  assert.equal(rubyCommentRes.exit, EXIT.refused);
  assert.doesNotMatch(rubyCommentRes.answer.message, /bundle exec rake test/u);

  // 3. CMake ignores commented and non-test add_executable targets, names only targets compiling the test file
  const cmakeAppOnly = project(t, {
    'CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.20)\nproject(Toy)\nadd_executable(app src/entry.cc)\n',
    'src/entry.cc': 'int main(){return 42;}\n',
    'tests/toy_test.cc': 'int main(){return 0;}\n',
  });
  const cmakeAppRes = await cmakeAppOnly.init();
  assert.equal(cmakeAppRes.exit, EXIT.refused);
  assert.doesNotMatch(cmakeAppRes.answer.message, /such as app/u);
  await assertPrintedLineInitializes(cmakeAppOnly, cmakeAppRes.answer.message);

  const cmakeCommented = project(t, {
    'CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.20)\nproject(Toy)\n# add_executable(removed tests/toy_test.cc)\n',
    'src/entry.cc': 'int main(){return 42;}\n',
    'tests/toy_test.cc': 'int main(){return 0;}\n',
  });
  const cmakeCommentRes = await cmakeCommented.init();
  assert.equal(cmakeCommentRes.exit, EXIT.refused);
  assert.doesNotMatch(cmakeCommentRes.answer.message, /such as removed/u);
  await assertPrintedLineInitializes(cmakeCommented, cmakeCommentRes.answer.message);

  // 4. Nested Python locks (root pyproject.toml + api/uv.lock Django or api/poetry.lock) include --test-folder api
  const nestedDjango = project(t, {
    'pyproject.toml': '[project]\nname = "root"\n',
    'api/uv.lock': 'version = 1\n[[package]]\nname = "django"\n',
    'api/pyproject.toml': '[project]\nname = "api"\ndependencies = ["django"]\n',
    'api/manage.py':
      '#!/usr/bin/env python\nfrom django.core.management import execute_from_command_line\n',
    'api/app/test_views.py':
      'from django.test import TestCase\nclass T(TestCase):\n  def test_ok(self): pass\n',
  });
  const nestedDjangoRes = await nestedDjango.init();
  assert.equal(nestedDjangoRes.exit, EXIT.refused);
  assert.match(nestedDjangoRes.answer.message, /--test-folder api/u);
  await assertPrintedLineInitializes(nestedDjango, nestedDjangoRes.answer.message);
  assert.equal(nestedDjango.commands()[0]?.cwd, 'api');

  const nestedPoetry = project(t, {
    'pyproject.toml': '[project]\nname = "root"\n',
    'api/poetry.lock': '[[package]]\nname = "x"\n',
    'api/pyproject.toml': '[tool.poetry]\nname = "toy"\nversion = "1.0.0"\n',
    'api/tests/test_one.py': 'def test_one(): pass\n',
  });
  const nestedPoetryRes = await nestedPoetry.init();
  assert.equal(nestedPoetryRes.exit, EXIT.refused);
  assert.match(nestedPoetryRes.answer.message, /--test-folder api/u);
  await assertPrintedLineInitializes(nestedPoetry, nestedPoetryRes.answer.message);
  assert.equal(nestedPoetry.commands()[0]?.cwd, 'api');
});
