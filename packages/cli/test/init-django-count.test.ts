// Regression test for #543 Finding 8 (carried in judged `commands/setup.ts:238` via #542):
// Refused Python suites that use Django's `tests.py` convention must be counted by Rule 1 so
// they cannot silently escape refusal when outnumbering a smaller covered suite.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
