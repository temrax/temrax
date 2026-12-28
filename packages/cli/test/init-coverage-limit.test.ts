import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from './support/init-project.ts';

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
      'e2e:case' + String(i).padStart(2, '0'),
      'node scripts/run-e2e.mjs',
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
});
