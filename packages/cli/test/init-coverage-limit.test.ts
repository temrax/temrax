import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from './support/init-project.ts';

test('init names empty workspace members once and lists every path in JSON', async (t) => {
  const gaps = Array.from({ length: 24 }, (_, i) => 'packages/lib' + String(i).padStart(2, '0'));
  const p = project(t, {
    'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/excluded'] }),
    'packages/cart/package.json': '{"name":"cart","scripts":{"test":"node --test"}}',
    'packages/cart/order.test.js': '',
    'api/composer.json': JSON.stringify({
      scripts: {
        test: 'php smoke.php',
        'test:api': 'php api.php',
        'test:cart': 'php cart.php',
        'test:unit': 'php unit.php',
      },
    }),
    'packages/excluded/package.json': '{"name":"excluded"}',
    ...Object.fromEntries(
      gaps.map((path) => [path + '/package.json', JSON.stringify({ name: path.slice(9) })]),
    ),
  });
  const first = await p.init();
  assert.equal(first.exit, 0, JSON.stringify(first.answer));
  const shown = p.shown();
  assert.match(shown, /24 .*packages\/lib00.*packages\/lib01.*packages\/lib02/u);
  assert.doesNotMatch(shown, /lib03|excluded|test:unit/u);
  assert.match(shown, /4 Composer.*api.*test:api.*test:cart/u);
  assert.match(JSON.stringify(first.answer.notRun), /test:unit/u);
  assert.equal(first.answer.notCovered.length, 19);
  assert.equal(first.answer.omitted, 5);
  const full = await p.init('--json');
  assert.deepEqual(full.answer.changed, []);
  assert.deepEqual(
    full.answer.notCovered,
    gaps.map((folder) => ({ technology: 'JavaScript', folder })),
  );
  assert.match(JSON.stringify(full.answer.notRun), /test:unit/u);
});

test('empty workspace members leave room for Playwright and other projects', async (t) => {
  const p = project(t, {
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { 'test:e2e': 'playwright test' },
    }),
    'packages/cart/package.json': '{"name":"cart","scripts":{"test":"node --test"}}',
    'packages/cart/order.test.js': '',
    ...Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => [
        `packages/lib${String(i).padStart(2, '0')}/package.json`,
        JSON.stringify({ name: 'lib' + i }),
      ]),
    ),
    'tools/go.mod': 'module example.com/tools\n',
    'tools/main.go': 'package main\nfunc main() {}\n',
  });
  const first = await p.init();
  assert.equal(first.exit, 0, JSON.stringify(first.answer));
  const shown = p.shown();
  assert.match(shown, /Playwright/u);
  assert.match(shown, /Go in "tools"/u);
  assert.match(shown, /24 workspace members/u);
  assert.doesNotMatch(shown, /\d+ more\.|lib03/u);
  assert.match(JSON.stringify(first.answer.notRun), /test:e2e/u);
  assert.deepEqual(first.answer.notCovered[0], { technology: 'Go', folder: 'tools' });
  assert.equal(first.answer.notCovered.length + first.answer.notRun.length, 20);
  const full = await p.init('--json');
  assert.deepEqual(full.answer.changed, []);
  assert.deepEqual(first.answer.notRun, full.answer.notRun);
  assert.equal(full.answer.notCovered.length, 25);
  assert.equal(
    first.answer.omitted,
    full.answer.notCovered.length - first.answer.notCovered.length,
  );
});

test('init distinguishes empty members from a test script or file under a root runner', async (t) => {
  const p = project(t, {
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'node --test' },
    }),
    'root.test.js': '',
    'packages/a/package.json': '{"name":"a"}',
    'packages/a/price.test.js': '',
    'packages/b/package.json': '{"name":"b","scripts":{"test:unit":"node --test"}}',
    'packages/c/package.json': '{"name":"c","scripts":{"build":"tsc"}}',
    'packages/d/package.json': '{"name":"d"}',
    'packages/d/tests/price.js': "import test from 'node:test'; test('price', () => {});",
  });
  const first = await p.init();
  assert.equal(first.exit, 0, JSON.stringify(first.answer));
  assert.deepEqual(first.answer.notCovered, [{ technology: 'JavaScript', folder: 'packages/c' }]);
  assert.match(p.shown(), /packages\/c/u);
  assert.match(JSON.stringify(first.answer.notRun), /packages\/d\/tests\/price.js/u);
});

test('init names empty workspace members with a custom or saved command', async (t) => {
  const p = project(t, {
    'package.json': '{"workspaces":["packages/*"]}',
    'packages/one/package.json': '{"name":"one"}',
    'check.js': '',
  });
  const chosen = await p.init(
    '--test-command',
    'node check.js',
    '--test-format',
    'exit-code',
    '--test-reports',
    'stdout',
  );
  assert.equal(chosen.exit, 0, JSON.stringify(chosen.answer));
  for (const { answer } of [chosen, await p.init('--json')])
    assert.deepEqual(answer.notCovered, [{ technology: 'JavaScript', folder: 'packages/one' }]);
});

test('init lists members even when no workspace package has a test', async (t) => {
  const names = ['a', 'b', 'c', 'd'];
  const p = project(t, {
    'package.json': '{"workspaces":["packages/*"]}',
    ...Object.fromEntries(
      names.map((name) => ['packages/' + name + '/package.json', JSON.stringify({ name })]),
    ),
  });
  const first = await p.init();
  assert.equal(first.answer.refusal, 'stack_unknown');
  assert.match(first.answer.message, /4 workspace members.*packages\/a.*packages\/b.*packages\/c/u);
  assert.doesNotMatch(first.answer.message, /packages\/d/u);
  const full = await p.init('--json');
  assert.deepEqual(
    full.answer.notCovered,
    names.map((name) => ({ technology: 'JavaScript', folder: 'packages/' + name })),
  );
});

test('a nested script example names its folder and the saved scripts need no notice', async (t) => {
  const p = project(t, {
    'api/composer.json': JSON.stringify({ scripts: { 'test:unit': 'php unit.php' } }),
    'api/unit.php': '<?php',
  });
  const first = await p.init('--json');
  assert.match(first.answer.message, /composer run test:unit.*--test-folder "?api/u);
  assert.match(JSON.stringify(first.answer.notRun), /test:unit/u);
  const selected = await p.init(
    '--test-command',
    'composer run-script test:unit',
    '--test-format',
    'exit-code',
    '--test-reports',
    'stdout',
    '--test-folder',
    'api',
  );
  assert.equal(selected.exit, 0, JSON.stringify(selected.answer));
  assert.equal(selected.answer.notRun, undefined);
  assert.doesNotMatch(p.shown(), /also found tests of PHP/u);
  assert.equal((await p.init('--json')).answer.notRun, undefined);
});

const composerScripts = {
  'composer.json': JSON.stringify({
    scripts: {
      test: 'php tests/all.php',
      'test:unit': ['php tests/unit.php'],
      'test:integration': 'php tests/integration.php',
      lint: 'php -l src/cart.php',
    },
  }),
  'tests/all.php': '<?php',
  'tests/unit.php': '<?php',
  'tests/integration.php': '<?php',
};

test('init offers a Composer test script and keeps naming only the omitted scripts', async (t) => {
  const p = project(t, composerScripts);
  const first = await p.init();
  assert.equal(first.answer.refusal, 'stack_unknown');
  assert.match(
    first.answer.message,
    /--test-command "composer run test" --test-format exit-code --test-reports stdout/u,
  );
  assert.match(first.answer.message, /test:unit/u);
  assert.match(first.answer.message, /test:integration/u);
  assert.doesNotMatch(first.answer.message, /phpunit|lint/iu);
  const chosen = await p.init(
    '--test-command',
    'composer run test',
    '--test-format',
    'exit-code',
    '--test-reports',
    'stdout',
  );
  assert.equal(chosen.exit, 0, JSON.stringify(chosen.answer));
  const again = await p.init('--json');
  assert.deepEqual(again.answer.changed, []);
  for (const { answer } of [chosen, again]) {
    const left = JSON.stringify(answer.notRun);
    assert.match(left, /test:integration/u);
    assert.match(left, /test:unit/u);
    assert.doesNotMatch(left, /phpunit|lint|\\?"test\\?"/iu);
  }
});

test('a Node plan names the Composer test scripts without assuming PHPUnit', async (t) => {
  const p = project(t, {
    ...composerScripts,
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.test.js': '',
  });
  const { exit, answer } = await p.init();
  assert.equal(exit, 0);
  assert.match(answer.hint, /"tool":"composer".*"run","test"/u);
  assert.match(JSON.stringify(answer.notRun), /test:unit/u);
  assert.doesNotMatch(JSON.stringify(answer), /phpunit/iu);
});

const files = (count: number) => ({
  'go.mod': 'module example.com/shop\n',
  'cart_test.go': 'package shop\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
  ...Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      'demo' + String(i).padStart(3, '0') + '/package.json',
      '{"name":"demo"}',
    ]),
  ),
});

test('init limits long coverage lists and can recover every entry after setup', async (t) => {
  const p = project(t, files(521));
  const first = await p.init();
  assert.equal(first.exit, 0);
  assert.equal(first.answer.notCovered.length, 20);
  assert.equal(first.answer.omitted, 501);
  const shown = p.shown();
  assert.match(shown, /demo019/u);
  assert.doesNotMatch(shown, /demo020/u);
  assert.match(shown, /501 more.*temrax init --json/u);
  const full = await p.init('--json');
  assert.equal(full.exit, 0);
  assert.deepEqual(full.answer.changed, []);
  assert.equal(full.answer.notCovered.length, 521);
  assert.equal(full.answer.notCovered[520].folder, 'demo520');
  assert.equal(full.answer.omitted, undefined);
  assert.equal(p.shown(), '');
});

test('init shows all twenty entries at the boundary and accepts --json on the first call', async (t) => {
  const p = project(t, files(20));
  assert.equal((await p.init()).answer.notCovered.length, 20);
  assert.doesNotMatch(p.shown(), /more.*--json/u);
  const large = project(t, files(21));
  const full = await large.init('--json');
  assert.equal(full.exit, 0);
  assert.equal(full.answer.notCovered.length, 21);
  assert.equal(large.shown(), '');
});

test('notCovered and notRun share the twenty slots in their original order', async (t) => {
  const p = project(t, {
    ...files(19),
    'other_test.go': 'package shop\nimport "testing"\nfunc TestOther(t *testing.T) {}\n',
    'test/bench/cart_test.go': 'package cart\nfunc TestBenchmark(t *testing.T) {}\n',
    'test/e2e/cart_test.go': 'package cart\nfunc TestCheckout(t *testing.T) {}\n',
  });
  const { answer } = await p.init();
  assert.equal(answer.notCovered?.length, 19);
  assert.equal(answer.notRun?.length, 1);
  assert.equal(answer.omitted, 1);
  assert.match(p.shown(), /1 more.*--json/u);
  const full = await p.init('--json');
  assert.deepEqual(full.answer.changed, []);
  assert.deepEqual(full.answer.notCovered, answer.notCovered);
  assert.equal(full.answer.notRun.length, 2);
  assert.deepEqual(full.answer.notRun[0], answer.notRun[0]);
});

test('--json never attributes a different preset to explicit commands', async (t) => {
  const p = project(t, files(25));
  const custom = await p.init('--test-command', 'make test', '--test-reports', 'results.xml');
  assert.equal(custom.exit, 0);
  const repeated = await p.init('--json');
  assert.equal(repeated.exit, 0);
  assert.deepEqual(repeated.answer.changed, []);
  assert.equal(repeated.answer.notCovered, undefined);
  assert.equal(repeated.answer.omitted, undefined);
  assert.equal(p.commands()[0]?.tool, 'make');
});

test('a required review does not hide the full list for unchanged commands', async (t) => {
  const p = project(t, files(21));
  const initial = await p.init();
  assert.equal(initial.answer.omitted, 1);
  const path = join(p.folder, 'temrax.config.json');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.review = { required: [{ role: 'code-review', paths: 'repository' }] };
  const text = JSON.stringify(settings, null, 2) + '\n';
  writeFileSync(path, text);
  const full = await p.init('--json');
  assert.equal(full.exit, 0, JSON.stringify(full.answer));
  assert.deepEqual(full.answer.changed, []);
  assert.equal(full.answer.notCovered?.length, 21);
  assert.equal(readFileSync(path, 'utf8'), text);
});

test('init keeps refused side suites and distinct skipped technologies inside the twenty notRun slots', async (t) => {
  // 1. Refused side technology behind >20 JS separate-script notices (Dify / AutoGPT shape):
  const extraScripts = Object.fromEntries(
    Array.from({ length: 22 }, (_, i) => [
      // V1.484: each watch script has a sentence of its own, other scripts share one.
      'test:case' + String(i).padStart(2, '0'),
      'vitest --watch',
    ]),
  );
  const pRefused = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', ...extraScripts },
      devDependencies: { vitest: '3.0.0' },
    }),
    ...Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [
        `src/app${i}.test.ts`,
        'import { test } from "vitest"; test("ok", () => {});\n',
      ]),
    ),
    'api/pyproject.toml': '[project]\nname = "api"\n[tool.pytest.ini_options]\n',
    'api/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'api/tests/unit/test_a.py': 'def test_a():\n    assert True\n',
    'api/tests/integration/test_b.py': 'def test_b():\n    assert True\n',
  });
  const firstRefused = await pRefused.init();
  assert.equal(firstRefused.exit, 0, JSON.stringify(firstRefused.answer));
  assert.equal(firstRefused.answer.notRun?.length, 20);
  assert.ok(firstRefused.answer.omitted > 0);
  assert.ok(
    firstRefused.answer.notRun.some(
      (entry: { technology: string; folder: string; reason: string }) =>
        entry.technology === 'Python' &&
        entry.folder === 'api' &&
        /could not be configured automatically/u.test(entry.reason),
    ),
    JSON.stringify(firstRefused.answer.notRun),
  );
  const fullRefused = await pRefused.init('--json');
  assert.equal(fullRefused.exit, 0);
  assert.deepEqual(fullRefused.answer.notRun.slice(0, 20), firstRefused.answer.notRun);

  // 2. One distinct second technology behind >20 entries of the first technology (Ghidra / Deepseek shape):
  const goTags = Object.fromEntries(
    Array.from({ length: 22 }, (_, i) => {
      const tag = 'tag' + String(i).padStart(2, '0');
      return [
        `pkg/${tag}/check_test.go`,
        `//go:build ${tag}\npackage ${tag}\nimport "testing"\nfunc TestTag(t *testing.T) {}\n`,
      ];
    }),
  );
  const pMultiTech = project(t, {
    'go.mod': 'module example.com/shop\ngo 1.24\n',
    'cart_test.go': 'package shop\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
    ...goTags,
    'ops/deploy.tests.ps1': 'Describe "Deploy" {}\n',
    'policy/auth_test.rego': 'package auth\ntest_allow { true }\n',
  });
  const firstMulti = await pMultiTech.init();
  assert.equal(firstMulti.exit, 0, JSON.stringify(firstMulti.answer));
  assert.equal(firstMulti.answer.notRun?.length, 20);
  assert.equal(firstMulti.answer.omitted, 4);
  const techs = new Set(firstMulti.answer.notRun.map((e: { technology: string }) => e.technology));
  assert.ok(techs.has('Go'), JSON.stringify([...techs]));
  assert.ok(techs.has('Pester'), JSON.stringify([...techs]));
  assert.ok(techs.has('OPA Rego'), JSON.stringify([...techs]));
  const fullMulti = await pMultiTech.init('--json');
  assert.equal(fullMulti.exit, 0);
  assert.deepEqual(fullMulti.answer.notRun.slice(0, 20), firstMulti.answer.notRun);

  // 3. Cross-tier protection: 20 Tier-1 Pester folders must NOT hide a Tier-2 JavaScript
  //    separate-script notice (`e2e:checkout`), both without and with a Tier-0 refused Python suite.
  const pesterFolders = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `ops/p${String(i + 1).padStart(2, '0')}/deploy.Tests.ps1`,
        'Describe "Deploy" { It "ok" {} }\n',
      ]),
    );
  const vitestBase = {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'e2e:checkout': 'node scripts/checkout.mjs' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': '{"name":"shop","lockfileVersion":3,"packages":{}}\n',
    'yarn.lock': '# yarn lockfile v1\n',
    ...Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [
        `src/app${i}.test.ts`,
        'import { test } from "vitest"; test("ok", () => {});\n',
      ]),
    ),
  };

  const pCrossTier = project(t, { ...vitestBase, ...pesterFolders(20) });
  const crossRes = await pCrossTier.init();
  assert.equal(crossRes.exit, 0, JSON.stringify(crossRes.answer));
  assert.equal(crossRes.answer.omitted, 1);
  // Competing yarn.lock stays exempt alongside the 20 suite slots (21 total in machine output).
  assert.equal(crossRes.answer.notRun?.length, 21);
  assert.ok(
    crossRes.answer.notRun.some(
      (e: { technology: string; reason: string }) =>
        e.technology === 'JavaScript' && e.reason.includes('"e2e:checkout"'),
    ),
    JSON.stringify(crossRes.answer.notRun),
  );
  assert.ok(
    crossRes.answer.notRun.some((e: { technology: string }) => e.technology === 'Pester'),
    JSON.stringify(crossRes.answer.notRun),
  );
  const crossFull = await pCrossTier.init('--json');
  assert.equal(crossFull.exit, 0);
  assert.deepEqual(crossFull.answer.notRun.slice(0, 21), crossRes.answer.notRun);

  const pCrossTierWithRefusal = project(t, {
    ...vitestBase,
    ...pesterFolders(20),
    'api/pyproject.toml': '[project]\nname = "api"\n[tool.pytest.ini_options]\n',
    'api/uv.lock': 'version = 1\n[[package]]\nname = "pytest"\n',
    'api/tests/unit/test_a.py': 'def test_a():\n    assert True\n',
    'api/tests/integration/test_b.py': 'def test_b():\n    assert True\n',
  });
  const refusalCrossRes = await pCrossTierWithRefusal.init();
  assert.equal(refusalCrossRes.exit, 0, JSON.stringify(refusalCrossRes.answer));
  assert.equal(refusalCrossRes.answer.omitted, 2);
  const suiteEntries = refusalCrossRes.answer.notRun.filter(
    (e: { reason: string }) => !/^is a competing /u.test(e.reason),
  );
  assert.equal(suiteEntries.length, 20);
  assert.equal(suiteEntries[0].technology, 'Python');
  assert.ok(
    suiteEntries.some(
      (e: { technology: string; reason: string }) =>
        e.technology === 'JavaScript' && e.reason.includes('"e2e:checkout"'),
    ),
    JSON.stringify(suiteEntries),
  );
  assert.ok(
    suiteEntries.some((e: { technology: string }) => e.technology === 'Pester'),
    JSON.stringify(suiteEntries),
  );

  // Boundary: at 19 Pester folders + 1 JS notice (20 suite entries total), original ordering stays untouched.
  const pBoundary = project(t, { ...vitestBase, ...pesterFolders(19) });
  const boundaryRes = await pBoundary.init();
  assert.equal(boundaryRes.exit, 0, JSON.stringify(boundaryRes.answer));
  assert.equal(boundaryRes.answer.omitted, undefined);
  const boundarySuites = boundaryRes.answer.notRun.filter(
    (e: { reason: string }) => !/^is a competing /u.test(e.reason),
  );
  assert.equal(boundarySuites.length, 20);
  assert.equal(boundarySuites[0].technology, 'JavaScript');
});
