// Regression test for #543 Finding 8 (carried in judged `commands/setup.ts:238` via #542):
// Refused Python suites that use Django's `tests.py` convention must be counted by Rule 1 so
// they cannot silently escape refusal when outnumbering a smaller covered suite.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { recognizedCommands } from '../src/commands/setup.ts';
import type { FoundProject } from '../src/presets/index.ts';
import type { Preset } from '../src/presets/types.ts';

const goCovered: Preset = {
  title: 'Go',
  markers: ['go.mod'],
  commands: () => ({
    commands: [
      {
        name: 'go',
        tool: 'go',
        args: ['test', '-json', './...'],
        format: 'go-json',
        reports: [{ files: '{reports}/go.json' }],
      },
    ],
    environment: [],
  }),
};

const pythonRefused: Preset = {
  title: 'Python',
  markers: ['manage.py'],
  commands: () => 'Django manage.py requires a custom test command.',
};

test('Rule 1 counts Django tests.py files in a refused Python suite against covered suites', (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-django-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects: readonly FoundProject[] = [
    { folder: 'api', preset: goCovered },
    { folder: 'web', preset: pythonRefused },
  ];

  // Two refused Django `tests.py` files strictly outnumber one covered Go test -> stack_unsupported.
  const twoDjango = [
    'api/go.mod',
    'api/sum_test.go',
    'web/manage.py',
    'web/app1/tests.py',
    'web/app2/tests.py',
  ];
  assert.throws(
    () => recognizedCommands(root, twoDjango, null, projects),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Django manage\.py/u.test(error.message),
  );

  // Control: when covered Go has two test files (>= 2 refused Django tests.py), setup succeeds
  // and lists the refused Python suite in `notRun`.
  const twoEach = [
    'api/go.mod',
    'api/sum_test.go',
    'api/other_test.go',
    'web/manage.py',
    'web/app1/tests.py',
    'web/app2/tests.py',
  ];
  const result = recognizedCommands(root, twoEach, null, projects);
  assert.ok(result.setup);
  assert.equal(result.notRun?.length, 1);
  assert.equal(result.notRun?.[0]?.technology, 'Python');
  assert.equal(result.notRun?.[0]?.folder, 'web');
});

test('Rule 1 does not count Django tests.py for active covered Python, and honors preset refusedTestFiles', (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-django-covered-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pythonCovered: Preset = {
    title: 'Python',
    markers: ['requirements.txt'],
    commands: () => ({ commands: [], environment: [], keepAdapter: true }),
  };
  const bazelRefused: Preset = {
    title: 'Bazel',
    markers: ['MODULE.bazel'],
    commands: () => 'Found Bazel tests in BUILD.bazel.',
  };
  const readStub = () => 'cc_test(name = "unit")\n';

  // Covered Python with only `app/tests.py` (which default pytest does not discover) + 1 refused
  // Bazel test must refuse with stack_unsupported instead of selecting Python with 0 discovered files.
  const projects: readonly FoundProject[] = [
    { folder: '.', preset: pythonCovered },
    { folder: '.', preset: bazelRefused },
  ];
  // Write BUILD.bazel so `reader(root, '.')` sees the Bazel test rule when counting Bazel files.
  writeFileSync(join(root, 'BUILD.bazel'), readStub());
  const djangoOnlyPaths = ['requirements.txt', 'app/tests.py', 'MODULE.bazel', 'BUILD.bazel'];
  assert.throws(
    () => recognizedCommands(root, djangoOnlyPaths, 'python', projects),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Bazel/u.test(error.message),
  );

  // Control twin: a real pytest-discoverable `app/test_cart.py` selects Python and lists Bazel in notRun.
  const pytestPaths = ['requirements.txt', 'app/test_cart.py', 'MODULE.bazel', 'BUILD.bazel'];
  const covered = recognizedCommands(root, pytestPaths, 'python', projects);
  assert.equal(covered.setup, null);
  assert.equal(covered.notRun?.length, 1);
  assert.equal(covered.notRun?.[0]?.technology, 'Bazel');

  // Optional preset `refusedTestFiles` hook lets a refused preset report custom-pattern test files.
  const customRefused: Preset = {
    title: 'Python',
    markers: ['pyproject.toml'],
    commands: () => 'Custom pytest pattern requires explicit command.',
    refusedTestFiles: ({ paths }) =>
      paths.filter((p) => /(?:^|\/)check_[^/]*\.py$/u.test(p)).length,
  };
  const customProjects: readonly FoundProject[] = [
    { folder: 'api', preset: goCovered },
    { folder: 'py', preset: customRefused },
  ];
  assert.throws(
    () =>
      recognizedCommands(
        root,
        [
          'api/go.mod',
          'api/sum_test.go',
          'py/pyproject.toml',
          'py/tests/unit/check_a.py',
          'py/tests/integration/check_b.py',
        ],
        null,
        customProjects,
      ),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'stack_unsupported' &&
      /Custom pytest pattern/u.test(error.message),
  );
});
