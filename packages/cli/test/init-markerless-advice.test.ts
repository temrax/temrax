import assert from 'node:assert/strict';
import test from 'node:test';
import { recognizedCommands } from '../src/commands/setup.ts';
import { CliRefusal } from '../src/outcome.ts';
import { writeFiles } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

test('a filename alone does not establish pytest or replace the other suites', (t) => {
  const { root } = makeHost(t);
  writeFiles(root, {
    'tools/test_image.py': 'raise SystemExit("standalone tool")\n',
    'tools/tests/test_size.py': 'def test_size(): pass\n',
    'go.mod': 'module example.com/shop\n',
    'cart_test.go': 'package shop\nimport "testing"\nfunc TestCart(t *testing.T) {}\n',
  });
  for (const covered of [false, true]) {
    const paths = ['tools/test_image.py', 'tools/tests/test_size.py', 'go.mod'];
    if (covered) paths.push('cart_test.go');
    assert.throws(
      () => recognizedCommands(root, paths, null),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal);
        assert.equal(error.code, 'stack_unsupported');
        assert.match(error.message, /tools\/test_image\.py.*matches a Python test filename/u);
        assert.match(error.message, /in "tools"\?/u);
        if (covered) {
          assert.match(error.message, /every test command.*--test-command.*--test-reports/u);
          assert.match(error.message, /go test/u);
          assert.match(error.message, /python -B/u);
        } else {
          assert.match(
            error.message,
            /If pytest collects.*--test-command.*--junitxml.*--test-reports/u,
          );
        }
        return true;
      },
    );
  }
});
