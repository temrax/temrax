import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

test('a helper under tests does not turn a package marker into a Node test command', async (t) => {
  for (const script of [undefined, 'node --test checks/verify.js']) {
    const files: Files = {
      'package.json': JSON.stringify({ scripts: { test: script } }),
      'tests/helpers.js': 'export const helper = 42;\n',
      'ci/test_plan.py': 'def test_plan(): pass\n',
      ...(script ? { 'checks/verify.js': 'require("node:test")("cart",()=>{});\n' } : {}),
    };
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, files);
    const exit = await run(['init', '--repository', folder], host);
    const result = JSON.parse(lines.at(-1)!);
    if (script) {
      assert.equal(exit, EXIT.passed, JSON.stringify(result));
      assert.equal(
        result.notRun.find((item: { file: string }) => item.file === 'ci/test_plan.py')?.technology,
        'Python',
      );
    } else {
      assert.equal(exit, EXIT.refused, JSON.stringify(result));
      assert.equal(result.refusal, 'stack_unsupported');
      assert.match(result.message, /ci\/test_plan\.py/u);
      assert.deepEqual(result.changed ?? [], []);
    }
  }
});

test('Bazel counts ignore the same examples as discovery when comparing to Go', async (t) => {
  const build = 'py_test(name="cart", srcs=["cart.py"])\n';
  for (const extra of ['', 'examples/tests/BUILD', 'src/tests/BUILD']) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, {
      'go.mod': 'module example.com/cart\n',
      'cart_test.go': 'package cart\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
      WORKSPACE: '',
      'tests/BUILD': build,
      ...(extra ? { [extra]: build } : {}),
    });
    const exit = await run(['init', '--repository', folder], host);
    const result = JSON.parse(lines.at(-1)!);
    if (extra.startsWith('src/')) {
      assert.equal(exit, EXIT.refused, JSON.stringify(result));
      assert.equal(result.refusal, 'stack_unsupported');
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(result));
      assert.equal(result.commands[0].tool, 'go');
      assert.ok(
        result.notRun.some((entry: { technology: string }) => entry.technology === 'Bazel'),
      );
    }
  }
});
