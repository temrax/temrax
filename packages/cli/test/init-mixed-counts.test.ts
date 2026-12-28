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

const nested: Files = {
  'pom.xml': '<project/>',
  'src/test/java/CartTest.java': '',
  'app/build.sbt': 'Test / skip := true\n',
  'app/src/test/java/PriceTest.java': '',
  'app/src/test/java/TaxTest.java': '',
};

test('two tests in a refused sbt project cannot also count for its Maven parent', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, nested);
  const exit = await run(['init', '--repository', repository], host);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.refused, JSON.stringify(result));
  assert.equal(result.refusal, 'stack_unsupported');
  assert.match(result.message, /Scala in "app"/u);
  assert.deepEqual(result.changed ?? [], []);
});

test('a sibling with the same prefix still counts towards the Maven tie', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, { ...nested, 'apple/src/test/java/ShopTest.java': '' });
  const exit = await run(['init', '--repository', repository], host);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.commands[0].tool, 'mvn');
  assert.ok(result.notRun.some((item: { file: string }) => item.file === 'app/build.sbt'));
});

const mixedBuild: Files = {
  'CMakeLists.txt': 'project(cart)\n',
  'MODULE.bazel': 'module(name = "cart")\n',
  'core/BUILD.bazel': 'cc_test(name = "order", srcs = ["order_test.cc"])\n',
  'core/order_test.cc': '',
};

test('one Bazel target beside an unregistered CMake build gets one refusal', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, mixedBuild);
  const exit = await run(['init', '--repository', repository], host);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.refused);
  assert.equal(result.refusal, 'stack_unsupported');
  assert.match(result.message, /Found Bazel tests in core\/BUILD\.bazel/u);
  assert.equal(result.message.match(/bazel-testlogs/gu)?.length, 1);
  assert.doesNotMatch(result.message, /Found C or C\+\+/u);
});

test('one Go test ties a single Bazel build file even with CMake beside it', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, {
    ...mixedBuild,
    'go.mod': 'module example.com/cart\n',
    'cart_test.go': 'package cart\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
  });
  const exit = await run(['init', '--repository', repository], host);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.commands[0].tool, 'go');
  assert.deepEqual(
    result.notRun.map((item: { technology: string }) => item.technology),
    ['Bazel'],
  );
});

test('a registered CTest suite still runs beside a Bazel workspace', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, {
    ...mixedBuild,
    'CMakeLists.txt': 'project(cart)\nenable_testing()\nadd_test(NAME basket COMMAND basket)\n',
    'basket_test.cc': '',
  });
  const exit = await run(['init', '--repository', repository], host);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.commands[0].tool, 'cmake');
  assert.ok(result.notRun.some((item: { technology: string }) => item.technology === 'Bazel'));
});

const goCart: Files = {
  'go.mod': 'module example.com/cart\n',
  'cart_test.go': 'package cart\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
};

test('an earlier sample BUILD cannot hide a real Bazel target beside CMake', async (t) => {
  const files = {
    'CMakeLists.txt': 'project(cart)\n',
    WORKSPACE: '',
    'examples/BUILD': 'cc_test(name = "sample")\n',
    'src/BUILD.bazel': 'cc_test(name = "order", srcs = ["order_test.cc"])\n',
    'src/order_test.cc': '',
  };
  for (const withGo of [false, true]) {
    const { root, host, lines } = makeHost(t);
    const repository = makeRepository(root, withGo ? { ...files, ...goCart } : files);
    const exit = await run(['init', '--repository', repository], host);
    const result = JSON.parse(lines.at(-1)!);
    if (withGo) {
      assert.equal(exit, EXIT.passed, JSON.stringify(result));
      assert.equal(result.commands[0].tool, 'go');
      assert.deepEqual(
        result.notRun.map((item: { technology: string }) => item.technology),
        ['Bazel'],
      );
    } else {
      assert.equal(exit, EXIT.refused);
      assert.equal(result.refusal, 'stack_unsupported');
      assert.match(result.message, /Found Bazel tests in src\/BUILD\.bazel/u);
      assert.doesNotMatch(result.message, /examples\/BUILD|Found C or C\+\+/u);
    }
  }
});

test('a nested CMake marker cannot erase native Flutter host tests from the refusal count', async (t) => {
  const files = {
    ...goCart,
    'pubspec.yaml':
      'name: shop\nflutter:\n  plugin:\n    platforms:\n      android:\n        pluginClass: Shop\n',
    'example/android/settings.gradle.kts': 'include(":app")',
    'android/build.gradle.kts': 'plugins {\n  id("com.android.library")\n}\n',
    'android/CMakeLists.txt': 'project(shop)\n',
    'android/src/test/kotlin/TaxTest.kt': 'class TaxTest {}',
    'android/src/test/kotlin/PriceTest.kt': 'class PriceTest {}',
  };
  for (const tie of [false, true]) {
    const { root, host, lines } = makeHost(t);
    const repository = makeRepository(
      root,
      tie
        ? {
            ...files,
            'order_test.go': 'package cart\nimport "testing"\nfunc TestOrder(t *testing.T) {}\n',
          }
        : files,
    );
    const exit = await run(['init', '--repository', repository], host);
    const result = JSON.parse(lines.at(-1)!);
    if (tie) {
      assert.equal(exit, EXIT.passed, JSON.stringify(result));
      assert.equal(result.commands[0].tool, 'go');
      assert.ok(result.notRun.some((item: { file: string }) => item.file === 'pubspec.yaml'));
    } else {
      assert.equal(exit, EXIT.refused, JSON.stringify(result));
      assert.equal(result.refusal, 'stack_unsupported');
      assert.match(result.message, /Flutter plugin.*native tests/u);
      assert.deepEqual(result.changed ?? [], []);
    }
  }
});
