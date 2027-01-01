import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/go.ts';
import { commitAll, makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const goTest = 'package demo\nimport "testing"\nfunc TestDemo(t *testing.T) {}\n';
const setup = (...paths: string[]) => {
  const sorted = paths.sort();
  const modules = new Set(sorted.filter((path) => path === 'go.mod' || path.endsWith('/go.mod')));
  return commands({
    paths: sorted,
    read: (file) =>
      file.endsWith('_test.go')
        ? goTest
        : file === 'go.work' || modules.has(file)
          ? ''
          : assert.fail(`unexpected read: ${file}`),
  });
};
const setupFiles = (files: Readonly<Record<string, string | null>>) =>
  commands({ paths: Object.keys(files).sort(), read: (file) => files[file] ?? null });
const testArgs = ['test', '-json', '-count=1', '-run=.', '-skip=', '-short=false', './...'];

test('Go runs block output examples and TestMain with testing.T, not a harness alone', () => {
  const selected = (source: string) => {
    const result = setupFiles({
      'go.mod': 'module example.com/p\n',
      'p_test.go': 'package p\n' + source,
    });
    if (typeof result === 'string') assert.fail(result);
    return result.commands.map((c) => c.args);
  };
  assert.deepEqual(selected('func Example() {}'), []);
  assert.deepEqual(selected('func Example() {println("/* Output: green */")}'), []);
  assert.deepEqual(selected('import "testing"\nfunc TestMain(m *testing.M) {}'), []);
  assert.deepEqual(selected('func Example() {\n // Output:\n}'), [testArgs]);
  assert.deepEqual(
    selected('import "fmt"\nfunc Example() {fmt.Println("red")\n /* Output: green */\n}'),
    [testArgs],
  );
  assert.deepEqual(selected('import "testing"\nfunc TestMain(t *testing.T) { t.Fatal("ran") }'), [
    testArgs,
  ]);
});

test('a root module and its nested module each run all their own tests once', () => {
  const answer = setup(
    'go.mod',
    'pkg/order_test.go',
    'pkg/total_test.go',
    'tools/go.mod',
    'tools/cli/main_test.go',
  );
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(answer.commands, [
    { name: 'go-1', tool: 'go', args: testArgs, format: 'go-json', reports: 'stdout' },
    {
      name: 'go-2',
      tool: 'go',
      args: ['-C', 'tools', ...testArgs],
      format: 'go-json',
      reports: 'stdout',
    },
  ]);
  assert.deepEqual(answer.environment, [
    'GOPATH',
    'GOMODCACHE',
    'GOCACHE',
    'GOPRIVATE',
    'XDG_CACHE_HOME',
    'APPDATA',
  ]);
});

test('Go ignores dependency modules, test data and files excluded from package discovery', () => {
  const paths = ['vendor', 'testdata', '.cache', '_tools', 'node_modules'].flatMap((dir) => [
    dir + '/go.mod',
    dir + '/demo_test.go',
  ]);
  assert.deepEqual(setup('go.work', ...paths), { commands: [], environment: [] });
  assert.deepEqual(setup('go.sum', 'order_test.go'), { commands: [], environment: [] });
  assert.deepEqual(setup('go.mod', '_draft_test.go', '.copy_test.go', 'order.go', ...paths), {
    commands: [],
    environment: [],
    withoutTests: ['.'],
  });
  assert.match(String(setup('go.work', '{reports}/go.mod', '{reports}/a_test.go')), /folder/u);
});

async function initialize(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, files);
  writeFileSync(join(repository, 'untracked_test.go'), 'package demo');
  const exit = await run(['init', '--repository', repository], host);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  return {
    answer: JSON.parse(lines.at(-1)!),
    settings: JSON.parse(readFileSync(join(repository, 'temrax.config.json'), 'utf8')),
  };
}

test('a Maven test cannot stand in for a Go module that setup cannot run', async (t) => {
  const mixed = (folder: string) => ({
    'app/pom.xml': '<project/>',
    'app/src/test/java/OrderTest.java': 'class OrderTest {}',
    'go.work': 'go 1.24\nuse ./' + folder + '\n',
    [folder + '/go.mod']: 'module example.com/orders',
    [folder + '/order_test.go']: 'package orders\nfunc TestOrder(t *testing.T) {}\n',
    [folder + '/tax_test.go']: 'package orders\nfunc TestTax(t *testing.T) {}\n',
  });
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, mixed('{reports}'));
  assert.equal(await run(['init', '--repository', repository], host), EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.ok(answer.message.includes('{reports}'));
  assert.match(answer.message, /--test-command.*--test-format go-json.*--test-reports stdout/u);
  assert.ok(!existsSync(join(repository, 'temrax.config.json')));
  const { settings } = await initialize(t, mixed('orders'));
  assert.deepEqual(
    settings.evidence.stack.commands.map(({ tool }: { tool: string }) => tool).sort(),
    ['go', 'mvn'],
  );
});

test('init adds the workspace folder once and keeps each module path as one argument', async (t) => {
  const { settings } = await initialize(t, {
    'server/go.work': 'go 1.24\nuse (\n "./Order API"\n ./tax\n)\n',
    'server/Order API/go.mod': 'module example.com/orders',
    'server/Order API/order_test.go': 'package orders\nfunc TestOrder(t *testing.T) {}\n',
    'server/tax/go.mod': 'module example.com/tax',
    'server/tax/rate_test.go': 'package tax\nfunc TestRate(t *testing.T) {}\n',
  });
  assert.deepEqual(
    settings.evidence.stack.commands,
    ['Order API', 'tax'].map((folder, index) => ({
      name: 'go-' + (index + 1),
      cwd: 'server',
      tool: 'go',
      args: ['-C', folder, ...testArgs],
      format: 'go-json',
      reports: 'stdout',
    })),
  );
});

test('init names untested modules while configuring the tested ones', async (t) => {
  const { answer, settings } = await initialize(t, {
    'server/go.mod': 'module example.com/server',
    'server/lib/go.mod': 'module example.com/lib',
    'server/api/go.mod': 'module example.com/api',
    'server/api/api_test.go': 'package api\nfunc TestApi(t *testing.T) {}\n',
  });
  assert.deepEqual(answer.notCovered, [
    { technology: 'Go', folder: 'server' },
    { technology: 'Go', folder: 'server/lib' },
  ]);
  assert.equal(settings.evidence.stack.commands.length, 1);
  assert.deepEqual(settings.evidence.stack.commands[0].args, ['-C', 'api', ...testArgs]);
  assert.equal(settings.evidence.stack.withoutTests, undefined);
});

test('an empty Go module leaves the Node adapter in place and is still named', async (t) => {
  const { answer, settings } = await initialize(t, {
    'package.json': '{}',
    'go.mod': 'module demo',
  });
  assert.equal(settings.schemaVersion, 7);
  assert.deepEqual(answer.notCovered, [{ technology: 'Go', folder: '.' }]);
});

test('an existing adapter names the whole Go project once, even with testless modules', async (t) => {
  for (const marker of ['package.json', 'pyproject.toml']) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, { [marker]: marker === 'package.json' ? '{}' : '' });
    const init = () => run(['init', '--repository', folder], host);
    assert.equal(await init(), EXIT.passed);
    const before = readFileSync(join(folder, 'temrax.config.json'), 'utf8');
    commitAll(folder, {
      'go.mod': 'module example.com/app',
      'lib/go.mod': 'module example.com/lib',
      'api/go.mod': 'module example.com/api',
      'api/api_test.go': 'package api\nfunc TestApi(t *testing.T) {}\n',
    });
    assert.equal(await init(), EXIT.passed);
    assert.equal(readFileSync(join(folder, 'temrax.config.json'), 'utf8'), before);
    assert.deepEqual(JSON.parse(lines.at(-1)!).notCovered, [{ technology: 'Go', folder: '.' }]);
  }
});

test('a Go file, go.sum or vendored module leaves a Node project alone', async (t) => {
  const { settings } = await initialize(t, {
    'package.json': '{}',
    'go.sum': '',
    'vendor/demo/go.mod': 'module demo',
    'vendor/demo/demo_test.go': 'package demo\nfunc TestDemo(t *testing.T) {}\n',
    'main.go': 'package main',
  });
  assert.equal(settings.schemaVersion, 7);
  assert.equal(settings.evidence.stack, undefined);
});

test('Go lists benchmark-only and helper-only modules under notCovered and counts Test, Example and Fuzz', async (t) => {
  // Real uber-go/zap shape: root module has tests, benchmarks/ holds only Benchmark* functions.
  const { answer, settings } = await initialize(t, {
    'go.mod': 'module go.uber.org/zap\n',
    'zap_test.go': 'package zap\nimport "testing"\nfunc TestLogger(t *testing.T) {}\n',
    'benchmarks/go.mod': 'module go.uber.org/zap/benchmarks\n',
    'benchmarks/zap_bench_test.go':
      'package benchmarks\nimport "testing"\nfunc BenchmarkZap(b *testing.B) {}\n',
    'helpers/go.mod': 'module go.uber.org/zap/helpers\n',
    'helpers/helper_test.go': [
      'package helpers',
      'import "testing"',
      '// func TestCommented(t *testing.T) {}',
      '/* func ExampleBlocked() {} */',
      'const raw = `',
      'func FuzzInRawString(f *testing.F) {}',
      '`',
      'func TestMain(m *testing.M) {}',
      'func Testhelper(t *testing.T) {}',
      'func (s *Suite) TestMethod(t *testing.T) {}',
    ].join('\n'),
  });
  assert.deepEqual(
    settings.evidence.stack.commands.map((c: { args: string[] }) => c.args),
    [testArgs],
  );
  assert.deepEqual(answer.notCovered, [
    { technology: 'Go', folder: 'benchmarks' },
    { technology: 'Go', folder: 'helpers' },
  ]);

  // A solo benchmark-only module has no runnable tests and refuses init cleanly.
  const soloBench = setupFiles({
    'go.mod': 'module example.com/bench\n',
    'bench_test.go': 'package bench\nfunc BenchmarkOnly(b *testing.B) {}\n',
  });
  assert.deepEqual(soloBench, { commands: [], environment: [], withoutTests: ['.'] });

  // Valid counterparts: Test, TestMaintenance (not TestMain), Example, Fuzz, and unreadable files.
  for (const [label, body] of [
    ['bare Test', 'package p\nfunc Test(t *testing.T) {}\n'],
    ['TestMaintenance', 'package p\nfunc TestMaintenance(t *testing.T) {}\n'],
    ['Example', 'package p\nfunc Example() {\n\t// Output:\n}\n'],
    ['Example named', 'package p\nfunc ExampleLogger_Info() {\n\t// Output:\n}\n'],
    ['Fuzz', 'package p\nfunc FuzzParse(f *testing.F) {}\n'],
    ['unreadable large test file', null],
  ] as const) {
    const res = setupFiles({ 'go.mod': 'module example.com/p\n', 'p_test.go': body });
    if (typeof res === 'string') assert.fail(`${label}: ${res}`);
    assert.equal(res.commands.length, 1, label);
    assert.equal(res.withoutTests, undefined, label);
  }
});

test('V1.114 Go: negated-tag embed fallback adds -tags, side e2e folders and build-tagged tests are named under notRun', () => {
  // Real fatedier/frp shape: //go:build !noweb + untracked //go:embed dist + //go:build noweb stub,
  // plus test/e2e suite beside unit tests in client/, pkg/, test/bench/.
  const frp = setupFiles({
    'go.mod': 'module github.com/fatedier/frp\n',
    'web/frps/embed.go':
      '//go:build !noweb\n\npackage frps\n//go:embed dist\nvar EmbedFS embed.FS\n',
    'web/frps/embed_stub.go': '//go:build noweb\n\npackage frps\n',
    'client/service_test.go':
      '//go:build !frps\n\npackage client\nfunc TestService(t *testing.T) {}\n',
    'pkg/msg/msg_test.go': 'package msg\nfunc TestMsg(t *testing.T) {}\n',
    'server/service_test.go': 'package server\nfunc TestServer(t *testing.T) {}\n',
    'test/bench/main_test.go': 'package main\nfunc TestBench(t *testing.T) {}\n',
    'test/e2e/e2e_test.go': 'package e2e\nfunc TestE2E(t *testing.T) {}\n',
    'test/e2e/compatibility/compat_test.go': 'package compat\nfunc TestCompat(t *testing.T) {}\n',
    'pkg/integration_test.go':
      '//go:build integration\n\npackage pkg\nfunc TestLiveCluster(t *testing.T) {}\n',
    'pkg/sub/more_integration_test.go':
      '//go:build integration\n\npackage sub\nfunc TestMoreCluster(t *testing.T) {}\n',
    'web/frps/embed_test.go':
      '//go:build !noweb\n\npackage frps\nfunc TestEmbedded(t *testing.T) {}\n',
  });
  if (typeof frp === 'string') assert.fail(frp);
  assert.deepEqual(frp.commands, [
    {
      name: 'go-1',
      tool: 'go',
      args: [
        'test',
        '-json',
        '-count=1',
        '-run=.',
        '-skip=',
        '-short=false',
        '-tags',
        'noweb',
        './client/...',
        './pkg/...',
        './server/...',
      ],
      format: 'go-json',
      reports: 'stdout',
    },
  ]);
  assert.deepEqual(frp.notRun, [
    {
      folder: 'web/frps',
      file: 'web/frps/embed_test.go',
      reason: 'is switched off by the tag "noweb", which setup adds because "dist" is not tracked',
    },
    {
      folder: 'pkg',
      file: 'pkg/integration_test.go',
      reason: 'requires build tag "integration" (2 folders), which default go test does not set',
    },
    {
      folder: 'test/bench',
      file: 'test/bench/main_test.go',
      reason:
        'is left out because the folder is named bench. To include it, keep all other project commands and use these Go options together `--test-command "go test -json ./test/bench/..." --test-format go-json --test-reports stdout --test-command "go test -json -count=1 -run=. -skip= -short=false -tags noweb ./client/... ./pkg/... ./server/..." --test-format go-json --test-reports stdout --test-environment GOPATH --test-environment GOMODCACHE --test-environment GOCACHE --test-environment GOPRIVATE --test-environment XDG_CACHE_HOME --test-environment APPDATA`',
    },
    {
      folder: 'test/e2e',
      file: 'test/e2e/compatibility/compat_test.go',
      reason:
        'is left out because the folder is named e2e. To include it, keep all other project commands and use these Go options together `--test-command "go test -json ./test/e2e/..." --test-format go-json --test-reports stdout --test-command "go test -json -count=1 -run=. -skip= -short=false -tags noweb ./client/... ./pkg/... ./server/..." --test-format go-json --test-reports stdout --test-environment GOPATH --test-environment GOMODCACHE --test-environment GOCACHE --test-environment GOPRIVATE --test-environment XDG_CACHE_HOME --test-environment APPDATA`',
    },
  ]);

  // Valid counterpart: when the embedded path IS tracked, no -tags flag is added; standard OS/arch
  // build tags still count as default unit tests; and `cmd/bench` (READING-597 P1, ollama shape)
  // stays inside `./...` because only `test/bench` / `tests/bench` are excluded.
  const trackedEmbed = setupFiles({
    'go.mod': 'module example.com/app\n',
    'web/embed.go': '//go:build !noweb\n\npackage web\n//go:embed dist\nvar EmbedFS embed.FS\n',
    'web/embed_stub.go': '//go:build noweb\n\npackage web\n',
    'web/dist/index.html': '<html/>',
    'pkg/unix_test.go':
      '//go:build linux || darwin\n\npackage pkg\nfunc TestUnix(t *testing.T) {}\n',
    'cmd/bench/bench_test.go': 'package bench\nfunc TestBenchCmd(t *testing.T) {}\n',
  });
  if (typeof trackedEmbed === 'string') assert.fail(trackedEmbed);
  assert.deepEqual(trackedEmbed.commands[0]!.args, testArgs);
  assert.equal(trackedEmbed.notRun, undefined);

  // Module whose ONLY tests require a custom build tag emits no command (no false no_results)
  // and names the build-tagged test under notRun.
  const tagOnly = setupFiles({
    'go.mod': 'module example.com/it\n',
    'it_test.go': '//go:build e2e\n\npackage it\nfunc TestCluster(t *testing.T) {}\n',
  });
  if (typeof tagOnly === 'string') assert.fail(tagOnly);
  assert.deepEqual(tagOnly.commands, []);
  assert.deepEqual(tagOnly.withoutTests, ['.']);
  assert.deepEqual(tagOnly.notRun, [
    {
      folder: '.',
      file: 'it_test.go',
      reason: 'requires build tag "e2e", which default go test does not set',
    },
  ]);
});

test('V1.114 N9: Bats (*.bats) and OPA Rego (*_test.rego) suites are named under notRun beside Go', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = makeRepository(root, {
    'go.mod': 'module example.com/provider\ngo 1.24\n',
    'pkg/provider_test.go': goTest,
    '.github/scripts/tests/release.bats': '@test "ok" { true; }\n',
    'tests/aws.bats': '@test "aws" { true; }\n',
    'internal/opa/policy/policy_test.rego': 'package policy\ntest_allow { true }\n',
    'test/powershell/Modules.Tests.ps1': 'Describe "m" { It "ok" { $true | Should -Be $true } }\n',
  });
  const exit = await run(['init', '--repository', repo], host);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    answer.notRun.map((e: { technology: string; folder: string; file: string }) => [
      e.technology,
      e.folder,
      e.file,
    ]),
    [
      ['Bats', '.github/scripts/tests', '.github/scripts/tests/release.bats'],
      ['Bats', 'tests', 'tests/aws.bats'],
      ['OPA Rego', 'internal/opa/policy', 'internal/opa/policy/policy_test.rego'],
      ['Pester', 'test/powershell', 'test/powershell/Modules.Tests.ps1'],
    ],
  );
});

test('V1.115 F2: go.work runs only modules listed in use directives and names other tested modules under notRun', () => {
  // knadh/koanf shape: go.work lists root + providers/env (block use with comments/quotes)
  // and omits providers/nats (has tests -> notRun) and examples/demo (no tests -> silent).
  const koanf = setupFiles({
    'go.work': [
      'go 1.24',
      '',
      'use (',
      '  . // root module',
      '  "./providers/env"',
      ')',
      'use ./parsers/json // single-line use',
    ].join('\n'),
    'go.mod': 'module example.com/koanf\n',
    'koanf_test.go': goTest,
    'providers/env/go.mod': 'module example.com/koanf/providers/env\n',
    'providers/env/env_test.go': goTest,
    'parsers/json/go.mod': 'module example.com/koanf/parsers/json\n',
    'parsers/json/json_test.go': goTest,
    'providers/nats/go.mod': 'module example.com/koanf/providers/nats\n',
    'providers/nats/nats_test.go': goTest,
    'examples/demo/go.mod': 'module example.com/koanf/examples/demo\n',
    'examples/demo/main.go': 'package main\nfunc main() {}\n',
  });
  if (typeof koanf === 'string') assert.fail(koanf);
  assert.deepEqual(
    koanf.commands.map((cmd) => cmd.args),
    [testArgs, ['-C', 'parsers/json', ...testArgs], ['-C', 'providers/env', ...testArgs]],
  );
  assert.deepEqual(koanf.notRun, [
    {
      folder: 'providers/nats',
      file: 'go.work',
      reason: 'is not listed in go.work',
    },
  ]);
  assert.equal(koanf.withoutTests, undefined);

  // Refusal / empty-command counterpart: go.work lists only an untested module while tested
  // modules sit outside go.work -> zero commands emitted and omitted tested module in notRun.
  const excludedOnly = setupFiles({
    'go.work': 'go 1.24\nuse ./core\n',
    'core/go.mod': 'module example.com/core\n',
    'core/lib.go': 'package core\n',
    'extra/go.mod': 'module example.com/extra\n',
    'extra/extra_test.go': goTest,
  });
  if (typeof excludedOnly === 'string') assert.fail(excludedOnly);
  assert.deepEqual(excludedOnly.commands, []);
  assert.deepEqual(excludedOnly.withoutTests, ['core']);
  assert.deepEqual(excludedOnly.notRun, [
    {
      folder: 'extra',
      file: 'go.work',
      reason: 'is not listed in go.work',
    },
  ]);

  // Nested go.work governs only modules beneath its folder; external-only use still excludes local tested modules.
  const nestedAndExternal = setupFiles({
    'sub/go.work': 'go 1.24\nuse ../outside\n',
    'sub/mod/go.mod': 'module example.com/sub/mod\n',
    'sub/mod/mod_test.go': goTest,
    'other/go.mod': 'module example.com/other\n',
    'other/other_test.go': goTest,
  });
  if (typeof nestedAndExternal === 'string') assert.fail(nestedAndExternal);
  assert.deepEqual(
    nestedAndExternal.commands.map((cmd) => cmd.args),
    [['-C', 'other', ...testArgs]],
  );
  assert.deepEqual(nestedAndExternal.notRun, [
    {
      folder: 'sub/mod',
      file: 'sub/go.work',
      reason: 'is not listed in sub/go.work',
    },
  ]);

  // READING-597 S1: single-line parenthesized block `use ( ./a ./b )` sets up both modules.
  const singleLineBlock = setupFiles({
    'go.work': 'go 1.24\nuse ( ./a "./b" )\n',
    'a/go.mod': 'module example.com/a\n',
    'a/a_test.go': goTest,
    'b/go.mod': 'module example.com/b\n',
    'b/b_test.go': goTest,
  });
  if (typeof singleLineBlock === 'string') assert.fail(singleLineBlock);
  assert.deepEqual(
    singleLineBlock.commands.map((cmd) => cmd.args),
    [
      ['-C', 'a', ...testArgs],
      ['-C', 'b', ...testArgs],
    ],
  );
  assert.equal(singleLineBlock.notRun, undefined);
});

test('V1.125 S5: Lua (*_spec.lua, specl *_spec.yaml) and ShellSpec (*_spec.sh) suites are named under notRun', async (t) => {
  // Beside a supported Go project: Lua busted/specl and ShellSpec are named with their folders.
  const { root, host, lines } = makeHost(t);
  const repo = makeRepository(root, {
    'go.mod': 'module example.com/app\ngo 1.24\n',
    'pkg/app_test.go': goTest,
    'spec/router_spec.lua': 'describe("router", function() it("ok", function() end) end)\n',
    'spec/spec_helper.lua': 'return {}\n',
    'spec/yaml/cli_spec.yaml': 'specify cli:\n- context ok:\n',
    'tests/shell/deploy_spec.sh': 'Describe "deploy" End\n',
    'vendor/dep/ignored_spec.lua': 'describe("x", function() end)\n',
    'testdata/ignored_spec.sh': 'Describe "x" End\n',
  });
  const exit = await run(['init', '--repository', repo], host);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    answer.notRun.map((e: { technology: string; folder: string; file: string; reason: string }) => [
      e.technology,
      e.folder,
      e.file,
    ]),
    [
      ['Lua', 'spec', 'spec/router_spec.lua'],
      ['Lua', 'spec/yaml', 'spec/yaml/cli_spec.yaml'],
      ['ShellSpec', 'tests/shell', 'tests/shell/deploy_spec.sh'],
    ],
  );

  // Non-Lua repo with `*_spec.yaml` (e.g. OpenAPI spec) does NOT trigger a false Lua notRun.
  {
    const { root: r2, host: h2, lines: l2 } = makeHost(t);
    const nonLua = makeRepository(r2, {
      'go.mod': 'module example.com/api\ngo 1.24\n',
      'api_test.go': goTest,
      'api/openapi_spec.yaml': 'openapi: 3.1.0\n',
    });
    assert.equal(await run(['init', '--repository', nonLua], h2), EXIT.passed);
    assert.equal(JSON.parse(l2.at(-1)!).notRun, undefined);
  }

  // Solo unknown suites (no supported stack) refuse init cleanly without claiming "but no test".
  {
    const { root: r3, host: h3, lines: l3 } = makeHost(t);
    const soloLua = makeRepository(r3, {
      'spec/app_spec.lua': 'describe("app", function() end)\n',
    });
    assert.equal(await run(['init', '--repository', soloLua], h3), EXIT.refused);
    const msg = String(JSON.parse(l3.at(-1)!).message);
    assert.match(msg, /Found Lua in the repository root\. Temrax has no preset for Lua yet\./u);
    assert.doesNotMatch(msg, /but no test/u);
  }

  {
    const { root: r4, host: h4, lines: l4 } = makeHost(t);
    const soloShell = makeRepository(r4, {
      'spec/cli_spec.sh': 'Describe "cli" End\n',
    });
    assert.equal(await run(['init', '--repository', soloShell], h4), EXIT.refused);
    const msg = String(JSON.parse(l4.at(-1)!).message);
    assert.match(
      msg,
      /Found ShellSpec in the repository root\. Temrax has no preset for ShellSpec yet\./u,
    );
    assert.doesNotMatch(msg, /but no test/u);
  }
});

test('V1.125 S9: Go build tags collapse to one notRun line per tag across 64 folders and multiple modules', () => {
  const files: Record<string, string> = {
    'go.mod': 'module example.com/ragflow\n',
    'unit_test.go': goTest,
  };
  // 40 packages in root module + 24 nested modules = 64 distinct folders sharing tag `integration`.
  for (let i = 1; i <= 40; i += 1) {
    const pad = String(i).padStart(2, '0');
    files[`pkg/p${pad}/it_test.go`] = `//go:build integration\n\npackage p${pad}\n${goTest}`;
  }
  for (let i = 1; i <= 24; i += 1) {
    const pad = String(i).padStart(2, '0');
    files[`mods/m${pad}/go.mod`] = `module example.com/ragflow/mods/m${pad}\n`;
    files[`mods/m${pad}/sub/it_test.go`] = `//go:build integration\n\npackage sub\n${goTest}`;
  }
  files['z/slow_test.go'] = `//go:build slow\n\npackage z\n${goTest}`;
  const res = setupFiles(files);
  if (typeof res === 'string') assert.fail(res);
  assert.deepEqual(res.notRun, [
    {
      folder: 'mods/m01/sub',
      file: 'mods/m01/sub/it_test.go',
      reason: 'requires build tag "integration" (64 folders), which default go test does not set',
    },
    {
      folder: 'z',
      file: 'z/slow_test.go',
      reason: 'requires build tag "slow", which default go test does not set',
    },
  ]);

  // Excluded go.work module whose only tests are build-tagged is named by go.work, not merged into
  // active build-tag counts.
  const withWork = setupFiles({
    'go.work': 'go 1.24\nuse .\n',
    'go.mod': 'module example.com/root\n',
    'root_test.go': goTest,
    'a/it_test.go': `//go:build integration\n\npackage a\n${goTest}`,
    'excluded/go.mod': 'module example.com/excluded\n',
    'excluded/it_test.go': `//go:build integration\n\npackage excluded\n${goTest}`,
  });
  if (typeof withWork === 'string') assert.fail(withWork);
  assert.deepEqual(withWork.notRun, [
    {
      folder: 'a',
      file: 'a/it_test.go',
      reason: 'requires build tag "integration", which default go test does not set',
    },
    {
      folder: 'excluded',
      file: 'go.work',
      reason: 'is not listed in go.work',
    },
  ]);
});

test('V1.148: Go excludes e2e* and test/integration suites while keeping normal integration packages and integration-only modules', () => {
  // kubernetes shape: test/e2e, test/e2e_node, test/e2e_kubeadm, test/e2e_dra, and test/integration
  // are excluded and named in notRun, while pkg/unit and pkg/integration remain in the command.
  const k8s = setupFiles({
    'go.mod': 'module k8s.io/kubernetes\n',
    'pkg/api/api_test.go': goTest,
    'pkg/core/core_test.go': goTest,
    'pkg/util/util_test.go': goTest,
    'pkg/sched/sched_test.go': goTest,
    'pkg/net/net_test.go': goTest,
    'pkg/integration/helper_test.go': goTest,
    'pkg/e2ee/crypto_test.go': goTest,
    'test/e2e/cluster_test.go': goTest,
    'test/e2e_node/node_test.go': goTest,
    'test/e2eNode/camel_test.go': goTest,
    'test/e2eplain/lower_test.go': goTest,
    'test/e2e_kubeadm/kubeadm_test.go': goTest,
    'test/e2e_dra/dra_test.go': goTest,
    'test/integration/apiserver_test.go': goTest,
  });
  if (typeof k8s === 'string') assert.fail(k8s);
  assert.equal(k8s.commands.length, 1);
  assert.deepEqual(k8s.commands[0]!.args, [
    'test',
    '-json',
    '-count=1',
    '-run=.',
    '-skip=',
    '-short=false',
    './pkg/...',
  ]);
  assert.deepEqual(
    k8s.notRun?.map((entry) => [
      entry.folder,
      entry.reason.includes('named integration') ? 'integration' : 'e2e',
    ]),
    [
      ['test/e2e', 'e2e'],
      ['test/e2e_dra', 'e2e'],
      ['test/e2e_kubeadm', 'e2e'],
      ['test/e2e_node', 'e2e'],
      ['test/e2eNode', 'e2e'],
      ['test/e2eplain', 'e2e'],
      ['test/integration', 'integration'],
    ],
  );

  // Counterpart: a module whose ONLY tests live under test/integration still runs `./...`.
  const integrationOnly = setupFiles({
    'go.mod': 'module example.com/itonly\n',
    'test/integration/server_test.go': goTest,
  });
  if (typeof integrationOnly === 'string') assert.fail(integrationOnly);
  assert.deepEqual(integrationOnly.commands[0]!.args?.at(-1), './...');
  assert.equal(integrationOnly.notRun, undefined);
});

test('V1.192 services: Go preset forwards DOCKER_HOST only when a tested module requires Testcontainers or Dockertest', () => {
  const goTest = 'package demo\nimport "testing"\nfunc TestOk(t *testing.T) {}\n';
  const dockerMods = [
    'module example.com/tc1\n\nrequire github.com/testcontainers/testcontainers-go v0.35.0\n',
    'module example.com/tc2\n\nrequire (\n\tgithub.com/testcontainers/testcontainers-go/modules/postgres v0.35.0\n)\n',
    'module example.com/dt\n\nrequire (\n\tgithub.com/ory/dockertest/v3 v3.11.0\n)\n',
  ];
  for (const modText of dockerMods) {
    const res = setupFiles({ 'go.mod': modText, 'demo_test.go': goTest });
    if (typeof res === 'string') assert.fail(res);
    assert.ok(res.environment.includes('DOCKER_HOST'), modText);
  }

  // Refusal twins: plain module, commented require, replace/exclude without require, or untested submodule
  // must NOT add DOCKER_HOST.
  for (const modText of [
    'module example.com/plain\n\nrequire github.com/gin-gonic/gin v1.10.0\n',
    'module example.com/commented\n\n// require github.com/testcontainers/testcontainers-go v0.35.0\n',
    'module example.com/blockcomment\n\nrequire (\n\t// github.com/testcontainers/testcontainers-go v0.35.0\n)\n',
    'module example.com/replaceonly\n\nreplace github.com/testcontainers/testcontainers-go => ./local\n',
  ]) {
    const res = setupFiles({ 'go.mod': modText, 'demo_test.go': goTest });
    if (typeof res === 'string') assert.fail(res);
    assert.ok(!res.environment.includes('DOCKER_HOST'), modText);
  }

  // Untested submodule with testcontainers does not leak DOCKER_HOST to tested sibling module.
  const excludedSub = setupFiles({
    'go.work': 'go 1.25\nuse ./app\n',
    'app/go.mod': 'module example.com/app\n',
    'app/app_test.go': goTest,
    'tools/go.mod':
      'module example.com/tools\nrequire github.com/testcontainers/testcontainers-go v0.35.0\n',
    'tools/tools_test.go': goTest,
  });
  if (typeof excludedSub === 'string') assert.fail(excludedSub);
  assert.ok(!excludedSub.environment.includes('DOCKER_HOST'));
});

test('Go carries the embed fallback into advice for a suite requiring it', () => {
  const advice = (guard: string) => {
    const result = setupFiles({
      'go.mod': 'module example.com/app\n',
      'web/embed.go': '//go:build !noweb\n\npackage web\n//go:embed dist\nvar assets embed.FS\n',
      'web/stub.go': '//go:build noweb\n\npackage web\n',
      'pkg/unit_test.go': 'package pkg\nfunc TestUnit(t *testing.T) {}\n',
      'test/e2e/app_test.go': guard + 'package e2e\nfunc TestApp(t *testing.T) {}\n',
    });
    if (typeof result === 'string') assert.fail(result);
    return result.notRun?.find(({ folder }) => folder === 'test/e2e')?.reason ?? '';
  };
  assert.ok(advice('').includes('go test -json ./test/e2e/...'));
  assert.ok(advice('//go:build noweb\n\n').includes('go test -json -tags noweb ./test/e2e/...'));
});

test('Go skips outputless Example functions, names OR/registration build tags, isolates nested integration suites, and reads Makefile GOFLAGS tags', () => {
  const unitTest = 'package app\nimport "testing"\nfunc TestOk(t *testing.T) {}\n';

  // 1. Outputless Example* does not count as a runnable test (Flipt sdk/go shape), while Example* with // Output: does.
  const outputless = setupFiles({
    'go.mod': 'module example.com/app\n',
    'app_test.go': unitTest,
    'sdk/go/go.mod': 'module example.com/app/sdk/go\n',
    'sdk/go/example_test.go': 'package sdk\nfunc ExampleClient() { _ = 1 }\n',
  });
  if (typeof outputless === 'string') assert.fail(outputless);
  assert.equal(outputless.commands.length, 1);
  assert.deepEqual(outputless.withoutTests, ['sdk/go']);

  const withOutput = setupFiles({
    'go.mod': 'module example.com/app\n',
    'example_test.go':
      'package app\nimport "fmt"\nfunc ExampleAdd() { fmt.Println(2)\n// Output: 2\n}\n',
  });
  if (typeof withOutput === 'string') assert.fail(withOutput);
  assert.equal(withOutput.commands.length, 1);

  // 2. Tag-gated test registration file beside a runnable test AND OR build-tag alternatives (lightning-terminal shape).
  const litd = setupFiles({
    'go.mod': 'module example.com/litd\n',
    'itest/litd_test.go': unitTest,
    'itest/litd_test_list_on_test.go':
      '//go:build itest\npackage itest\nvar allTestCases = []string{"a"}\n',
    'session/sql_store_test.go':
      '//go:build test_db_postgres || test_db_sqlite\npackage session\nimport "testing"\nfunc TestStore(t *testing.T) {}\n',
  });
  if (typeof litd === 'string') assert.fail(litd);
  const tagReasons = (litd.notRun ?? []).map((e) => `${e.folder}:${e.reason}`);
  assert.ok(
    tagReasons.some((r) => r.includes('itest') && r.includes('"itest"')),
    JSON.stringify(tagReasons),
  );
  assert.ok(
    tagReasons.some((r) => r.includes('session') && r.includes('"test_db_postgres"')),
    JSON.stringify(tagReasons),
  );
  assert.ok(
    tagReasons.some((r) => r.includes('session') && r.includes('"test_db_sqlite"')),
    JSON.stringify(tagReasons),
  );

  // 3. Nested integration-only Go module (Flipt build/testing/integration) and Complement harness (Synapse complement/).
  const nestedInteg = setupFiles({
    'go.mod': 'module example.com/flipt\n',
    'internal/server_test.go': unitTest,
    'build/go.mod': 'module example.com/flipt/build\n',
    'build/testing/integration/api_test.go': unitTest,
    'complement/go.mod':
      'module example.com/synapse/complement\nrequire github.com/matrix-org/complement v0.1.0\n',
    'complement/tests/main_test.go':
      'package tests\nimport ("testing"; "github.com/matrix-org/complement")\nfunc TestMain(m *testing.M) { complement.TestMain(m, "synapse") }\nfunc TestSync(t *testing.T) {}\n',
  });
  if (typeof nestedInteg === 'string') assert.fail(nestedInteg);
  assert.equal(nestedInteg.commands.length, 1);
  assert.equal(nestedInteg.withoutTests, undefined);
  assert.ok(
    nestedInteg.notRun?.some((e) => e.folder === 'build/testing/integration'),
    JSON.stringify(nestedInteg.notRun),
  );
  assert.ok(
    nestedInteg.notRun?.some((e) => e.folder === 'complement' && /Complement/u.test(e.reason)),
    JSON.stringify(nestedInteg.notRun),
  );

  // 4. Makefile: single literal unconditional exported GOFLAGS -tags=... (myduckserver shape) vs
  //    unexported, recipe-only, unexported-after-export, conditional, or conflicting twins.
  const myduck = setupFiles({
    'go.mod': 'module example.com/myduck\n',
    Makefile: 'GOFLAGS ?= -tags=duckdb_arrow\nexport GOFLAGS\n',
    'server_test.go': unitTest,
  });
  if (typeof myduck === 'string') assert.fail(myduck);
  assert.ok(
    myduck.commands[0]?.args?.includes('-tags') &&
      myduck.commands[0]?.args?.includes('duckdb_arrow'),
    JSON.stringify(myduck.commands[0]?.args),
  );

  // Refusal twins: unexported GOFLAGS (even when mentioned in build/echo/test recipes) and
  // exported-then-unexported GOFLAGS must NEVER turn a build-tag refusal into a guessed command.
  for (const makefile of [
    'GOFLAGS := -tags=integration\nbuild:\n\tgo build $(GOFLAGS) ./...\ntest:\n\tgo test ./...\n',
    'GOFLAGS := -tags=integration\ntest:\n\tgo build $(GOFLAGS) ./... && go test ./...\n',
    'GOFLAGS := -tags=integration\ntest:\n\techo "go test $(GOFLAGS)"\n\tgo test ./...\n',
    'export GOFLAGS := -tags=integration\nunexport GOFLAGS\n',
    'export GOFLAGS := -tags=integration\noverride GOFLAGS := -tags=smoke\ntest:\n\tgo test ./...\n',
    'export GOFLAGS := -tags=integration\nundefine GOFLAGS\n',
    'export GOFLAGS := -tags=integration\nifdef CI\nGOFLAGS := -tags=ci\nendif\n',
  ]) {
    const buildOnlyTag = setupFiles({
      'go.mod': 'module example.com/buildonly\n',
      Makefile: makefile,
      'it_test.go': `//go:build integration\n${unitTest}`,
    });
    if (typeof buildOnlyTag === 'string') assert.fail(buildOnlyTag);
    assert.deepEqual(buildOnlyTag.commands, [], makefile);
    assert.ok(
      buildOnlyTag.notRun?.some((e) => e.reason.includes('"integration"')),
      `${makefile}: ${JSON.stringify(buildOnlyTag.notRun)}`,
    );
  }

  for (const makefile of [
    'GOFLAGS := -ldflags "-s -w"\n',
    'ifdef CI\nGOFLAGS = -tags=integration\nendif\n',
    'GOFLAGS := -tags=integration\ntest:\n\tgo test $(GOFLAGS) ./...\n',
    'export GOFLAGS := -tags=first\nexport GOFLAGS := -tags=second\n',
    'export GOFLAGS := -tags=first\ntest:\n\tGOFLAGS=-tags=override go test ./...\n',
    'export GOFLAGS := -tags=first\ntest: GOFLAGS := -tags=override\n',
  ]) {
    const twin = setupFiles({
      'go.mod': 'module example.com/plain\n',
      Makefile: makefile,
      'server_test.go': unitTest,
    });
    if (typeof twin === 'string') assert.fail(twin);
    assert.ok(!twin.commands[0]?.args?.includes('-tags'), makefile);
  }
});

test('V1.299: Go splits excluded-suite package lists to stay within schema arg limits and refuses cleanly past command limit', async (t) => {
  // grpc/grpc-go shape: 70 sibling unit packages beside nested internal/xds/test/e2e.
  const files: Record<string, string> = {
    'go.mod': 'module example.com/grpc\n',
    'internal/xds/test/e2e/e2e_test.go': goTest,
    'internal/xds/unit_test.go': goTest,
  };
  const expectedPkgs: string[] = [];
  for (let i = 1; i <= 70; i += 1) {
    const name = `pkg${String(i).padStart(2, '0')}`;
    files[`${name}/unit_test.go`] = goTest;
    expectedPkgs.push(`./${name}/...`);
  }

  const answer = setupFiles(files);
  assert.ok(typeof answer !== 'string', String(answer));
  assert.ok(answer.commands.length >= 2 && answer.commands.length <= 64);
  for (const cmd of answer.commands) {
    assert.ok((cmd.args?.length ?? 0) <= 64, `${cmd.name} exceeded 64 args: ${cmd.args?.length}`);
  }
  const allPatterns = answer.commands.flatMap((cmd) => (cmd.args ?? []).slice(6));
  for (const pkg of expectedPkgs) {
    assert.ok(allPatterns.includes(pkg), `missing ${pkg}`);
  }
  assert.ok(!allPatterns.some((pattern) => pattern.includes('internal/xds/test/e2e')));
  assert.ok(answer.notRun?.some((entry) => entry.folder === 'internal/xds/test/e2e'));

  // End-to-end `temrax init` succeeds (never fails with misleading `--test-command` invalid_option).
  const { root, host, lines } = makeHost(t);
  const dir = makeRepository(root, files);
  assert.equal(await run(['init', '--repository', dir], host), 0, lines.join('\n'));
  const output = JSON.parse(lines.at(-1)!);
  assert.equal(output.exit, 0);
  assert.ok(output.commands.length >= 2);
  for (const cmd of output.commands) {
    assert.ok(cmd.args.length <= 64);
  }

  // Refusal twin: more than 64 commands needed across modules refuses explicitly instead of failing schema validation.
  const huge: Record<string, string> = {
    'go.mod': 'module example.com/root\n',
  };
  for (let i = 1; i <= 65; i += 1) {
    const mod = `mod${String(i).padStart(2, '0')}`;
    huge[`${mod}/go.mod`] = `module example.com/${mod}\n`;
    huge[`${mod}/unit_test.go`] = goTest;
  }
  const tooMany = setupFiles(huge);
  assert.equal(typeof tooMany, 'string');
  assert.match(String(tooMany), /--test-command/u);
  assert.match(String(tooMany), /go-json/u);

  const { root: root2, host: host2, lines: lines2 } = makeHost(t);
  const hugeDir = makeRepository(root2, huge);
  assert.equal(
    await run(['init', '--repository', hugeDir], host2),
    EXIT.refused,
    lines2.join('\n'),
  );
  const refused = JSON.parse(lines2.at(-1)!);
  assert.notEqual(refused.refusal, 'invalid_option');
  assert.match(String(refused.message), /at most 64/u);
});
