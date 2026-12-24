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
    ['Bats', 'ops', 'ops/smoke.bats'],
    ['OPA Rego', 'policy', 'policy/auth_test.rego'],
    ['Pester', 'win', 'win/Deploy.Tests.ps1'],
    ['Lua', 'spec', 'spec/router_spec.lua'],
    ['Lua', 'spec/yaml', 'spec/yaml/cli_spec.yaml'],
    ['ShellSpec', 'shell', 'shell/deploy_spec.sh'],
    ['Robot Framework', 'acceptance', 'acceptance/login.robot'],
    ['Elixir', 'scripts', 'scripts/check_test.exs'],
    ['Cypress', 'cypress/e2e', 'cypress/e2e/auth/login.cy.ts'],
    ['Playwright', 'browser', 'browser/playwright.config.ts'],
    ['Playwright', 'pw-only', 'pw-only/login.spec.ts'],
    ['k6', 'k6', 'k6/load.js'],
    ['k6', 'load', 'load/stress.js'],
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
  const cypressEntries = jsCypress.notRun.filter((e) =>
    /cypress/iu.test(`${e.technology} ${e.reason}`),
  );
  assert.equal(cypressEntries.length, 1, JSON.stringify(jsCypress.notRun));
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
    'docs-only/tests/data.json': '{}',
    'helpers-only/tests/conftest.py': 'import pytest\n',
    'helpers-only/tests/test_helper.rb': 'module Helper; end\n',
    'src/main/java/com/app/test/Helper.java': 'class Helper {}\n',
    'src/App/Test/TestCase.php': '<?php class TestCase {}',
    '.github/tests/check.sh': '#!/bin/sh\necho gh\n',
  });
  assert.deepEqual(
    goWithUnrun.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [
      ['Shell', 'cli/test', 'cli/test/run_checks'],
      ['Ruby', 'integration/test', 'integration/test/check_spec.rb'],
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

test('standalone unconfigured suites refuse init naming the suite, while empty playwright.config stays unknown', async (t) => {
  assert.deepEqual(standaloneSuiteTitles(['playwright.config.ts']), []);
  assert.deepEqual(standaloneSuiteTitles(['playwright.config.ts', 'e2e/login.spec.ts']), [
    'Playwright',
  ]);
  assert.deepEqual(standaloneSuiteTitles(['acceptance/login.robot']), ['Robot Framework']);
  assert.deepEqual(standaloneSuiteTitles(['k6/load.js']), ['k6']);
  assert.deepEqual(standaloneSuiteTitles(['scripts/app_test.exs']), ['Elixir']);

  for (const [label, files, expected] of [
    [
      'Robot',
      { 'acceptance/login.robot': '*** Test Cases ***\nOk\n' },
      /Robot Framework tests in "acceptance" do not run/u,
    ],
    ['k6', { 'k6/load.js': 'import http from "k6/http";\n' }, /k6 tests in "k6" do not run/u],
    [
      'Cypress',
      { 'cypress/e2e/login.cy.ts': 'describe("x", () => {});\n' },
      /Cypress tests in "cypress\/e2e" do not run/u,
    ],
    [
      'Elixir without mix.exs',
      { 'scripts/app_test.exs': 'defmodule A do end\n' },
      /Elixir tests in "scripts" do not run/u,
    ],
  ] as const) {
    const res = await runInit(t, files);
    assert.equal(res.exit, EXIT.refused, label);
    assert.equal(res.answer.refusal, 'stack_unknown', label);
    assert.match(String(res.answer.message), expected, label);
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
      technology: 'Shell',
      folder: 'e2e/tests',
      files: { 'e2e/tests/smoke.sh': '#!/bin/sh\necho ok\n' },
    },
    {
      technology: 'Ruby',
      folder: 'smoke/test',
      files: { 'smoke/test/api_spec.rb': 'describe "api" do end\n' },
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
