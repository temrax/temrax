import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { findProjects } from '../src/presets/index.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

test('a Bazel workspace registers targets in its own test folders', async (t) => {
  for (const path of ['tests/BUILD', 'lib/test/unit/BUILD.bazel', '__tests__/BUILD']) {
    const { root, host, lines } = makeHost(t);
    const repository = makeRepository(root, {
      'MODULE.bazel': 'module(name = "shop")\n',
      [path]: 'py_test(name = "tax", srcs = ["tax.py"])\n',
    });
    await run(['init', '--repository', repository], host);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.refusal, 'stack_unsupported', path);
    assert.ok(answer.message.includes(path));
    assert.match(answer.message, /Bazel.*bazel-testlogs.*--test-reports/u);
    assert.deepEqual(answer.changed ?? [], []);
  }
});

test('sample builds and unrelated markers below tests are still ignored', () => {
  const paths = [
    'WORKSPACE',
    'tests/package.json',
    'tests/WORKSPACE',
    'tests/BUILD',
    'deps/tests/BUILD',
    'tests/vendor/a/BUILD',
    'tests/fixtures/BUILD.bazel',
    'examples/tests/BUILD',
    'tests/testdata/BUILD',
  ];
  const projects = findProjects(paths);
  assert.deepEqual(
    projects.map((p) => [p.folder, p.preset.title]),
    [['.', 'Bazel']],
  );
  const answer = projects[0]!.preset.commands({
    paths,
    read: (path) =>
      path === 'tests/BUILD' ? 'py_library(name = "helper")' : 'py_test(name = "example")',
  });
  assert.deepEqual(answer, { commands: [], environment: [] });
});
