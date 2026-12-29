// End-of-presets repository test account (`packages/cli/src/presets/account.ts`): verifies every
// Tier 1 external/unconfigured suite (Lua, Elixir, ShellSpec, Bats, Pester, OPA Rego, Robot,
// Cypress, Playwright, k6), Tier 2 uncovered `test/`/`tests/` folders, deduplication against preset
// commands and `notRun`, zero-noise guarantees on single-technology repositories, and a 240-seed
// randomized generator checking the core accounting invariant.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  accountForRepositoryTests,
  standaloneSuiteTitles,
  type AccountNotRun,
  type ObservedPreset,
} from '../src/presets/account.ts';
import { findProjects, notingNotRun, type TestsNotRun } from '../src/presets/index.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const goTest = 'package app\nimport "testing"\nfunc TestOk(t *testing.T) {}\n';

function pureAccount(files: Files, adapter: 'node' | 'python' | null = null) {
  const paths = Object.keys(files).sort();
  const read = (path: string) => files[path] ?? null;
  const notRun: TestsNotRun[] = [];
  const projects = notingNotRun(findProjects(paths), notRun);
  const commands: { technology: string; folder: string; count: number }[] = [];
  const withoutTests: { technology: string; folder: string }[] = [];
  let refused: string | null = null;
  for (const project of projects) {
    const prefix = project.folder === '.' ? '' : `${project.folder}/`;
    const subPaths =
      project.folder === '.'
        ? paths
        : paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
    const subRead = (p: string) => {
      const joined = project.folder === '.' ? p : joinPath(project.folder, p);
      return read(joined);
    };
    const answer = project.preset.commands({ paths: subPaths, read: subRead });
    if (typeof answer === 'string') {
      refused = answer;
    } else {
      if (answer.commands.length > 0) {
        commands.push({
          technology: project.preset.title,
          folder: project.folder,
          count: answer.commands.length,
        });
      }
      for (const empty of answer.withoutTests ?? []) {
        withoutTests.push({
          technology: project.preset.title,
          folder: project.folder === '.' ? empty : `${project.folder}/${empty}`,
        });
      }
    }
  }
  return { adapter, commands, withoutTests, notRun, refused };
}

function joinPath(base: string, rel: string): string {
  const parts = `${base}/${rel}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

async function runInit(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, files);
  const exit = await run(['init', '--repository', repo], host);
  return { exit, answer: JSON.parse(lines.at(-1)!) };
}

test('Tier 1 names every unconfigured suite beside Go (Lua, Elixir, ShellSpec, Bats, Pester, Rego, Robot, Cypress, Playwright, k6)', async (t) => {
  const files: Files = {
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'spec/router_spec.lua': 'describe("router", function() end)\n',
    'spec/yaml/cli_spec.yaml': 'specify cli:\n',
    'scripts/check_test.exs': 'defmodule CheckTest do use ExUnit.Case end\n',
    'shell/deploy_spec.sh': 'Describe "deploy" End\n',
    'ops/smoke.bats': '@test "ok" { true; }\n',
    'win/Deploy.Tests.ps1': 'Describe "Deploy" {}\n',
    'policy/auth_test.rego': 'package auth\ntest_allow { true }\n',
    'acceptance/login.robot': '*** Test Cases ***\nLogin Works\n    Log    ok\n',
    'acceptance/keywords.robot': '*** Keywords ***\nShared Step\n    Log    hi\n',
    'cypress/e2e/auth/login.cy.ts': 'describe("login", () => {});\n',
    'cypress/e2e/cart/add.cy.ts': 'describe("cart", () => {});\n',
    'cypress/support/commands.ts': 'export {};\n',
    'browser/playwright.config.ts': 'export default {};\n',
    'browser/tests/checkout.spec.ts': 'import { test } from "@playwright/test";\n',
    'pw-only/login.spec.ts': 'import { test, expect } from "@playwright/test";\n',
    'k6/lib/helper.js': 'export const url = "http://localhost";\n',
    'k6/load.js': 'import http from "k6/http";\nexport default function () {}\n',
    'perf/spike.k6.ts': 'import http from "k6/http";\n',
    'load/stress.js': 'import http from "k6/http";\n',
    'loadtest/script.js': 'import http from "k6/http";\n',
    'features/login.feature': 'Feature: Login\n  Scenario: Ok\n',
    'build/tests/a.tests.ps1': 'Describe "Build" {}\n',
    'bin/checks/smoke.bats': '@test "bin" { true; }\n',
    // Noise & ignored folders that must stay silent:
    'vendor/dep/ignored.bats': '@test "no" { true; }\n',
    'testdata/ignored.robot': '*** Test Cases ***\nNo\n',
    'examples/demo.k6.js': 'import http from "k6/http";\n',
    'src/JDK6Console.js': '// import http from "k6/http"\nexport const k6 = 1;\n',
    'scripts/build.js': '// import http from "k6/http"\nconsole.log("build");\n',
  };

  const { exit, answer } = await runInit(t, files);
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  const summary = (answer.notRun as AccountNotRun[]).map(({ technology, folder, file }) => [
    technology,
    folder,
    file,
  ]);
  assert.deepEqual(summary, [
    ['Bats', 'bin/checks', 'bin/checks/smoke.bats'],
    ['Bats', 'ops', 'ops/smoke.bats'],
    ['OPA Rego', 'policy', 'policy/auth_test.rego'],
    ['Pester', 'build/tests', 'build/tests/a.tests.ps1'],
    ['Pester', 'win', 'win/Deploy.Tests.ps1'],
    ['Lua', 'spec', 'spec/router_spec.lua'],
    ['Lua', 'spec/yaml', 'spec/yaml/cli_spec.yaml'],
    ['ShellSpec', 'shell', 'shell/deploy_spec.sh'],
    ['Robot Framework', 'acceptance', 'acceptance/login.robot'],
    ['Gherkin', 'features', 'features/login.feature'],
    ['Elixir', 'scripts', 'scripts/check_test.exs'],
    ['Cypress', 'cypress/e2e', 'cypress/e2e/auth/login.cy.ts'],
    ['Playwright', 'browser', 'browser/playwright.config.ts'],
    ['Playwright', 'pw-only', 'pw-only/login.spec.ts'],
    ['k6', 'k6', 'k6/load.js'],
    ['k6', 'load', 'load/stress.js'],
    ['k6', 'loadtest', 'loadtest/script.js'],
    ['k6', 'perf', 'perf/spike.k6.ts'],
  ]);
  // Cypress examples/support and Robot keyword-only resource file are excluded cleanly.
  assert.ok(!summary.some(([, , file]) => file === 'acceptance/keywords.robot'));
  assert.ok(!summary.some(([, , file]) => file === 'cypress/support/commands.ts'));
  assert.ok(!summary.some(([, , file]) => file === 'scripts/build.js'));
});

test('Tier 1 deduplicates against preset-owned Cypress, Playwright, and Elixir entries without suppressing unrelated folders', () => {
  // 1. Elixir mix.exs already names test/*_test.exs, while *_test.exs outside test/ is still caught.
  const elixirRes = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'svc/mix.exs': 'defmodule Svc.MixProject do end\n',
    'svc/test/svc_test.exs': 'defmodule SvcTest do use ExUnit.Case end\n',
    'svc/test/test_helper.exs': 'ExUnit.start()\n',
    'svc/extra/other_test.exs': 'defmodule OtherTest do use ExUnit.Case end\n',
  });
  assert.deepEqual(
    elixirRes.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Elixir', 'svc', 'svc/mix.exs'],
      ['Elixir', 'svc/extra', 'svc/extra/other_test.exs'],
    ],
  );

  // 2. Cypress already named by JavaScript preset produces zero duplicate Cypress lines,
  //    and root cypress.config.ts never hides an unrelated root tests/smoke.sh.
  const jsCypress = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'e2e:cypress': 'cypress open' },
      devDependencies: { vitest: '4.0.0', cypress: '15.0.0' },
    }),
    'cypress.config.ts': 'export default {};\n',
    'cypress/e2e/login.cy.ts': 'describe("login", () => {});\n',
    'src/sum.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'tests/smoke.sh': '#!/bin/sh\necho ok\n',
  });
  assert.equal(
    jsCypress.notRun.filter((e) => e.technology === 'Cypress').length,
    0,
    JSON.stringify(jsCypress.notRun),
  );
  assert.ok(
    jsCypress.notRun.some((e) => e.technology === 'JavaScript' && /cypress/iu.test(e.reason)),
    JSON.stringify(jsCypress.notRun),
  );
  assert.ok(
    jsCypress.notRun.some((e) => e.folder === 'tests' && e.file === 'tests/smoke.sh'),
    JSON.stringify(jsCypress.notRun),
  );

  // 3. Playwright already run by JavaScript preset produces zero Playwright notRun lines,
  //    and root playwright.config.ts never hides an unrelated tests/smoke.sh.
  const jsPlaywright = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.50.0' },
    }),
    'playwright.config.ts':
      'import { defineConfig } from "@playwright/test";\nexport default defineConfig({});\n',
    'e2e/login.spec.ts': 'import { test } from "@playwright/test";\n',
    'tests/smoke.sh': '#!/bin/sh\necho ok\n',
  });
  assert.equal(
    jsPlaywright.notRun.filter((e) => /playwright/iu.test(`${e.technology} ${e.reason}`)).length,
    0,
    JSON.stringify(jsPlaywright.notRun),
  );
  assert.ok(
    jsPlaywright.notRun.some((e) => e.folder === 'tests' && e.file === 'tests/smoke.sh'),
    JSON.stringify(jsPlaywright.notRun),
  );

  // 4. Root `app.cy.ts` does not swallow `sub/login.cy.ts`, and `cypress.config.ts` in `tests/`
  //    (Ombi shape) claims its `tests/cypress/**` files cleanly into one Cypress line.
  const ombiShape = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'tests/cypress.config.ts': 'export default {};\n',
    'tests/cypress/tests/api.spec.ts': 'describe("api", () => {});\n',
    'tests/cypress/integration/examples/actions.spec.js': 'describe("example", () => {});\n',
  });
  assert.deepEqual(
    ombiShape.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Cypress', 'tests', 'tests/cypress.config.ts']],
  );

  const rootAndSubCypress = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'app.cy.ts': 'describe("root", () => {});\n',
    'mobile/login.cy.ts': 'describe("mobile", () => {});\n',
  });
  assert.deepEqual(
    rootAndSubCypress.notRun.map(({ technology, folder }) => [technology, folder]),
    [
      ['Cypress', '.'],
      ['Cypress', 'mobile'],
    ],
  );
});

test('Tier 2 names uncovered test/ and tests/ folders, catches foreign tests inside covered folders, and ignores helpers/data/vendored trees', () => {
  // 1. Go project with uncovered tests/ (Python + Shell shebang) and integration/test/ (Ruby).
  const goWithUnrun = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'pkg/app_test.go': goTest,
    'tests/api/test_api.py': 'def test_ok():\n    pass\n',
    'tests/api/helper.py': 'x = 1\n',
    'cli/test/run_checks': '#!/usr/bin/env bash\necho ok\n',
    'cli/test/Makefile': 'all:\n',
    'integration/test/check_spec.rb': 'describe "x" do end\n',
    // Data/doc/helper-only test folders must stay silent:
    'docs-only/tests/README.md': '# Tests\n',
    'docs-only/tests/notes.txt': 'notes\n',
    'docs-only/tests/shot.png': 'png',
    'docs-only/tests/data.json': '{}',
    'helpers-only/tests/conftest.py': 'import pytest\n',
    'helpers-only/tests/test_helper.rb': 'module Helper; end\n',
    'src/main/java/com/app/test/Helper.java': 'class Helper {}\n',
    'src/App/Test/TestCase.php': '<?php class TestCase {}',
    'src/features/cart/cart.ts': 'export const x = 1;\n',
    'locales/it/messages.js': 'export const ok = "si";\n',
    '.github/tests/check.sh': '#!/bin/sh\necho gh\n',
  });
  assert.deepEqual(
    goWithUnrun.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Shell', 'cli/test', 'cli/test/run_checks'],
      ['Ruby', 'integration', 'integration/test/check_spec.rb'],
      ['Python', 'tests', 'tests/api/test_api.py'],
    ],
  );

  // 2. Covered `tests/` with an unmistakable foreign test file catches the foreign test folder,
  //    while a vendored harness (cJSON tests/unity/ shape) and helper script (bottle shape) stay silent.
  const mixedInTests = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'tests/unit_test.go': goTest,
    'tests/build_helper.sh': '#!/bin/sh\necho build\n',
    'tests/e2e/api_test.py': 'def test_api():\n    pass\n',
    'tests/unity/README.md': '# Unity\n',
    'tests/unity/test/spec/gen_spec.rb': 'describe "u" do end\n',
  });
  assert.deepEqual(
    mixedInTests.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Python', 'tests/e2e', 'tests/e2e/api_test.py']],
  );

  // 3. Nested Go module boundary: a root Go command and root Go build-tag notRun never hide an
  //    uncovered nested Go module's tests/ folder.
  const nestedGoGap = accountForRepositoryTests({
    paths: ['go.mod', 'app_test.go', 'it_test.go', 'sub/go.mod', 'sub/tests/sub_test.go'],
    read: () => null,
    observed: [
      {
        folder: '.',
        technology: 'Go',
        commands: [
          {
            name: 'go',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [
      {
        technology: 'Go',
        folder: '.',
        file: 'it_test.go',
        reason: 'requires build tag "integration", which default go test does not set',
      },
    ],
  });
  assert.deepEqual(
    nestedGoGap.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Go', 'sub/tests', 'sub/tests/sub_test.go']],
  );

  // Counterpart: `go -C sub test` covers `sub/tests/sub_test.go` (uber-go/zap shape).
  const nestedGoCovered = accountForRepositoryTests({
    paths: ['go.mod', 'app_test.go', 'sub/go.mod', 'sub/tests/sub_test.go'],
    read: () => null,
    observed: [
      {
        folder: '.',
        technology: 'Go',
        commands: [
          {
            name: 'go-1',
            tool: 'go',
            args: ['test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
          {
            name: 'go-2',
            tool: 'go',
            args: ['-C', 'sub', 'test', '-json', './...'],
            format: 'go-json',
            reports: 'stdout',
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(nestedGoCovered, []);

  // 4. Maven excluded module missing from both reports and notRun is caught, while included module is covered.
  const mavenObserved: ObservedPreset[] = [
    {
      folder: '.',
      technology: 'Java or Kotlin',
      commands: [
        {
          name: 'mvn',
          tool: 'mvn',
          args: ['verify'],
          format: 'junit-xml',
          reports: [
            {
              files: '{module}/target/surefire-reports/TEST-*.xml',
              modules: ['{module}/src/test/java/**/*Test.java', '!dropped'],
            },
          ],
        },
      ],
      withoutTests: [],
    },
  ];
  const mavenGap = accountForRepositoryTests({
    paths: [
      'pom.xml',
      'core/pom.xml',
      'core/src/test/java/CoreTest.java',
      'dropped/pom.xml',
      'dropped/src/test/java/DroppedTest.java',
    ],
    read: () => null,
    observed: mavenObserved,
    notRun: [],
  });
  assert.deepEqual(
    mavenGap.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Java or Kotlin', 'dropped/src/test', 'dropped/src/test/java/DroppedTest.java']],
  );
});

test('READING-617 cures: unknown endings in test folders, expanded folder names, standalone unmistakable tests, test-data ignores, Python testpaths, and Rust workspace members', () => {
  // Point 1: unknown file endings in test folders are named as Other, skipping docs/pics/helpers.
  const unknownEndings = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'r/tests/testthat/test-foo.R': 'test_that("ok", {})\n',
    'jl/test/runtests.jl': 'using Test\n',
    'hs/test/Spec.hs': 'main = putStrLn "ok"\n',
    'gl/test/x_test.gleam': 'pub fn x_test() {}\n',
    'n/tests/tfoo.nim': 'assert true\n',
    'infra/tests/main.tftest.hcl': 'run "ok" {}\n',
    'chart/tests/deployment_test.yaml': 'suite: deploy\n',
    'db/tests/001_schema.sql': 'SELECT 1;\n',
    'dbt/tests/assert_positive.sql': 'SELECT 1;\n',
    'tests/api.http': 'GET http://example.test\n',
    'api-client/tests/x.bru': 'meta { name: x }\n',
    'vim/test/x.vader': 'Execute (ok):\n',
    'el/test/foo-test.el': '(ert-deftest foo () t)\n',
    'roles/x/tests/test.yml': '- hosts: localhost\n',
    'only-pics/tests/logo.png': 'png',
    'only-docs/tests/guide.txt': 'hi\n',
    'only-helpers/tests/helper.nim': 'let x = 1\n',
  });
  assert.deepEqual(
    unknownEndings.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Other', 'api-client/tests', 'api-client/tests/x.bru'],
      ['Other', 'chart/tests', 'chart/tests/deployment_test.yaml'],
      ['Other', 'db/tests', 'db/tests/001_schema.sql'],
      ['Other', 'dbt/tests', 'dbt/tests/assert_positive.sql'],
      ['Other', 'el/test', 'el/test/foo-test.el'],
      ['Other', 'gl/test', 'gl/test/x_test.gleam'],
      ['Other', 'hs/test', 'hs/test/Spec.hs'],
      ['Other', 'infra/tests', 'infra/tests/main.tftest.hcl'],
      ['Other', 'jl/test', 'jl/test/runtests.jl'],
      ['Other', 'n/tests', 'n/tests/tfoo.nim'],
      ['Other', 'r/tests', 'r/tests/testthat/test-foo.R'],
      ['Other', 'roles/x/tests', 'roles/x/tests/test.yml'],
      ['Other', 'tests', 'tests/api.http'],
      ['Other', 'vim/test', 'vim/test/x.vader'],
    ],
  );

  // Point 2: expanded test folders (spec/specs/e2e/integration/it/acceptance/features),
  // unmistakable test names anywhere outside ignored places, and *.feature.
  const expanded = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'e2e/test_flow.py': 'from playwright.sync_api import sync_playwright\n',
    'spec/run.sh': '#!/bin/sh\necho ok\n',
    'integration/check.lua': 'assert(true)\n',
    'it/cases.py': 'assert True\n',
    'scripts/test_release.py': 'def test_rel(): pass\n',
    'tools/check_test.py': 'def test_check(): pass\n',
    'tools/gen.test.ts': 'test("gen", () => {});\n',
    'rb/spec/foo_spec.rb': 'describe "foo" do end\n',
    'cs/Foo.Tests/FooTests.cs': 'class FooTests {}\n',
    'cr/spec/foo_spec.cr': 'describe "cr" do end\n',
    'features/login.feature': 'Feature: Login\n',
    'acceptance/x.feature': 'Feature: Accept\n',
  });
  assert.deepEqual(
    expanded.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Gherkin', 'acceptance', 'acceptance/x.feature'],
      ['Gherkin', 'features', 'features/login.feature'],
      ['Other', 'cr/spec', 'cr/spec/foo_spec.cr'],
      ['Python', 'e2e', 'e2e/test_flow.py'],
      ['Lua', 'integration', 'integration/check.lua'],
      ['Python', 'it', 'it/cases.py'],
      ['Ruby', 'rb/spec', 'rb/spec/foo_spec.rb'],
      ['Shell', 'spec', 'spec/run.sh'],
      ['.NET', 'cs/Foo.Tests', 'cs/Foo.Tests/FooTests.cs'],
      ['Python', 'scripts', 'scripts/test_release.py'],
      ['Python', 'tools', 'tools/check_test.py'],
      ['JavaScript', 'tools', 'tools/gen.test.ts'],
    ],
  );

  // Should 2: resources/data/assets/golden/snapshots below a test folder stay quiet,
  // while real foreign tests outside those data subfolders are still named.
  const mavenData = pureAccount({
    'pom.xml': '<project/>',
    'src/test/java/AppTest.java': '@Test void ok() {}',
    'src/test/resources/scripts/check_test.py': 'def test_data(): pass\n',
    'src/test/resources/data/test_input.sh': '#!/bin/sh\n',
    'src/test/resources/policy/authz_test.rego': 'package auth\n',
    'src/test/js/widget.test.js': 'test("w", () => {});\n',
  });
  assert.deepEqual(
    mavenData.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'src/test/js', 'src/test/js/widget.test.js']],
  );

  const pythonDataAndTestpaths = pureAccount({
    'pyproject.toml': '[project]\nname = "app"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'tests/test_app.py': 'def test_ok(): pass\n',
    'tests/data/sample_test.go': goTest,
    'tests/data/Widget.test.tsx': 'test("w", () => {});\n',
    'tests/golden/check_test.py': 'def test_g(): pass\n',
    'services/b/tests/test_b.py': 'def test_b(): pass\n',
  });
  assert.deepEqual(
    pythonDataAndTestpaths.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Python', 'services/b/tests', 'pyproject.toml']],
  );

  // Should 1 (Rust workspace): a crate outside workspace members is not covered by root nextest.
  const rustOutside = accountForRepositoryTests({
    paths: [
      'Cargo.toml',
      'crates/a/Cargo.toml',
      'crates/a/tests/a.rs',
      'tools/b/Cargo.toml',
      'tools/b/tests/t.rs',
    ],
    read: (p) =>
      p === 'Cargo.toml' ? '[workspace]\nmembers = ["crates/*"]\n' : '[package]\nname = "x"\n',
    observed: [
      {
        folder: '.',
        technology: 'Rust',
        commands: [
          {
            name: 'rust-1',
            tool: 'cargo',
            args: ['nextest', 'run', '--workspace'],
            format: 'junit-xml',
            reports: [{ files: 'target/nextest/ci/junit.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    rustOutside.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Rust', 'tools/b/tests', 'tools/b/tests/t.rs']],
  );

  // Second-look point: non-code spec/features files, shell launchers outside test folders, and
  // helper/migration stems outside test folders stay silent while real tests stay named.
  const secondLook = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    // Row 1: spec/specs/features with non-code files stay silent; e2e and test/tests still catch unknown endings.
    'spec/openapi.yaml': 'openapi: 3.1.0\n',
    'specs/api.proto': 'syntax = "proto3";\n',
    'spec/grammar.ebnf': 'rule = "a";\n',
    'features/flags.yaml': 'flag: true\n',
    'e2e/docker-compose.yml': 'services: {}\n',
    // Row 2: shell test launchers outside test folders stay silent; inside a test folder stays named.
    'scripts/test_all.sh': '#!/bin/sh\ngo test ./...\n',
    'hack/e2e_test.sh': '#!/bin/sh\n',
    'ci/integration_test.sh': '#!/bin/sh\n',
    // Row 3: helper stems and _test.sql/_test.yaml outside test folders stay silent; real scripts stay named.
    'migrations/001_test.sql': 'SELECT 1;\n',
    'deploy/app_test.yaml': 'env: dev\n',
    'scripts/test_release.py': 'def test_rel(): pass\n',
    'tools/check_test.py': 'def test_check(): pass\n',
    'tools/gen.test.ts': 'test("gen", () => {});\n',
  });
  assert.deepEqual(
    secondLook.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Other', 'e2e', 'e2e/docker-compose.yml'],
      ['Python', 'scripts', 'scripts/test_release.py'],
      ['Python', 'tools', 'tools/check_test.py'],
      ['JavaScript', 'tools', 'tools/gen.test.ts'],
    ],
  );

  // Row 3 Python counterpart: src/x/test_utils.py beside testpaths = ["tests"] stays silent.
  const pyHelperOutside = pureAccount({
    'pyproject.toml': '[project]\nname = "app"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'tests/test_app.py': 'def test_ok(): pass\n',
    'src/x/test_utils.py': 'def helper(): return 1\n',
    'src/x/test_helpers.py': 'def helper2(): return 2\n',
    'src/x/test_support.py': 'def helper3(): return 3\n',
    'src/x/test_data.py': 'DATA = {}\n',
    'src/x/test_settings.py': 'DEBUG = True\n',
    'src/x/test_config.py': 'CFG = {}\n',
    'src/x/test_base.py': 'class Base: pass\n',
  });
  assert.deepEqual(pyHelperOutside.notRun, []);
});

test('READING-617 08:53Z: commands with cwd below tests/ stay silent across every technology while sibling Playwright in test/ui is still named', async (t) => {
  const appCsproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>\n';
  const testCsproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>' +
    '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0"/>' +
    '<PackageReference Include="xunit" Version="2.9.2"/>' +
    '<PackageReference Include="xunit.runner.visualstudio" Version="2.8.2"/></ItemGroup></Project>\n';

  // 1. Exact .NET shape from 08:53Z: CalcTests.cs and T.cs with [Fact] / [Xunit.Fact] emit zero notRun.
  for (const [fileName, source] of [
    [
      'tests/App.Tests/CalcTests.cs',
      'using Xunit;\npublic class CalcTests { [Fact] public void Ok() {} }\n',
    ],
    ['tests/App.Tests/T.cs', 'public class T { [Xunit.Fact] public void Ok() {} }\n'],
  ] as const) {
    const res = await runInit(t, {
      'src/App/App.csproj': appCsproj,
      'tests/App.Tests/App.Tests.csproj': testCsproj,
      [fileName]: source,
    });
    assert.equal(res.exit, EXIT.passed, fileName);
    assert.equal(res.answer.notRun, undefined, `${fileName}: ${JSON.stringify(res.answer.notRun)}`);
  }

  // 2. Beside the same .NET project, test/ui with package.json + Playwright is still named once.
  const withUi = await runInit(t, {
    'src/App/App.csproj': appCsproj,
    'tests/App.Tests/App.Tests.csproj': testCsproj,
    'tests/App.Tests/CalcTests.cs':
      'using Xunit;\npublic class CalcTests { [Fact] public void Ok() {} }\n',
    'test/ui/package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.50.0' } }),
    'test/ui/playwright.config.ts': 'export default {};\n',
    'test/ui/login.spec.ts': 'import { test } from "@playwright/test";\n',
  });
  assert.equal(withUi.exit, EXIT.passed, JSON.stringify(withUi.answer));
  assert.ok(
    (withUi.answer.notRun as AccountNotRun[]).some(
      (entry) => entry.technology === 'Playwright' && entry.folder === 'test/ui',
    ),
    JSON.stringify(withUi.answer.notRun),
  );
  assert.ok(
    !(withUi.answer.notRun as AccountNotRun[]).some((entry) => entry.technology === '.NET'),
    JSON.stringify(withUi.answer.notRun),
  );

  // 3. Every technology whose command carries a cwd below tests/ stays silent for its own files.
  const rows: readonly {
    readonly label: string;
    readonly paths: readonly string[];
    readonly observed: readonly ObservedPreset[];
  }[] = [
    {
      label: '.NET',
      paths: ['tests/App.Tests/App.Tests.csproj', 'tests/App.Tests/CalcTests.cs'],
      observed: [
        {
          folder: 'tests/App.Tests',
          technology: '.NET',
          commands: [
            {
              name: 'dotnet-1',
              cwd: 'tests/App.Tests',
              tool: 'dotnet',
              args: ['test', './App.Tests.csproj'],
              format: 'trx',
              reports: [{ files: '{reports}/dotnet-1.trx' }],
            },
          ],
          withoutTests: [],
        },
      ],
    },
    {
      label: 'Go',
      paths: ['tests/svc/go.mod', 'tests/svc/svc_test.go'],
      observed: [
        {
          folder: 'tests/svc',
          technology: 'Go',
          commands: [
            {
              name: 'go-1',
              cwd: 'tests/svc',
              tool: 'go',
              args: ['test', '-json', './...'],
              format: 'go-json',
              reports: 'stdout',
            },
          ],
          withoutTests: [],
        },
      ],
    },
    {
      label: 'Java or Kotlin',
      paths: ['tests/svc/pom.xml', 'tests/svc/src/test/java/AppTest.java'],
      observed: [
        {
          folder: 'tests/svc',
          technology: 'Java or Kotlin',
          commands: [
            {
              name: 'maven-1',
              cwd: 'tests/svc',
              tool: 'mvn',
              args: ['verify'],
              format: 'junit-xml',
              reports: [{ files: 'target/surefire-reports/TEST-*.xml' }],
            },
          ],
          withoutTests: [],
        },
      ],
    },
    {
      label: 'JavaScript',
      paths: ['tests/web/package.json', 'tests/web/sum.test.ts'],
      observed: [
        {
          folder: 'tests/web',
          technology: 'JavaScript',
          commands: [
            {
              name: 'vitest-1',
              cwd: 'tests/web',
              tool: 'npx',
              args: ['vitest', 'run'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/vitest.xml' }],
            },
          ],
          withoutTests: [],
        },
      ],
    },
    {
      label: 'Python',
      paths: ['tests/py/pyproject.toml', 'tests/py/test_app.py'],
      observed: [
        {
          folder: 'tests/py',
          technology: 'Python',
          commands: [
            {
              name: 'pytest-1',
              cwd: 'tests/py',
              tool: 'pytest',
              args: [],
              format: 'junit-xml',
              reports: [{ files: '{reports}/pytest.xml' }],
            },
          ],
          withoutTests: [],
        },
      ],
    },
    {
      label: 'Rust',
      paths: ['tests/crate/Cargo.toml', 'tests/crate/tests/it.rs'],
      observed: [
        {
          folder: 'tests/crate',
          technology: 'Rust',
          commands: [
            {
              name: 'rust-1',
              cwd: 'tests/crate',
              tool: 'cargo',
              args: ['nextest', 'run'],
              format: 'junit-xml',
              reports: [{ files: 'target/nextest/ci/junit.xml' }],
            },
          ],
          withoutTests: [],
        },
      ],
    },
  ];
  for (const row of rows) {
    assert.deepEqual(
      accountForRepositoryTests({
        paths: row.paths,
        read: () => null,
        observed: row.observed,
        notRun: [],
      }),
      [],
      `${row.label} with cwd below tests/ must stay silent`,
    );
  }
});

test('standalone unconfigured suites refuse init naming the suite without saying "but no test", while empty playwright.config stays unknown', async (t) => {
  assert.deepEqual(standaloneSuiteTitles(['playwright.config.ts']), []);
  assert.deepEqual(standaloneSuiteTitles(['playwright.config.ts', 'e2e/login.spec.ts']), [
    'Playwright',
  ]);
  assert.deepEqual(standaloneSuiteTitles(['acceptance/login.robot']), ['Robot Framework']);
  assert.deepEqual(standaloneSuiteTitles(['features/login.feature']), ['Gherkin']);
  assert.deepEqual(standaloneSuiteTitles(['k6/load.js']), ['k6']);
  assert.deepEqual(standaloneSuiteTitles(['scripts/app_test.exs']), ['Elixir']);

  for (const [label, files, expected] of [
    [
      'Lua',
      { 'spec/app_spec.lua': 'describe("ok", function() end)\n' },
      /Found Lua in the repository root\. Temrax has no preset for Lua yet\. Check which Lua test runner.*busted with --output=junit.*--test-command and --test-reports\./u,
    ],
    [
      'Robot',
      { 'acceptance/login.robot': '*** Test Cases ***\nOk\n' },
      /Found Robot Framework in the repository root\. Temrax has no preset for Robot Framework yet\./u,
    ],
    [
      'Gherkin',
      { 'features/login.feature': 'Feature: Login\n' },
      /Found Gherkin in the repository root\. Temrax has no preset for Gherkin yet\./u,
    ],
    [
      'k6',
      { 'k6/load.js': 'import http from "k6/http";\n' },
      /Found k6 in the repository root\. Temrax has no preset for k6 yet\./u,
    ],
    [
      'Cypress',
      { 'cypress/e2e/login.cy.ts': 'describe("x", () => {});\n' },
      /Found Cypress in the repository root\. Temrax has no preset for Cypress yet\./u,
    ],
    [
      'Elixir without mix.exs',
      { 'scripts/app_test.exs': 'defmodule A do end\n' },
      /Found Elixir in the repository root\. Temrax has no preset for Elixir yet\./u,
    ],
  ] as const) {
    const res = await runInit(t, files);
    assert.equal(res.exit, EXIT.refused, label);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), expected, label);
    assert.doesNotMatch(String(res.answer.message), /but no test/u, label);
  }
});

test('240-seed generator: every accountable test folder is run or named in one line, and single-tech repos stay silent', () => {
  let state = 0x5eed125;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const pick = <T>(items: readonly T[]): T => items[next() % items.length]!;
  const chance = (pct: number) => next() % 100 < pct;

  const baseStacks: readonly { readonly name: string; readonly files: Files }[] = [
    {
      name: 'go',
      files: { 'go.mod': 'module example.com/gen\ngo 1.24\n', 'pkg/app_test.go': goTest },
    },
    {
      name: 'maven',
      files: { 'pom.xml': '<project/>', 'src/test/java/AppTest.java': '@Test void ok() {}' },
    },
    {
      name: 'python',
      files: {
        'pyproject.toml': '[project]\nname = "gen"\n',
        'tests/test_app.py': 'def test_ok(): pass\n',
      },
    },
    {
      name: 'node',
      files: {
        'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
        'test/app.test.js': 'import test from "node:test"; test("ok", () => {});\n',
      },
    },
    {
      name: 'php',
      files: {
        'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
        'phpunit.xml': '<phpunit/>',
        'tests/AppTest.php': '<?php class AppTest {}',
      },
    },
  ];

  // First check every single-tech base stack emits zero notRun lines, even with ignored noise.
  for (const base of baseStacks) {
    const clean = pureAccount({
      ...base.files,
      'vendor/x/ignored.bats': '@test "no" { true; }\n',
      'testdata/ignored_spec.lua': 'describe("no", function() end)\n',
      'docs/tests/guide.sh': '#!/bin/sh\n',
      'fixtures/e2e/login.cy.ts': 'describe("no", () => {});\n',
    });
    assert.equal(clean.refused, null, base.name);
    assert.deepEqual(clean.notRun, [], `${base.name} should stay silent`);
  }

  interface PlantedSuite {
    readonly technology: string;
    readonly folder: string;
    readonly files: Files;
  }

  const suitePool: readonly PlantedSuite[] = [
    {
      technology: 'Bats',
      folder: 'ops/bats',
      files: { 'ops/bats/cli.bats': '@test "ok" { true; }\n' },
    },
    { technology: 'OPA Rego', folder: 'opa', files: { 'opa/auth_test.rego': 'package auth\n' } },
    { technology: 'Pester', folder: 'ps', files: { 'ps/App.Tests.ps1': 'Describe "App" {}\n' } },
    {
      technology: 'Lua',
      folder: 'lua-spec',
      files: { 'lua-spec/app_spec.lua': 'describe("a", function() end)\n' },
    },
    {
      technology: 'ShellSpec',
      folder: 'sh-spec',
      files: { 'sh-spec/cli_spec.sh': 'Describe "c" End\n' },
    },
    {
      technology: 'Robot Framework',
      folder: 'robot',
      files: { 'robot/app.robot': '*** Test Cases ***\nOk\n' },
    },
    { technology: 'Elixir', folder: 'ex', files: { 'ex/app_test.exs': 'defmodule A do end\n' } },
    {
      technology: 'Cypress',
      folder: 'cypress/e2e',
      files: { 'cypress/e2e/app.cy.ts': 'describe("a", () => {});\n' },
    },
    {
      technology: 'Playwright',
      folder: 'pw',
      files: {
        'pw/playwright.config.ts': 'export default {};\n',
        'pw/login.spec.ts': 'import { test } from "@playwright/test";\n',
      },
    },
    { technology: 'k6', folder: 'k6', files: { 'k6/load.js': 'import http from "k6/http";\n' } },
    {
      technology: 'Gherkin',
      folder: 'features',
      files: { 'features/login.feature': 'Feature: Login\n' },
    },
    {
      technology: 'Shell',
      folder: 'smoke-sh/tests',
      files: { 'smoke-sh/tests/smoke.sh': '#!/bin/sh\necho ok\n' },
    },
    {
      technology: 'Ruby',
      folder: 'smoke/test',
      files: { 'smoke/test/api_spec.rb': 'describe "api" do end\n' },
    },
    {
      technology: 'Other',
      folder: 'infra/tests',
      files: { 'infra/tests/main.tftest.hcl': 'run "ok" {}\n' },
    },
    {
      technology: 'Ruby',
      folder: 'scripts',
      files: { 'scripts/release_spec.rb': 'describe "rel" do end\n' },
    },
  ];

  for (let seed = 0; seed < 240; seed += 1) {
    const base = pick(baseStacks);
    const files: Record<string, string> = { ...base.files };
    const planted: PlantedSuite[] = [];
    for (const suite of suitePool) {
      if (chance(30)) {
        planted.push(suite);
        Object.assign(files, suite.files);
      }
    }
    if (chance(40)) files['vendor/noise/a.bats'] = '@test "v" { true; }\n';
    if (chance(40)) files['empty-docs/tests/README.md'] = '# docs\n';

    const result = pureAccount(files);
    assert.equal(result.refused, null, `seed ${seed} (${base.name}) refused unexpectedly`);

    // 1. Every planted suite folder must be named in notRun with matching technology and folder.
    for (const suite of planted) {
      const matches = result.notRun.filter(
        (entry) => entry.technology === suite.technology && entry.folder === suite.folder,
      );
      assert.equal(
        matches.length,
        1,
        `seed ${seed} (${base.name}): expected exactly 1 notRun for ${suite.technology} in ${suite.folder}, got ${JSON.stringify(result.notRun)}`,
      );
    }

    // 2. No extra unexpected entries and no duplicate (technology, folder) keys.
    assert.equal(
      result.notRun.length,
      planted.length,
      `seed ${seed} (${base.name}): count mismatch ${JSON.stringify(result.notRun)}`,
    );
    const keys = new Set(result.notRun.map((e) => `${e.technology}\0${e.folder}`));
    assert.equal(keys.size, result.notRun.length, `seed ${seed}: duplicate keys`);
  }
});

test('V1.148 Cause A & B: side-preset refusals still run the account, partial notRun never silences other folders, and refused manifests respect workspace boundaries', () => {
  // Mixed PHP + refused root JS + separate nested ui/package.json + sibling PHP demo/tests:
  // account runs even though JS refused, names sibling PHP and non-workspace ui/tests, and does
  // not duplicate root tests/js (which belongs to the refused root package.json).
  const mixedRefused = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'pestphp/pest': '3.0.0' } }),
    'phpunit.xml.dist':
      '<phpunit><testsuites><testsuite name="Unit"><directory>./tests/src/</directory></testsuite></testsuites></phpunit>\n',
    'tests/src/AppTest.php': '<?php class AppTest {}',
    'apps/demo/composer.json': JSON.stringify({ 'require-dev': { 'pestphp/pest': '3.0.0' } }),
    'apps/demo/tests/DemoTest.php': '<?php class DemoTest {}',
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { 'test:js': 'node --test tests/js/*.test.js && node tests/js/build.js' },
    }),
    'tests/js/root.test.js': 'import test from "node:test"; test("r", () => {});\n',
    'packages/ws/package.json': JSON.stringify({ name: '@app/ws' }),
    'packages/ws/tests/ws.test.js': 'import test from "node:test"; test("w", () => {});\n',
    'ui/package.json': JSON.stringify({ name: 'ui', scripts: { test: 'node --test' } }),
    'ui/tests/button.test.mjs': 'import test from "node:test"; test("b", () => {});\n',
  });
  assert.notEqual(mixedRefused.refused, null);
  assert.deepEqual(
    mixedRefused.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['PHP', 'apps/demo/tests', 'apps/demo/tests/DemoTest.php'],
      ['JavaScript', 'ui/tests', 'ui/tests/button.test.mjs'],
    ],
  );

  // Quiet twin: pure refusal with zero observed commands emits no extra account lines.
  const pureRefusal = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'node run-custom.js' },
    }),
    'tests/a.test.js': 'test("a", () => {});\n',
  });
  assert.notEqual(pureRefusal.refused, null);
  assert.deepEqual(pureRefusal.notRun, []);

  // Partial single-script notRun at root never silences uncovered scripts/ or test/ folders.
  const partialNotRun = accountForRepositoryTests({
    paths: ['package.json', 'lib/package.json', 'lib/a.test.ts', 'scripts/diff.spec.ts'],
    read: () => JSON.stringify({ scripts: { test: 'bun test' } }),
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'bun-lib',
            tool: 'bun',
            args: ['--silent', '--cwd', 'lib', 'run', 'test'],
            format: 'junit-xml',
            reports: [{ files: '{reports}/bun-lib.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [
      {
        technology: 'JavaScript',
        folder: '.',
        file: 'package.json',
        reason: 'has a separate "postinstall" script that Temrax does not run automatically',
      },
      {
        technology: 'JavaScript',
        folder: '.',
        file: 'package.json',
        reason:
          'runs interactive or debug mode in its separate "test:watch" script, not in automated tests',
      },
    ],
  });
  assert.deepEqual(
    partialNotRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'scripts', 'scripts/diff.spec.ts']],
  );
});

test('V1.148 Cause C: JS target dir, Playwright testDir, Jest config, node --test args, and PHP testsuites verify file-level coverage with quiet twins', () => {
  // 1. Playwright config with literal testDir covers only tests/visual and collapses uncovered
  //    tests/ + tests/plugins/ + tests/providers/ into one tests line.
  const pwFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { 'test:visual': 'playwright test --config=playwright.visual.config.mjs' },
    }),
    'playwright.visual.config.mjs':
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests/visual' });\n",
    'tests/visual/page.spec.mjs': 'import { test } from "@playwright/test";\n',
    'tests/alpha.test.mjs': 'import test from "node:test"; test("a", () => {});\n',
    'tests/plugins/p.test.mjs': 'import test from "node:test"; test("p", () => {});\n',
    'tests/providers/q.test.mjs': 'import test from "node:test"; test("q", () => {});\n',
  };
  const pwObserved: ObservedPreset[] = [
    {
      folder: '.',
      technology: 'JavaScript',
      commands: [
        {
          name: 'playwright',
          tool: 'npm',
          args: ['--silent', 'run', 'test:visual', '--', '--reporter=junit'],
          format: 'junit-xml',
          reports: 'stdout',
        },
      ],
      withoutTests: [],
    },
  ];
  const pwGap = accountForRepositoryTests({
    paths: Object.keys(pwFiles).sort(),
    read: (p) => pwFiles[p] ?? null,
    observed: pwObserved,
    notRun: [],
  });
  assert.deepEqual(
    pwGap.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'tests', 'tests/alpha.test.mjs']],
  );

  // Quiet twin: Playwright testDir covering ./tests stays completely silent.
  const pwQuietFiles: Files = {
    ...pwFiles,
    'playwright.visual.config.mjs': "export default { testDir: './tests' };\n",
  };
  assert.deepEqual(
    accountForRepositoryTests({
      paths: Object.keys(pwQuietFiles).sort(),
      read: (p) => pwQuietFiles[p] ?? null,
      observed: pwObserved,
      notRun: [],
    }),
    [],
  );

  // 2. Jest testRegex/roots + node --test positionals catch test/runtime while keeping unit/e2e/ui quiet.
  const jestFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'jest',
        'test:e2e': 'jest --config ./test/jest-e2e.json',
      },
      jest: { testRegex: '.*\\.spec\\.ts$' },
    }),
    'test/jest-e2e.json': JSON.stringify({
      roots: ['<rootDir>/test/e2e'],
      testRegex: '.e2e-spec.ts$',
    }),
    'test/unit/app.spec.ts': 'test("u", () => {});\n',
    'test/e2e/api.e2e-spec.ts': 'test("e", () => {});\n',
    'test/ui/panel.test.cjs': 'test("ui", () => {});\n',
    'test/runtime/ci.test.cjs': 'test("rt", () => {});\n',
  };
  const jestObserved: ObservedPreset[] = [
    {
      folder: '.',
      technology: 'JavaScript',
      commands: [
        {
          name: 'jest',
          tool: 'npm',
          args: ['--silent', 'run', 'test', '--', '--json'],
          format: 'jest-json',
          reports: [{ files: '{reports}/jest.json' }],
        },
        {
          name: 'jest-e2e',
          tool: 'npm',
          args: ['--silent', 'run', 'test:e2e', '--', '--json'],
          format: 'jest-json',
          reports: [{ files: '{reports}/jest-e2e.json' }],
        },
        {
          name: 'node-ui',
          tool: 'node',
          args: [
            '--test-reporter=junit',
            '--test-reporter-destination={reports}/ui.xml',
            '--test',
            'test/ui/*.test.cjs',
          ],
          format: 'junit-xml',
          reports: [{ files: '{reports}/ui.xml' }],
        },
      ],
      withoutTests: [],
    },
  ];
  const jestGap = accountForRepositoryTests({
    paths: Object.keys(jestFiles).sort(),
    read: (p) => jestFiles[p] ?? null,
    observed: jestObserved,
    notRun: [],
  });
  assert.deepEqual(
    jestGap.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'test/runtime', 'test/runtime/ci.test.cjs']],
  );

  // Quiet twin: jest.config.js with `**/tests/**/*.test.js` glob string survives comment stripping.
  const jestGlobFiles: Files = {
    'package.json': JSON.stringify({ scripts: { test: 'jest' } }),
    'jest.config.js':
      "// pattern comment\nmodule.exports = { testMatch: ['**/tests/**/*.test.js'] };\n",
    'tests/e2e/flow.test.js': 'test("ok", () => {});\n',
  };
  assert.deepEqual(
    accountForRepositoryTests({
      paths: Object.keys(jestGlobFiles).sort(),
      read: (p) => jestGlobFiles[p] ?? null,
      observed: [
        {
          folder: '.',
          technology: 'JavaScript',
          commands: [
            {
              name: 'jest',
              tool: 'npm',
              args: ['--silent', 'run', 'test', '--', '--json'],
              format: 'jest-json',
              reports: [{ files: '{reports}/jest.json' }],
            },
          ],
          withoutTests: [],
        },
      ],
      notRun: [],
    }),
    [],
  );

  // 3. PHPUnit `<testsuites>` with wildcard directories covers Symfony-style nested component
  //    Tests/ (even with nested composer.json) and ignores PHP library *Test.php files under src/
  //    or bare Test.php, while catching suites outside `<testsuites>` or listed in `<exclude>`.
  const phpWildcard = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist':
      '<phpunit><testsuites><testsuite name="all"><directory>./src/Pkg/*/Tests/</directory></testsuite></testsuites></phpunit>\n',
    'src/Pkg/A/composer.json': '{}',
    'src/Pkg/A/Tests/ATest.php': '<?php class ATest {}',
    'src/Illuminate/Attributes/UnitTest.php': '<?php class UnitTest {}',
    'app/Notifications/Test.php': '<?php class Test {}',
  });
  assert.deepEqual(phpWildcard.notRun, []);

  const phpNarrowSuite = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit><testsuites><testsuite name="unit">',
      '  <directory>./tests/unit</directory>',
      '  <exclude>./tests/unit/slow</exclude>',
      '</testsuite></testsuites></phpunit>',
    ].join('\n'),
    'tests/unit/FastTest.php': '<?php class FastTest {}',
    'tests/unit/slow/SlowTest.php': '<?php class SlowTest {}',
    'tests/integration/ApiTest.php': '<?php class ApiTest {}',
  });
  assert.deepEqual(
    phpNarrowSuite.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['PHP', 'tests/integration', 'tests/integration/ApiTest.php'],
      ['PHP', 'tests/unit/slow', 'tests/unit/slow/SlowTest.php'],
    ],
  );
});

test('PHPUnit exclusions apply only to their own suite', () => {
  const unit =
    '<testsuite name="unit"><directory>tests</directory><exclude>tests/Feature</exclude></testsuite>';
  const feature = '<testsuite name="feature"><directory>tests/Feature</directory></testsuite>';
  const single = '<testsuite name="one"><file>tests/Feature/ApiTest.php</file></testsuite>';
  const omitted = (suites: string) =>
    pureAccount({
      'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
      'phpunit.xml': `<phpunit><testsuites>${suites}</testsuites></phpunit>`,
      'tests/Unit/CartTest.php': '<?php class CartTest {}',
      'tests/Feature/ApiTest.php': '<?php class ApiTest {}',
      'tests/Feature/Slow/LiveTest.php': '<?php class LiveTest {}',
    }).notRun.map(({ file }) => file);

  assert.deepEqual(omitted(unit + feature), []);
  for (const filter of ['suffix="ApiTest.php"', "prefix='Api'"]) {
    assert.deepEqual(omitted(unit + feature.replace('<directory>', '<directory ' + filter + '>')), [
      'tests/Feature/Slow/LiveTest.php',
    ]);
  }
  assert.deepEqual(omitted(single + unit), ['tests/Feature/Slow/LiveTest.php']);
});

test('V1.148 Cause D, E, F: .github explicit tests, nested test-folder package.json, XcodeGen project.yml, PHPUnit excluded groups, and PowerShell test scripts (with quiet twins)', () => {
  // Cause D: explicit test files under .github/ are named even with root Vitest, while
  // .github/workflows/, .github/fixtures/, and explicit `node --test .github/...` stay quiet.
  const ghUncovered = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'src/app.test.ts': 'test("a", () => {});\n',
    '.github/barista/scripts/post.test.ts': 'test("p", () => {});\n',
    '.github/scripts/audit.test.mjs': 'test("a", () => {});\n',
    '.github/workflows/test_matrix.py': 'def test_m(): pass\n',
    '.github/fixtures/sample.test.ts': 'test("f", () => {});\n',
    '.venv/lib/test_dep.py': 'def test_dep(): pass\n',
    'venv/lib/test_dep.py': 'def test_dep(): pass\n',
    '.venv/tests/dep.bats': '@test "dep" { true; }\n',
  });
  assert.deepEqual(
    ghUncovered.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['JavaScript', '.github/barista/scripts', '.github/barista/scripts/post.test.ts'],
      ['JavaScript', '.github/scripts', '.github/scripts/audit.test.mjs'],
    ],
  );

  // Quiet twin for Cause D: command explicitly targeting `.github/scripts/*.test.mjs` covers it.
  const ghCovered = accountForRepositoryTests({
    paths: ['package.json', '.github/scripts/audit.test.mjs'],
    read: () => JSON.stringify({ scripts: { test: 'node --test .github/scripts/*.test.mjs' } }),
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'node',
            tool: 'node',
            args: [
              '--test-reporter=junit',
              '--test-reporter-destination={reports}/node.xml',
              '--test',
              '.github/scripts/*.test.mjs',
            ],
            format: 'junit-xml',
            reports: [{ files: '{reports}/node.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(ghCovered, []);

  // Cause E1: nested package.json with real Mocha test script inside tests/ beside .NET is named,
  // while fixture/non-test package.json inside tests/ stays silent.
  const nestedPkg = accountForRepositoryTests({
    paths: [
      'App.slnx',
      'tests/App.Tests/App.Tests.csproj',
      'tests/App.Tests/webapp/package.json',
      'tests/App.Tests/webapp/Models/InputTests.ts',
      'tests/types/package.json',
      'tests/stub/package.json',
    ],
    read: (p) => {
      if (p === 'tests/App.Tests/webapp/package.json') {
        return JSON.stringify({ scripts: { test: 'mocha ./**/*Tests.ts' } });
      }
      if (p === 'tests/types/package.json') return JSON.stringify({ type: 'module' });
      if (p === 'tests/stub/package.json') {
        return JSON.stringify({ scripts: { test: 'echo "Error: no test specified"' } });
      }
      return null;
    },
    observed: [
      {
        folder: '.',
        technology: '.NET',
        commands: [
          {
            name: 'dotnet-1',
            tool: 'dotnet',
            args: ['test', './tests/App.Tests/App.Tests.csproj'],
            format: 'trx',
            reports: [{ files: '{reports}/dotnet-1.trx' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    nestedPkg.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'tests/App.Tests/webapp', 'tests/App.Tests/webapp/package.json']],
  );

  // Cause E2: XcodeGen project.yml with bundle.ui-testing emits one Swift line and claims its
  // referenced Swift UI test folder, while an app-only project.yml stays silent.
  const xcodeGen = accountForRepositoryTests({
    paths: [
      'mobile/ios/Kit/Package.swift',
      'mobile/ios/Kit/Tests/KitTests/CoreTests.swift',
      'mobile/ios/App/project.yml',
      'mobile/ios/AppUITests/SmokeTests.swift',
      'tools/mac/project.yml',
    ],
    read: (p) => {
      if (p === 'mobile/ios/App/project.yml') {
        return [
          'targets:',
          '  AppUITests:',
          '    type: bundle.ui-testing',
          '    sources:',
          '      - path: ../AppUITests',
        ].join('\n');
      }
      if (p === 'tools/mac/project.yml') return 'targets:\n  Mac:\n    type: application\n';
      return null;
    },
    observed: [
      {
        folder: 'mobile/ios/Kit',
        technology: 'Swift',
        commands: [
          {
            name: 'swift',
            cwd: 'mobile/ios/Kit',
            tool: 'swift',
            args: ['test'],
            format: 'junit-xml',
            reports: [{ files: '{reports}/swift.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    xcodeGen.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Swift', 'mobile/ios/App', 'mobile/ios/App/project.yml']],
  );

  // Cause E3: PHPUnit <groups><exclude> reports non-benchmark excluded groups and ignores comments
  // and pure benchmark exclusions.
  const phpExcluded = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit>',
      '  <testsuites><testsuite name="all"><directory>./tests</directory></testsuite></testsuites>',
      '  <groups><exclude><group>benchmark</group><group>intl-data</group></exclude></groups>',
      '</phpunit>',
    ].join('\n'),
    'tests/AppTest.php': '<?php class AppTest {}',
  });
  assert.deepEqual(
    phpExcluded.notRun.map(({ technology, folder, file, reason }) => [
      technology,
      folder,
      file,
      reason,
    ]),
    [
      [
        'PHP',
        '.',
        'phpunit.xml.dist',
        'excludes PHPUnit test group "intl-data" in phpunit.xml.dist',
      ],
    ],
  );

  const phpBenchmarkOnly = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit>',
      '  <testsuites><testsuite name="all"><directory>./tests</directory></testsuite></testsuites>',
      '  <!-- <groups><exclude><group>slow</group></exclude></groups> -->',
      '  <groups><exclude><group>benchmark</group></exclude></groups>',
      '</phpunit>',
    ].join('\n'),
    'tests/AppTest.php': '<?php class AppTest {}',
  });
  assert.deepEqual(phpBenchmarkOnly.notRun, []);

  // Cause F: lowercase PowerShell test scripts (`test-*.ps1`, `test.ps1`) are named, while
  // PascalCase Verb-Noun scripts (`Test-Windows.ps1`), helpers, and `.ci/` scripts stay silent.
  const psScripts = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'scripts/test-integrity.ps1': 'Write-Output ok\n',
    'scripts/test.ps1': 'Write-Output ok\n',
    'scripts/test-helper.ps1': 'function Helper {}\n',
    'tools/Test-Windows.ps1': 'Write-Output ok\n',
    '.ci/scripts/packaging-test.ps1': 'Write-Output ok\n',
  });
  assert.deepEqual(
    psScripts.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['PowerShell', 'scripts', 'scripts/test-integrity.ps1']],
  );
});

test('V1.148 Codex 2 follow-up: CLI-filtered Jest, Vitest, Mocha, and Bun name uncovered sibling folders while plain Jest stays silent', async (t) => {
  const twoFiles: Files = {
    'test/unit/one.test.js': 'test("one", () => {});\n',
    'test/runtime/two.test.js': 'test("two", () => {});\n',
  };

  // 1. Jest restricted by --runTestsByPath to the first file names test/runtime.
  const jestFiltered = await runInit(t, {
    ...twoFiles,
    'package.json': JSON.stringify({
      scripts: { test: 'jest --runTestsByPath test/unit/one.test.js' },
      devDependencies: { jest: '29.7.0' },
    }),
  });
  assert.equal(jestFiltered.exit, EXIT.passed, JSON.stringify(jestFiltered.answer));
  assert.deepEqual(
    (jestFiltered.answer.notRun as AccountNotRun[]).map(({ technology, folder, file }) => [
      technology,
      folder,
      file,
    ]),
    [['JavaScript', 'test/runtime', 'test/runtime/two.test.js']],
  );

  // 2. Vitest run restricted to test/unit names test/runtime.
  const vitestFiltered = await runInit(t, {
    ...twoFiles,
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run test/unit' },
      devDependencies: { vitest: '3.2.4' },
    }),
  });
  assert.equal(vitestFiltered.exit, EXIT.passed, JSON.stringify(vitestFiltered.answer));
  assert.deepEqual(
    (vitestFiltered.answer.notRun as AccountNotRun[]).map(({ technology, folder, file }) => [
      technology,
      folder,
      file,
    ]),
    [['JavaScript', 'test/runtime', 'test/runtime/two.test.js']],
  );

  // 3. Mocha restricted to immediate test/unit/*.test.js files names test/runtime (and deeper nested files).
  const mochaFiltered = await runInit(t, {
    ...twoFiles,
    'test/unit/nested/deep.test.js': 'test("deep", () => {});\n',
    'package.json': JSON.stringify({
      scripts: { test: 'mocha "test/unit/*.test.js"' },
      devDependencies: { mocha: '11.1.0' },
    }),
  });
  assert.equal(mochaFiltered.exit, EXIT.passed, JSON.stringify(mochaFiltered.answer));
  assert.deepEqual(
    (mochaFiltered.answer.notRun as AccountNotRun[]).map(({ technology, folder, file }) => [
      technology,
      folder,
      file,
    ]),
    [
      ['JavaScript', 'test/runtime', 'test/runtime/two.test.js'],
      ['JavaScript', 'test/unit/nested', 'test/unit/nested/deep.test.js'],
    ],
  );

  // 4. Bun test restricted to test/unit names test/runtime.
  const bunFiltered = await runInit(t, {
    ...twoFiles,
    'bun.lock': '',
    'package.json': JSON.stringify({
      scripts: { test: 'bun test test/unit' },
    }),
  });
  assert.equal(bunFiltered.exit, EXIT.passed, JSON.stringify(bunFiltered.answer));
  assert.deepEqual(
    (bunFiltered.answer.notRun as AccountNotRun[]).map(({ technology, folder, file }) => [
      technology,
      folder,
      file,
    ]),
    [['JavaScript', 'test/runtime', 'test/runtime/two.test.js']],
  );

  // 5. Plain Jest counterpart covers both folders and emits zero notRun lines.
  const jestPlain = await runInit(t, {
    ...twoFiles,
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
  });
  assert.equal(jestPlain.exit, EXIT.passed, JSON.stringify(jestPlain.answer));
  assert.equal(jestPlain.answer.notRun, undefined, JSON.stringify(jestPlain.answer.notRun));
});

test('V1.148 runner roots and configuration exclusions: Jest, Vitest, Mocha, Bun, and Playwright name omitted folders while unfiltered controls stay silent', async (t) => {
  const twoFiles: Files = {
    'test/unit/one.test.js': 'test("one", () => {});\n',
    'test/runtime/two.test.js': 'test("two", () => {});\n',
  };
  const runtimeOnly = [['JavaScript', 'test/runtime', 'test/runtime/two.test.js']];
  const entries = (res: Awaited<ReturnType<typeof runInit>>) =>
    ((res.answer.notRun ?? []) as AccountNotRun[]).map(({ technology, folder, file }) => [
      technology,
      folder,
      file,
    ]);

  // 1. Codex 2 exact CLI root cases + unfiltered controls (Jest and Vitest).
  for (const [label, files] of [
    [
      'jest --roots test/unit',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'jest --roots test/unit' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'jest --rootDir test/unit',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'jest --rootDir test/unit' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'vitest run --root test/unit',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run --root test/unit' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest run -r test/unit',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run -r test/unit' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'jest.config.js rootDir',
      {
        ...twoFiles,
        'jest.config.js': "module.exports = { rootDir: './test/unit' };\n",
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'jest.config.js path.resolve roots',
      {
        ...twoFiles,
        'jest.config.js':
          "const path = require('node:path');\nconst cfg = { roots: [path.resolve(__dirname, 'test/unit')] };\nmodule.exports = cfg;\n",
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'jest.config.js literal projects',
      {
        ...twoFiles,
        'jest.config.js': "module.exports = { projects: ['<rootDir>/test/unit'] };\n",
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'vitest.config.ts test.root',
      {
        ...twoFiles,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { root: 'test/unit' } });\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest.config.ts test.dir',
      {
        ...twoFiles,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { dir: 'test/unit' } });\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest.config.ts arrow callback top-level root',
      {
        ...twoFiles,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig(({ mode }) => ({ root: './test/unit', test: { globals: true } }));\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest.config.ts test.include with Vitest default extglob',
      {
        ...twoFiles,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/unit/**/*.{test,spec}.?(c|m)[jt]s?(x)'] } });\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest.config.ts test.exclude alongside spread and coverage.exclude',
      {
        ...twoFiles,
        'vitest.config.ts': [
          "import { configDefaults, defineConfig } from 'vitest/config';",
          'export default defineConfig({',
          '  test: {',
          "    exclude: [...configDefaults.exclude, 'test/runtime/**'],",
          "    coverage: { exclude: ['test/unit/**'] },",
          '  },',
          '});',
          '',
        ].join('\n'),
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest.config.mjs test.exclude combined with unrelated CLI --exclude',
      {
        ...twoFiles,
        'vitest.config.mjs':
          "export default { test: { globals: true, exclude: ['test/runtime/**'] } };\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run --exclude=test/unrelated/**' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      '.mocharc.json spec',
      {
        ...twoFiles,
        '.mocharc.json': JSON.stringify({ spec: ['test/unit/*.test.js'] }),
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.1.0' },
        }),
      },
    ],
    [
      '.mocharc.json exclude',
      {
        ...twoFiles,
        '.mocharc.json': JSON.stringify({ exclude: ['test/runtime/**'] }),
        'package.json': JSON.stringify({
          scripts: { test: 'mocha --recursive test' },
          devDependencies: { mocha: '11.1.0' },
        }),
      },
    ],
    [
      'bun test --root test/unit',
      {
        ...twoFiles,
        'bun.lock': '',
        'package.json': JSON.stringify({
          scripts: { test: 'bun test --root test/unit' },
        }),
      },
    ],
    [
      'bunfig.toml [test] root',
      {
        ...twoFiles,
        'bun.lock': '',
        'bunfig.toml': '[test]\nroot = "test/unit"\n',
        'package.json': JSON.stringify({
          scripts: { test: 'bun test' },
        }),
      },
    ],
  ] as const) {
    const res = await runInit(t, files);
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.deepEqual(entries(res), runtimeOnly, label);
  }

  // 2. Unfiltered controls (Jest, Vitest, Bun, and Vitest with coverage.exclude only) stay quiet.
  for (const [label, files] of [
    [
      'unfiltered jest',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
    [
      'unfiltered vitest',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest with coverage.exclude only',
      {
        ...twoFiles,
        'vitest.config.ts':
          "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { coverage: { exclude: ['test/runtime/**'] } } });\n",
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'vitest with unrelated CLI --exclude and no config exclude',
      {
        ...twoFiles,
        'vitest.config.mjs': 'export default { test: { globals: true } };\n',
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run --exclude=test/unrelated/**' },
          devDependencies: { vitest: '4.1.12' },
        }),
      },
    ],
    [
      'unfiltered bun test',
      {
        ...twoFiles,
        'bun.lock': '',
        'package.json': JSON.stringify({
          scripts: { test: 'bun test' },
        }),
      },
    ],
    [
      'jest --roots covering both folders',
      {
        ...twoFiles,
        'package.json': JSON.stringify({
          scripts: { test: 'jest --roots test/unit test/runtime' },
          devDependencies: { jest: '29.7.0' },
        }),
      },
    ],
  ] as const) {
    const res = await runInit(t, files);
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.notRun, undefined, `${label}: ${JSON.stringify(res.answer.notRun)}`);
  }

  // 3. Playwright testIgnore and chained Jest roots cover their targets and name omitted siblings.
  const pwIgnored = accountForRepositoryTests({
    paths: [
      'package.json',
      'playwright.config.ts',
      'test/unit/one.spec.ts',
      'test/runtime/two.spec.ts',
    ],
    read: (p) =>
      p === 'playwright.config.ts'
        ? "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './test', testIgnore: '**/runtime/**' });\n"
        : JSON.stringify({ devDependencies: { '@playwright/test': '1.50.0' } }),
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'playwright',
            tool: 'npx',
            args: ['--no-install', 'playwright', 'test'],
            format: 'junit-xml',
            reports: [{ files: '{reports}/pw.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    pwIgnored.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'test/runtime', 'test/runtime/two.spec.ts']],
  );

  const chainedJest = accountForRepositoryTests({
    paths: [
      'package.json',
      'test/unit/one.test.js',
      'test/integration/mid.test.js',
      'test/runtime/two.test.js',
    ],
    read: (p) =>
      p === 'package.json'
        ? JSON.stringify({
            scripts: { test: 'jest --roots test/unit && jest --roots test/integration' },
            devDependencies: { jest: '29.7.0' },
          })
        : null,
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'jest',
            tool: 'npm',
            args: ['run', 'test'],
            format: 'jest-json',
            reports: [{ files: '{reports}/jest.json' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    chainedJest.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'test/runtime', 'test/runtime/two.test.js']],
  );
});

test('account ignores PHP traits, Towncrier changelog.d/*.feature, and helper-only JS/TS modules in __tests__/ and src/test/ while keeping real suites', () => {
  // 1. PHP trait matching *Tests.php beside PHPUnit suffix="Test.php" (Laravel shape) vs real test class twin.
  const phpTrait = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit>',
      '  <testsuites><testsuite name="all"><directory suffix="Test.php">./tests</directory></testsuite></testsuites>',
      '</phpunit>',
    ].join('\n'),
    'tests/Integration/Database/MySqlTest.php':
      '<?php class MySqlTest { use EloquentTransactionWithAfterCommitTests; }\n',
    'tests/Integration/Database/EloquentTransactionWithAfterCommitTests.php':
      '<?php\nnamespace Illuminate\\Tests\\Integration\\Database;\ntrait EloquentTransactionWithAfterCommitTests {\n  public function testAfterCommit() {}\n}\n',
  });
  assert.deepEqual(phpTrait.notRun, []);

  // Trait matching the file stem alongside private helper observer/stub classes (real Laravel shape)
  // stays silent, while a file that ALSO declares a real TestCase class is still reported.
  const phpTraitWithHelperClass = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit>',
      '  <testsuites><testsuite name="all"><directory suffix="Test.php">./tests</directory></testsuite></testsuites>',
      '</phpunit>',
    ].join('\n'),
    'tests/Integration/Database/MySqlTest.php': '<?php class MySqlTest {}\n',
    'tests/Integration/Database/EloquentTransactionWithAfterCommitTests.php':
      '<?php\ntrait EloquentTransactionWithAfterCommitTests {\n  public function testCommit() {}\n}\nclass EloquentTransactionWithAfterCommitTestsUserObserver {}\n',
  });
  assert.deepEqual(phpTraitWithHelperClass.notRun, []);

  for (const [label, body] of [
    [
      'TestCase class',
      '<?php\ntrait SharedChecksTests {}\nclass ExtraCheckTest extends TestCase {\n  public function testExtra() {}\n}\n',
    ],
    [
      'multiline extends TestCase',
      '<?php\ntrait SharedChecksTests {}\nclass ExtraChecks\n  extends TestCase {\n  public function testShip() {}\n}\n',
    ],
    [
      'custom IntegrationBase with test method',
      '<?php\ntrait SharedChecksTests {}\nclass ExtraChecks extends IntegrationBase {\n  public function testShip() {}\n}\n',
    ],
    [
      'custom base with @test PHPDoc',
      '<?php\ntrait SharedChecksTests {}\nclass ExtraChecks extends IntegrationBase {\n  /** @test */\n  public function it_ships() {}\n}\n',
    ],
  ] as const) {
    const phpTraitWithRealTestClass = pureAccount({
      'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
      'phpunit.xml.dist': [
        '<phpunit>',
        '  <testsuites><testsuite name="all"><directory suffix="Test.php">./tests</directory></testsuite></testsuites>',
        '</phpunit>',
      ].join('\n'),
      'tests/Integration/Database/MySqlTest.php': '<?php class MySqlTest {}\n',
      'tests/Integration/Database/SharedChecksTests.php': body,
    });
    assert.deepEqual(
      phpTraitWithRealTestClass.notRun.map(({ technology, folder, file }) => [
        technology,
        folder,
        file,
      ]),
      [['PHP', 'tests/Integration/Database', 'tests/Integration/Database/SharedChecksTests.php']],
      label,
    );
  }

  const phpRealClass = pureAccount({
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'phpunit.xml.dist': [
      '<phpunit>',
      '  <testsuites><testsuite name="all"><directory suffix="Test.php">./tests</directory></testsuite></testsuites>',
      '</phpunit>',
    ].join('\n'),
    'tests/Integration/Database/MySqlTest.php': '<?php class MySqlTest {}\n',
    'tests/Integration/Database/StandaloneChecksTests.php':
      '<?php\nclass StandaloneChecksTests extends TestCase {\n  public function testStandalone() {}\n}\n',
  });
  assert.deepEqual(
    phpRealClass.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['PHP', 'tests/Integration/Database', 'tests/Integration/Database/StandaloneChecksTests.php']],
  );

  // 2. Towncrier changelog.d/*.feature newsfragment (Synapse shape) vs real Gherkin .feature twin.
  const towncrier = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'changelog.d/20602.feature': 'Add support for room version 12.\n',
    'docs/notes.feature': 'Just a plain prose note without Gherkin syntax.\n',
  });
  assert.deepEqual(towncrier.notRun, []);
  assert.deepEqual(standaloneSuiteTitles(['changelog.d/20602.feature']), []);

  const realGherkin = pureAccount({
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'app_test.go': goTest,
    'features/sync.feature': 'Feature: Room sync\n  Scenario: Initial sync succeeds\n',
  });
  assert.deepEqual(
    realGherkin.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Gherkin', 'features', 'features/sync.feature']],
  );

  // 3. __tests__/ helper utilities (React Native shape) vs real uncovered __tests__/ suite twin.
  const rnHelpers = accountForRepositoryTests({
    paths: [
      'package.json',
      'jest.config.js',
      'Libraries/Network/__tests__/WebSocket-test.js',
      'Libraries/Network/__tests__/SocketTestUtils.js',
      'Libraries/Network/__tests__/helpers.js',
    ],
    read: (p) => {
      if (p === 'package.json')
        return JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '29.7.0' } });
      if (p === 'jest.config.js')
        return "module.exports = { testMatch: ['**/__tests__/**/*-test.js'] };\n";
      if (p.endsWith('SocketTestUtils.js'))
        return 'export function createMockSocket() { return { send() {} }; }\n';
      if (p.endsWith('helpers.js')) return 'export const delay = (ms) => ms;\n';
      return "test('connects', () => {});\n";
    },
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'jest',
            tool: 'npm',
            args: ['run', 'test'],
            format: 'jest-json',
            reports: [{ files: '{reports}/jest.json' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(rnHelpers, []);

  const rnRealUncovered = accountForRepositoryTests({
    paths: [
      'package.json',
      'jest.config.js',
      'Libraries/Network/__tests__/WebSocket-test.js',
      'Libraries/Network/__tests__/ExtraSuite.js',
    ],
    read: (p) => {
      if (p === 'package.json')
        return JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '29.7.0' } });
      if (p === 'jest.config.js')
        return "module.exports = { testMatch: ['**/__tests__/**/*-test.js'] };\n";
      return "describe('extra', () => { it('runs', () => {}); });\n";
    },
    observed: [
      {
        folder: '.',
        technology: 'JavaScript',
        commands: [
          {
            name: 'jest',
            tool: 'npm',
            args: ['run', 'test'],
            format: 'jest-json',
            reports: [{ files: '{reports}/jest.json' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(
    rnRealUncovered.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'Libraries/Network/__tests__', 'Libraries/Network/__tests__/ExtraSuite.js']],
  );

  // A helper-named file with a real test() call AND an explicit index.test.js must NEVER vanish
  // under Jest testMatch: ['**/__tests__/**/*-test.js'].
  for (const [file, content] of [
    ['Libraries/Network/__tests__/helpers.js', "test('real', () => {});\n"],
    ['Libraries/Network/__tests__/index.test.js', "test('index', () => {});\n"],
  ] as const) {
    const uncoveredHelperName = accountForRepositoryTests({
      paths: [
        'package.json',
        'jest.config.js',
        'Libraries/Network/__tests__/WebSocket-test.js',
        file,
      ],
      read: (p) => {
        if (p === 'package.json')
          return JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '29.7.0' } });
        if (p === 'jest.config.js')
          return "module.exports = { testMatch: ['**/__tests__/**/*-test.js'] };\n";
        if (p === file) return content;
        return "test('connects', () => {});\n";
      },
      observed: [
        {
          folder: '.',
          technology: 'JavaScript',
          commands: [
            {
              name: 'jest',
              tool: 'npm',
              args: ['run', 'test'],
              format: 'jest-json',
              reports: [{ files: '{reports}/jest.json' }],
            },
          ],
          withoutTests: [],
        },
      ],
      notRun: [],
    });
    assert.deepEqual(
      uncoveredHelperName.map(({ technology, folder, file: entryFile }) => [
        technology,
        folder,
        entryFile,
      ]),
      [['JavaScript', 'Libraries/Network/__tests__', file]],
      file,
    );
  }

  // 4. Vitest src/test/ helper-only folder (Fusion / GPT_Vuln-analyzer shape) vs real test twin.
  const vitestHelperOnly = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'vite.config.ts': 'export default { test: { include: ["src/**/*.{test,spec}.{ts,tsx}"] } };\n',
    'src/lib/app.test.ts': 'import { test } from "vitest";\ntest("ok", () => {});\n',
    'src/test/storage.ts': 'export function stubLocalStorage() { return {}; }\n',
    'src/test/axe.ts': 'export async function runAxeCheck(node: unknown) { return node; }\n',
  });
  assert.deepEqual(vitestHelperOnly.notRun, []);

  const vitestRealUnmatched = pureAccount({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'vite.config.ts': 'export default { test: { include: ["src/**/*.{test,spec}.{ts,tsx}"] } };\n',
    'src/lib/app.test.ts': 'import { test } from "vitest";\ntest("ok", () => {});\n',
    'src/test/integrationCheck.ts':
      'import { describe, it } from "vitest";\ndescribe("integration", () => { it("works", () => {}); });\n',
  });
  assert.deepEqual(
    vitestRealUnmatched.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'src/test', 'src/test/integrationCheck.ts']],
  );
});

test('repository test account merges base Vitest include arrays through mergeConfig without false notRun', () => {
  // SubBoost/subboost shape: vitest.coverage.ts uses mergeConfig(baseConfig, defineConfig({ test: { include: ["test/**/*.test.ts"] } }))
  // so both baseConfig's includes (packages/core, local) AND test/ are covered, while an unmatched folder is still reported.
  const merged = pureAccount({
    'package.json': JSON.stringify({
      name: 'subboost',
      private: true,
      workspaces: ['packages/*', 'local'],
      scripts: {
        'test:unit': 'vitest run',
        'test:core': 'vitest run --config vitest.core.config.ts',
        'test:coverage': 'vitest run --config vitest.coverage.ts --coverage',
      },
      devDependencies: { vitest: '5.0.5', '@vitest/coverage-v8': '5.0.5' },
    }),
    'package-lock.json': JSON.stringify({ name: 'subboost', lockfileVersion: 3, packages: {} }),
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({\n' +
      '  test: {\n' +
      '    environment: "node",\n' +
      '    include: ["packages/core/src/**/*.test.ts", "local/**/*.test.ts"],\n' +
      '  },\n' +
      '});\n',
    'vitest.core.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["packages/core/src/**/*.test.ts"] } });\n',
    'vitest.coverage.ts':
      'import { defineConfig, mergeConfig } from "vitest/config";\n' +
      'import baseConfig from "./vitest.config";\n' +
      'export default mergeConfig(\n' +
      '  baseConfig,\n' +
      '  defineConfig({\n' +
      '    test: {\n' +
      '      include: ["test/**/*.test.ts"],\n' +
      '      coverage: { thresholds: { lines: 97 } },\n' +
      '    },\n' +
      '  }),\n' +
      ');\n',
    'packages/core/package.json': JSON.stringify({ name: '@subboost/core' }),
    'packages/core/src/a.test.ts': 'import { test } from "vitest";\ntest("a", () => {});\n',
    'local/package.json': JSON.stringify({ name: '@subboost/local' }),
    'local/b.test.ts': 'import { test } from "vitest";\ntest("b", () => {});\n',
    'test/c.test.ts': 'import { test } from "vitest";\ntest("c", () => {});\n',
    'other/unmatched.test.ts': 'import { test } from "vitest";\ntest("u", () => {});\n',
  });
  assert.deepEqual(
    merged.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'other', 'other/unmatched.test.ts']],
  );

  // Negative twin A (devpush shape): post-merge mutation (`const config = mergeConfig(...); config.test = { ... }; export default config`)
  // must NOT inherit baseConfig's exclude into the mutated integration config.
  const mutatedMerge = pureAccount({
    'package.json': JSON.stringify({
      name: 'devpush-shape',
      scripts: {
        test: 'vitest run',
        'test:integration': 'vitest run --config vitest.integration.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': JSON.stringify({
      name: 'devpush-shape',
      lockfileVersion: 3,
      packages: {},
    }),
    'vite.config.ts':
      'export default { test: { include: ["src/**/*.test.ts"], exclude: ["src/**/*.integration.test.ts"] } };\n',
    'vitest.integration.config.ts':
      'import { defineConfig, mergeConfig } from "vitest/config";\n' +
      'import baseConfig from "./vite.config";\n' +
      'const config = mergeConfig(baseConfig, defineConfig({ test: { include: ["src/**/*.integration.test.ts"] } }));\n' +
      'config.test = { ...config.test, exclude: ["**/node_modules/**"], include: ["src/**/*.integration.test.ts"] };\n' +
      'export default config;\n',
    'src/unit.test.ts': 'import { test } from "vitest";\ntest("u", () => {});\n',
    'src/db.integration.test.ts': 'import { test } from "vitest";\ntest("i", () => {});\n',
  });
  assert.deepEqual(mutatedMerge.notRun, []);

  // Negative twin B (firecrawl shape): `export default mergeConfig(base, { test: { exclude: outside } })`
  // inherits base `include` so real uncovered tests ARE reported, while RegExp `.test(...)` in
  // `__tests__/.../lib.ts` and scripts under `__tests__/.../utils/` stay recognized as helpers.
  const noOverrideInclude = pureAccount({
    'package.json': JSON.stringify({
      name: 'firecrawl-shape',
      scripts: { test: 'vitest run --config vitest.core.config.ts' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': JSON.stringify({
      name: 'firecrawl-shape',
      lockfileVersion: 3,
      packages: {},
    }),
    'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
    'vitest.core.config.ts':
      'import { defineConfig, mergeConfig } from "vitest/config";\n' +
      'import baseConfig from "./vitest.config";\n' +
      'const outside = ["src/__tests__/e2e/**"];\n' +
      'export default mergeConfig(baseConfig, defineConfig({ test: { exclude: outside } }));\n',
    'src/app.test.ts': 'import { test } from "vitest";\ntest("a", () => {});\n',
    'src/__tests__/snips/lib.ts':
      'export const isLocal = (u: string) => /^http:\\/\\/localhost/.test(u);\n',
    'src/__tests__/snips/utils/collect-mocks.js':
      'const fs = require("node:fs");\nfs.readdirSync(".");\n',
    'src/__tests__/utils/namespace.ts': 'import * as v from "vitest";\nv.test("ns", () => {});\n',
    'extra/real.test.ts': 'import { test } from "vitest";\ntest("r", () => {});\n',
  });
  assert.deepEqual(
    noOverrideInclude.notRun
      .map(({ technology, folder, file }) => [technology, folder, file])
      .sort(),
    [
      ['JavaScript', 'extra', 'extra/real.test.ts'],
      ['JavaScript', 'src/__tests__/utils', 'src/__tests__/utils/namespace.ts'],
    ],
  );
});

test('V1.362: PHPUnit defaultTestSuite narrowing is named in notRun and uncovers non-default suites, full selection stays quiet', () => {
  const phpBase = {
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '^11.0' } }),
    'tests/Unit/CalcTest.php':
      '<?php\nclass CalcTest extends TestCase { public function testOk(): void {} }\n',
    'tests/Integration/ApiTest.php':
      '<?php\nclass ApiTest extends TestCase { public function testApi(): void {} }\n',
  };

  // Named: defaultTestSuite="Unit" leaves out Integration suite and names both the filter and the uncovered suite.
  const narrowed = pureAccount({
    ...phpBase,
    'phpunit.xml':
      '<phpunit defaultTestSuite="Unit"><testsuites>' +
      '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
      '<testsuite name="Integration"><directory>tests/Integration</directory></testsuite>' +
      '</testsuites></phpunit>\n',
  });
  assert.deepEqual(
    narrowed.notRun.map(({ technology, folder, file, reason }) => [
      technology,
      folder,
      file,
      reason,
    ]),
    [
      ['PHP', '.', 'phpunit.xml', 'filters tests through defaultTestSuite "Unit" in phpunit.xml'],
      [
        'PHP',
        'tests/Integration',
        'tests/Integration/ApiTest.php',
        'is in "tests/Integration" and no configured command runs it',
      ],
    ],
  );

  // Named alongside <groups><exclude>: both entries are preserved without dedup collision.
  const bothFilters = pureAccount({
    ...phpBase,
    'phpunit.xml':
      '<phpunit defaultTestSuite="Unit"><testsuites>' +
      '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
      '<testsuite name="Integration"><directory>tests/Integration</directory></testsuite>' +
      '</testsuites><groups><exclude><group>slow</group></exclude></groups></phpunit>\n',
  });
  assert.ok(
    bothFilters.notRun.some(
      (entry) =>
        entry.file === 'phpunit.xml' &&
        entry.reason === 'filters tests through defaultTestSuite "Unit" in phpunit.xml',
    ),
  );
  assert.ok(
    bothFilters.notRun.some(
      (entry) =>
        entry.file === 'phpunit.xml' &&
        entry.reason === 'excludes PHPUnit test group "slow" in phpunit.xml',
    ),
  );

  // Twin (nothing to name): no defaultTestSuite runs both suites.
  const allByDefault = pureAccount({
    ...phpBase,
    'phpunit.xml':
      '<phpunit><testsuites>' +
      '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
      '<testsuite name="Integration"><directory>tests/Integration</directory></testsuite>' +
      '</testsuites></phpunit>\n',
  });
  assert.deepEqual(allByDefault.notRun, []);

  // Twin (nothing to name): defaultTestSuite selects every declared testsuite (single or comma-separated).
  const singleMatchingSuite = pureAccount({
    'composer.json': phpBase['composer.json'],
    'tests/Unit/CalcTest.php': phpBase['tests/Unit/CalcTest.php'],
    'phpunit.xml':
      '<phpunit defaultTestSuite="Unit"><testsuites>' +
      '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
      '</testsuites></phpunit>\n',
  });
  assert.deepEqual(singleMatchingSuite.notRun, []);

  const commaSelectingAll = pureAccount({
    ...phpBase,
    'phpunit.xml':
      '<phpunit defaultTestSuite="Unit, Integration"><testsuites>' +
      '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
      '<testsuite name="Integration"><directory>tests/Integration</directory></testsuite>' +
      '</testsuites></phpunit>\n',
  });
  assert.deepEqual(commaSelectingAll.notRun, []);

  // Twin (nothing to name): an explicit CLI --testsuite flag overrides defaultTestSuite.
  const explicitSuite = accountForRepositoryTests({
    paths: [
      'composer.json',
      'phpunit.xml',
      'tests/Unit/CalcTest.php',
      'tests/Integration/ApiTest.php',
    ],
    read: (path) =>
      path === 'phpunit.xml'
        ? '<phpunit defaultTestSuite="Unit"><testsuites>' +
          '<testsuite name="Unit"><directory>tests/Unit</directory></testsuite>' +
          '<testsuite name="Integration"><directory>tests/Integration</directory></testsuite>' +
          '</testsuites></phpunit>\n'
        : (phpBase[path as keyof typeof phpBase] ?? null),
    observed: [
      {
        folder: '.',
        technology: 'PHP',
        commands: [
          {
            name: 'phpunit',
            tool: 'php',
            args: [
              'vendor/bin/phpunit',
              '--configuration',
              'phpunit.xml',
              '--testsuite',
              'Unit,Integration',
              '--log-junit',
              '{reports}/phpunit.xml',
            ],
            format: 'junit-xml',
            reports: [{ files: '{reports}/phpunit.xml' }],
          },
        ],
        withoutTests: [],
      },
    ],
    notRun: [],
  });
  assert.deepEqual(explicitSuite, []);
});
