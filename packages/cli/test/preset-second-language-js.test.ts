import assert from 'node:assert/strict';
import test from 'node:test';
import { javascriptExternalNote } from '../src/presets/javascript-project.ts';
import { project } from './support/init-project.ts';

const goRepo = {
  'go.mod': 'module example.com/demo\n\ngo 1.24\n',
  'sum_test.go': 'package demo\nimport "testing"\nfunc TestSum(t *testing.T) {}\n',
};

const rustRepo = {
  'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
  'src/lib.rs': '#[test]\nfn works() { assert_eq!(1 + 1, 2); }\n',
};

const dotnetRepo = {
  'Demo.Tests/Demo.Tests.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /></ItemGroup></Project>\n',
  'Demo.Tests/UnitTest1.cs': 'public class UnitTest1 { [Fact] public void Passes() {} }\n',
};

const javaRepo = {
  'pom.xml':
    '<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>demo</artifactId><version>1.0.0</version><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.10.2</version><scope>test</scope></dependency></dependencies></project>\n',
  'src/test/java/AppTest.java':
    'import org.junit.jupiter.api.Test;\nclass AppTest { @Test void ok() {} }\n',
};

const uvPythonRepo = {
  'pyproject.toml':
    '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = []\n[dependency-groups]\ndev = ["pytest>=8"]\n',
  'uv.lock': 'version = 1\n',
  'tests/test_sum.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
};

const pipPythonRepo = {
  'pyproject.toml':
    '[project]\nname = "demo"\nversion = "0.1.0"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
  'tests/test_sum.py': 'def test_sum():\n    assert 1 + 1 == 2\n',
};

const selfContainedNodeTest =
  'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("adds", () => assert.equal(1 + 1, 2));\n';

test('V1.327: zero-test documentation, site, and diagram JS folders stay out of notCovered beside another stack', async (t) => {
  const docCases: readonly {
    readonly label: string;
    readonly base: Readonly<Record<string, string>>;
    readonly docFolder: string;
    readonly manifest: Record<string, unknown>;
  }[] = [
    {
      label: 'Java + antora',
      base: javaRepo,
      docFolder: 'antora',
      manifest: { name: 'docs-antora', private: true, devDependencies: { '@antora/cli': '3.1.0' } },
    },
    {
      label: 'Java + framework-docs',
      base: javaRepo,
      docFolder: 'framework-docs',
      manifest: {
        name: 'framework-docs',
        private: true,
        scripts: { build: 'antora playbook.yml' },
      },
    },
    {
      label: '.NET + website',
      base: dotnetRepo,
      docFolder: 'website',
      manifest: { name: 'site', private: true, scripts: { build: 'docusaurus build' } },
    },
    {
      label: '.NET + scripts/diagrams',
      base: dotnetRepo,
      docFolder: 'scripts/diagrams',
      manifest: {
        name: 'diagrams',
        private: true,
        devDependencies: { '@mermaid-js/mermaid-cli': '11.0.0' },
      },
    },
    {
      label: 'Go + VitePress guide folder (manifest-identified doc generator)',
      base: goRepo,
      docFolder: 'guide',
      manifest: { name: 'project-guide', private: true, devDependencies: { vitepress: '1.6.0' } },
    },
  ];

  for (const item of docCases) {
    const p = project(t, {
      ...item.base,
      [`${item.docFolder}/package.json`]: JSON.stringify(item.manifest),
      [`${item.docFolder}/index.md`]: '# Docs\n',
    });
    const { exit, answer } = await p.init();
    assert.equal(exit, 0, `${item.label}: ${JSON.stringify(answer)}`);
    const coveredList = (answer.notCovered ?? []) as readonly {
      readonly technology: string;
      readonly folder: string;
    }[];
    assert.ok(
      !coveredList.some(
        ({ technology, folder }) => technology === 'JavaScript' && folder === item.docFolder,
      ),
      `${item.label}: expected ${item.docFolder} to be kept apart from notCovered, got ${JSON.stringify(coveredList)}`,
    );
  }
});

test('V1.327: doc-site separation never hides real tests, sole doc-only repos, or real UI frontends', async (t) => {
  // 1a. A website/ folder with a real test file beside a larger .NET suite stays visible in notRun.
  const siteWithTest = project(t, {
    ...dotnetRepo,
    'Demo.Tests/MathTests.cs': 'public class MathTests { [Fact] public void Adds() {} }\n',
    'website/package.json': JSON.stringify({ name: 'site', private: true }),
    'website/smoke.test.mjs': selfContainedNodeTest,
  });
  const siteRes = await siteWithTest.init();
  assert.equal(siteRes.exit, 0, JSON.stringify(siteRes.answer));
  const siteNotRun = (siteRes.answer.notRun ?? []) as readonly { readonly folder: string }[];
  assert.ok(
    siteNotRun.some((item) => item.folder === 'website'),
    `website with real tests must stay visible in notRun: ${JSON.stringify(siteRes.answer)}`,
  );

  // 1b. A website/ folder with a real test file that outnumbers another stack still refuses honestly.
  const siteOutnumbers = project(t, {
    ...goRepo,
    'website/package.json': JSON.stringify({ name: 'site', private: true }),
    'website/a.test.mjs': selfContainedNodeTest,
    'website/b.test.mjs': selfContainedNodeTest,
  });
  const siteOutRes = await siteOutnumbers.init();
  assert.equal(siteOutRes.exit, 3, JSON.stringify(siteOutRes.answer));
  assert.equal(siteOutRes.answer.refusal, 'stack_unsupported');

  // 2. A repository with ONLY website/package.json and no tests still refuses honestly.
  const docsOnly = project(t, {
    'website/package.json': JSON.stringify({
      name: 'only-docs',
      private: true,
      devDependencies: { vitepress: '1.6.0' },
    }),
  });
  const docsOnlyRes = await docsOnly.init();
  assert.equal(docsOnlyRes.exit, 3, JSON.stringify(docsOnlyRes.answer));
  assert.equal(docsOnlyRes.answer.refusal, 'stack_unknown');
  assert.match(String(docsOnlyRes.answer.message), /website/u);

  // 3. A real application frontend without tests stays in notCovered (even if it lists typedoc).
  const appFrontend = project(t, {
    ...dotnetRepo,
    'frontend/package.json': JSON.stringify({
      name: 'frontend',
      private: true,
      dependencies: { react: '19.0.0' },
      devDependencies: { typedoc: '0.27.0' },
    }),
    'frontend/src/App.tsx': 'export const App = () => null;\n',
  });
  const appRes = await appFrontend.init();
  assert.equal(appRes.exit, 0);
  const appNotCovered = (appRes.answer.notCovered ?? []) as readonly {
    readonly technology: string;
    readonly folder: string;
  }[];
  assert.ok(
    appNotCovered.some(
      ({ technology, folder }) => technology === 'JavaScript' && folder === 'frontend',
    ),
    `real frontend must stay in notCovered: ${JSON.stringify(appNotCovered)}`,
  );

  // 4. A website/ folder declaring a server framework (express) is an app, not a doc site.
  const expressWebsite = project(t, {
    ...dotnetRepo,
    'website/package.json': JSON.stringify({
      name: 'website-server',
      private: true,
      dependencies: { express: '5.0.0' },
    }),
    'website/server.js': 'export default {};\n',
  });
  const expressRes = await expressWebsite.init();
  assert.equal(expressRes.exit, 0);
  const expressNotCovered = (expressRes.answer.notCovered ?? []) as readonly {
    readonly technology: string;
    readonly folder: string;
  }[];
  assert.ok(
    expressNotCovered.some(
      ({ technology, folder }) => technology === 'JavaScript' && folder === 'website',
    ),
    `website with express must stay in notCovered: ${JSON.stringify(expressNotCovered)}`,
  );
});

test('V1.327: self-contained node:test file beside Go, Rust, .NET, Java, and uv Python prints a concrete appendable JS entry without changing primary commands', async (t) => {
  const stacks: readonly {
    readonly label: string;
    readonly files: Readonly<Record<string, string>>;
    readonly primaryTool: string;
    readonly jsFile: string;
  }[] = [
    { label: 'Go', files: goRepo, primaryTool: 'go', jsFile: 'tools/check.test.mjs' },
    { label: 'Rust', files: rustRepo, primaryTool: 'cargo', jsFile: 'tests/encryption.test.mjs' },
    {
      label: '.NET',
      files: dotnetRepo,
      primaryTool: 'dotnet',
      jsFile: 'tools/pages/render.test.mjs',
    },
    { label: 'Java', files: javaRepo, primaryTool: 'mvn', jsFile: 'scripts/smoke.test.mjs' },
    { label: 'uv Python', files: uvPythonRepo, primaryTool: 'uv', jsFile: 'tests/ui.test.mjs' },
  ];

  for (const stack of stacks) {
    const p = project(t, {
      ...stack.files,
      [stack.jsFile]: selfContainedNodeTest,
    });
    const { exit, answer } = await p.init();
    assert.equal(exit, 0, `${stack.label}: ${JSON.stringify(answer)}`);
    assert.deepEqual(
      p.commands().map((c) => c.tool),
      [stack.primaryTool],
      `${stack.label}: primary commands must stay unchanged`,
    );
    const shown = p.shown();
    assert.ok(shown.includes(JSON.stringify(stack.jsFile)), `${stack.label}: ${shown}`);
    assert.match(shown, /evidence\.stack\.commands/u, `${stack.label}: ${shown}`);
    const jsonLine = shown
      .split('\n')
      .find((line) => line.startsWith('{"name":"javascript-tests"'));
    assert.ok(jsonLine, `${stack.label}: expected concrete JSON entry in:\n${shown}`);
    assert.deepEqual(JSON.parse(jsonLine), {
      name: 'javascript-tests',
      tool: 'node',
      args: [
        '--test',
        '--test-reporter=junit',
        '--test-reporter-destination={reports}/javascript.xml',
        stack.jsFile,
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/javascript.xml' }],
    });
  }
});

test('V1.327: built-in Python adapter prints JS entry with command-adapter guidance instead of impossible commands-array append', async (t) => {
  const p = project(t, {
    ...pipPythonRepo,
    'tests/ui_api.test.cjs':
      'const assert = require("node:assert/strict");\nconst test = require("node:test");\ntest("ok", () => assert.equal(2, 2));\n',
  });
  const { exit, answer } = await p.init();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.stack, 'python');
  const shown = p.shown();
  assert.ok(shown.includes('"tests/ui_api.test.cjs"'), shown);
  assert.match(shown, /evidence\.stack\.adapter/u, shown);
  const jsonLine = shown.split('\n').find((line) => line.startsWith('{"name":"javascript-tests"'));
  assert.ok(jsonLine, shown);
  assert.deepEqual(JSON.parse(jsonLine), {
    name: 'javascript-tests',
    tool: 'node',
    args: [
      '--test',
      '--test-reporter=junit',
      '--test-reporter-destination={reports}/javascript.xml',
      'tests/ui_api.test.cjs',
    ],
    format: 'junit-xml',
    reports: [{ files: '{reports}/javascript.xml' }],
  });
});

test('V1.327: unproven JS suites (TypeScript, external deps, multiple files, bun.lock, refused Karma) get an honest placeholder template without guessing', async (t) => {
  const cases: readonly {
    readonly label: string;
    readonly files: Readonly<Record<string, string>>;
  }[] = [
    {
      label: 'TypeScript test file without runner',
      files: {
        ...uvPythonRepo,
        'tests/pi.test.ts':
          'import { test, expect } from "vitest";\ntest("ok", () => expect(1).toBe(1));\n',
      },
    },
    {
      label: 'node:test file importing an external npm package',
      files: {
        ...goRepo,
        'compat/mysql_test.mjs':
          'import test from "node:test";\nimport mysql from "mysql2";\ntest("db", () => Boolean(mysql));\n',
      },
    },
    {
      label: 'node:test file with multi-line external npm import',
      files: {
        ...goRepo,
        'compat/multiline_test.mjs':
          'import {\n  test\n} from "node:test";\nimport {\n  createClient\n} from "redis";\ntest("db", () => Boolean(createClient));\n',
      },
    },
    {
      label: "compact no-space external ESM import (import{sum}from'my-sum')",
      files: {
        ...goRepo,
        'helpers/a.test.mjs':
          'import test from "node:test";\nimport{sum}from\'my-sum\';\ntest("sum", () => Boolean(sum));\n',
      },
    },
    {
      label: 'node:test file calling fetch() against an external URL',
      files: {
        ...goRepo,
        'helpers/net.test.mjs':
          'import test from "node:test";\ntest("net", async () => { await fetch("https://example.invalid"); });\n',
      },
    },
    {
      label: 'node:test file importing a non-JS file (./banner.txt)',
      files: {
        ...goRepo,
        'helpers/banner.txt': 'hello\n',
        'helpers/banner.test.mjs':
          'import test from "node:test";\nimport "./banner.txt";\ntest("banner", () => {});\n',
      },
    },
    {
      label: 'ESM .mjs file using invalid extensionless relative import (./sum -> sum.js)',
      files: {
        ...goRepo,
        'helpers/sum.js': 'export const sum = (a, b) => a + b;\n',
        'helpers/sum.test.mjs':
          'import test from "node:test";\nimport { sum } from "./sum";\ntest("sum", () => sum(1, 2));\n',
      },
    },
    {
      label: 'multiple JS test files',
      files: {
        ...goRepo,
        'compat/mysql/mysql_test.js': 'console.log("mysql");\n',
        'compat/pg/pg_test.js': 'console.log("pg");\n',
      },
    },
    {
      label: 'bun.lock present alongside refused package.json and .test.mjs (ambiguous runtime)',
      files: {
        ...rustRepo,
        'src/more.rs': '#[test]\nfn second() { assert_eq!(2 + 2, 4); }\n',
        'package.json': JSON.stringify({
          name: 'desktop',
          scripts: { test: 'node scripts/custom-runner.mjs' },
        }),
        'bun.lock': '# bun lockfile\n',
        'src/album.test.mjs': selfContainedNodeTest,
      },
    },
    {
      label: 'refused Karma JS subproject beside .NET',
      files: {
        ...dotnetRepo,
        'Demo.Tests/MathTests.cs': 'public class MathTests { [Fact] public void Adds() {} }\n',
        'web-client/package.json': JSON.stringify({
          name: 'web-client',
          scripts: { test: 'karma start' },
          devDependencies: { karma: '6.4.0' },
        }),
        'web-client/src/app.spec.js': 'describe("app", () => {});\n',
      },
    },
    {
      label: 'package.json test script inside a tests/ folder beside .NET (Avalonia pattern)',
      files: {
        ...dotnetRepo,
        'tests/webapp/package.json': JSON.stringify({
          name: 'webapp-tests',
          scripts: { test: 'karma start --single-run' },
        }),
      },
    },
  ];

  for (const item of cases) {
    const p = project(t, item.files);
    const { exit, answer } = await p.init();
    assert.equal(exit, 0, `${item.label}: ${JSON.stringify(answer)}`);
    const shown = p.shown();
    assert.match(shown, /"tool":"<program>"/u, `${item.label}: expected placeholder in:\n${shown}`);
    assert.doesNotMatch(shown, /"tool":"node"/u, `${item.label}: must not guess node:\n${shown}`);
  }
});

test('V1.327: already-configured JS suite, ignored folders, custom non-test commands, and command cap stay quiet or give manual advice', async (t) => {
  // 1. JS already configured alongside Go -> no duplicate JS suggestion.
  const both = project(t, {
    ...goRepo,
    'web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'web/package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
    'web/sum.test.js':
      'import { test, expect } from "vitest"; test("ok", () => expect(1).toBe(1));\n',
    'tools/extra.test.mjs': selfContainedNodeTest,
  });
  const bothRes = await both.init();
  assert.equal(bothRes.exit, 0);
  assert.doesNotMatch(both.shown(), /"name":"javascript-tests"/u);

  // 2. Ignored paths (.github, vendor, docs, website) and non-test Go commands emit nothing.
  const goCmd = { name: 'go-1', tool: 'go', format: 'go-json', reports: 'stdout' } as const;
  const unread = () => assert.fail('must not read ignored or ineligible files');
  assert.equal(
    javascriptExternalNote(
      [{ ...goCmd, args: ['test', '-json', './...'] }],
      ['.github/scripts/phishing.test.js', 'vendor/a.test.mjs', 'website/demo.test.mjs'],
      unread,
    ),
    null,
  );
  assert.equal(
    javascriptExternalNote(
      [{ ...goCmd, args: ['run', 'all.go'] }],
      ['tools/check.test.mjs'],
      unread,
    ),
    null,
  );

  // 3. Name collision or command cap emits manual review advice instead of exceeding limits.
  const collision = javascriptExternalNote(
    [
      {
        name: 'javascript-tests',
        tool: 'go',
        args: ['test', '-json', './...'],
        format: 'go-json',
        reports: 'stdout',
      },
    ],
    ['tools/check.test.mjs'],
    () => selfContainedNodeTest,
  );
  assert.ok(
    collision !== null && /Review the JavaScript suite/u.test(collision),
    String(collision),
  );
  assert.doesNotMatch(String(collision), /"tool":/u);

  // 4. Non-JS relative import falls back to placeholder without reading the non-JS target, while valid explicit .mjs relative import stays concrete.
  const bannerNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['helpers/banner.txt', 'helpers/banner.test.mjs'],
    (path) => {
      if (path === 'helpers/banner.txt') assert.fail('must not read non-JS import target');
      return 'import test from "node:test";\nimport "./banner.txt";\ntest("b", () => {});\n';
    },
  );
  assert.match(String(bannerNote), /"tool":"<program>"/u);

  const validRelNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['helpers/sum.mjs', 'helpers/sum.test.mjs'],
    (path) =>
      path === 'helpers/sum.mjs'
        ? 'export const sum = (a, b) => a + b;\n'
        : 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { sum } from "./sum.mjs";\ntest("sum", () => assert.equal(sum(1, 2), 3));\n',
  );
  assert.match(String(validRelNote), /"tool":"node"/u);

  // 5. Extensionless CJS require('./sum') resolves sum.js, rejects sum.cjs-only, while explicit './sum.cjs' stays concrete.
  const cjsImplicitCjsOnly = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['helpers/sum.cjs', 'helpers/a.test.cjs'],
    (path) =>
      path === 'helpers/sum.cjs'
        ? 'module.exports = (a, b) => a + b;\n'
        : 'const test = require("node:test");\nconst sum = require("./sum");\ntest("sum", () => sum(1, 2));\n',
  );
  assert.match(String(cjsImplicitCjsOnly), /"tool":"<program>"/u);

  const cjsExplicitCjs = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['helpers/sum.cjs', 'helpers/a.test.cjs'],
    (path) =>
      path === 'helpers/sum.cjs'
        ? 'module.exports = (a, b) => a + b;\n'
        : 'const test = require("node:test");\nconst sum = require("./sum.cjs");\ntest("sum", () => sum(1, 2));\n',
  );
  assert.match(String(cjsExplicitCjs), /"tool":"node"/u);

  const cjsImplicitJs = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['helpers/sum.js', 'helpers/a.test.cjs'],
    (path) =>
      path === 'helpers/sum.js'
        ? 'module.exports = (a, b) => a + b;\n'
        : 'const test = require("node:test");\nconst sum = require("./sum");\ntest("sum", () => sum(1, 2));\n',
  );
  assert.match(String(cjsImplicitJs), /"tool":"node"/u);

  // 6. V1.325 + V1.327 alignment: skip template/ and templates/ scaffolds and test_* helpers,
  //    keep template-engine/, real test_*.cjs, *.test-d.ts, and test-folder *_check.mjs visible.
  assert.equal(
    javascriptExternalNote(
      [{ ...goCmd, args: ['test', '-json', './...'] }],
      ['template/check.test.mjs', 'templates/check.test.mjs', 'tests/test_utils.cjs'],
      unread,
    ),
    null,
  );
  assert.equal(
    javascriptExternalNote(
      [{ ...goCmd, args: ['test', '-json', './...'] }],
      ['src/journal_process_check.mjs'],
      unread,
    ),
    null,
  );
  const templateEngineNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['template-engine/check.test.mjs'],
    () => selfContainedNodeTest,
  );
  assert.match(String(templateEngineNote), /"tool":"node"/u);
  assert.match(String(templateEngineNote), /template-engine\/check\.test\.mjs/u);

  const realTestPrefixNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['tests/test_card_navigation.cjs'],
    () => 'const test = require("node:test");\ntest("nav", () => {});\n',
  );
  assert.match(String(realTestPrefixNote), /"tool":"node"/u);
  assert.match(String(realTestPrefixNote), /tests\/test_card_navigation\.cjs/u);

  const typeTestNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['test/exposed.test-d.ts'],
    () => 'import { expectTypeOf } from "vitest";\nexpectTypeOf(1).toBeNumber();\n',
  );
  assert.match(String(typeTestNote), /"tool":"<program>"/u);
  assert.match(String(typeTestNote), /test\/exposed\.test-d\.ts/u);

  const checkInTestFolderNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['native/tests/journal_process_check.mjs'],
    () => 'console.log("ok");\n',
  );
  assert.match(String(checkInTestFolderNote), /"tool":"<program>"/u);
  assert.match(String(checkInTestFolderNote), /native\/tests\/journal_process_check\.mjs/u);

  const mixedPairNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['test/exposed.test-d.ts', 'template-engine/check.test.mjs'],
    () => selfContainedNodeTest,
  );
  assert.match(String(mixedPairNote), /"tool":"<program>"/u);
  assert.doesNotMatch(String(mixedPairNote), /"tool":"node"/u);

  const helperBesideRealNote = javascriptExternalNote(
    [{ ...goCmd, args: ['test', '-json', './...'] }],
    ['tests/test_utils.cjs', 'tests/test_card_navigation.cjs'],
    (path) =>
      path === 'tests/test_utils.cjs'
        ? assert.fail('must not read test_utils helper')
        : 'const test = require("node:test");\ntest("nav", () => {});\n',
  );
  assert.match(String(helperBesideRealNote), /"tool":"node"/u);
  assert.match(String(helperBesideRealNote), /tests\/test_card_navigation\.cjs/u);
  assert.doesNotMatch(String(helperBesideRealNote), /test_utils/u);
});
