import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPaths, localPlan, runSelection } from '../ci/local-selection.ts';

const guard = 'scripts/test/ci-select.test.ts';
const settings = 'scripts/test/self-hosting.test.ts';
const helper = 'packages/core/test/evidence-seams.test.ts';
const launcher = 'scripts/test/pinned-review.test.ts';
const reader = 'packages/core/test/observation.test.ts';
const wholeFile = 'packages/router/test/own-view.test.ts';
const config = 'temrax.config.json';

function planFor(changes: string[], extra: Record<string, string> = {}) {
  const contents: Record<string, string> = {
    [guard]: '',
    [settings]: "read('temrax.config.json')",
    [reader]: "read('../../../temrax.config.json')",
    [helper]: "read('../../../temrax.config.json')",
    [launcher]: "read('temrax.config.json')",
    [wholeFile]: '',
    [config]: '{}',
    'test/support-modules.test.mjs': '',
    ...extra,
  };
  return localPlan(changes, { files: Object.keys(contents), read: (file) => contents[file]! });
}

for (const name of ['queue-gate-v4-gegenprobe', 'config-version-guard', 'observation-trigger']) {
  test(`a new ${name} that lists a folder runs the selector guard locally`, () => {
    const file = `scripts/test/${name}.test.ts`;
    // A listing in the invented file only. This test does not enumerate the repository.
    const listing = ['readdirSync', '(folder)'].join('');
    const plan = planFor([file], { [file]: listing });
    assert.ok(plan.run.includes(guard));
    assert.ok(!plan.run.includes(settings), 'a concrete selection does not add both guards');
    assert.ok(plan.left.some((row) => row.file === wholeFile));
  });
}

test('the changed input determines the readers, including a new relative reference', () => {
  const other = 'scripts/fixtures/other.json';
  const example = 'packages/core/test/execution.test.ts';
  const tree = { [other]: '{}', [example]: `read('../../../${other}')` };
  assert.deepEqual(planFor([config], tree).run, [reader, settings]);
  assert.deepEqual(planFor([other], tree).run, [example]);
  assert.deepEqual(planFor([other], { ...tree, [example]: '' }).run, []);
});

test('a failed reader does not hide the next result, and no helper or launcher starts', () => {
  const plan = planFor([config]);
  const ran: string[] = [];
  const lines: string[] = [];
  const failed = runSelection(
    plan,
    (file) => {
      ran.push(file);
      return file !== reader;
    },
    (line) => lines.push(line),
  );
  assert.equal(failed, 1);
  assert.deepEqual(ran, [reader, settings]);
  for (const file of [helper, launcher]) {
    assert.ok(lines.some((line) => line.startsWith(`left to CI: ${file} (`)));
  }
  assert.ok(lines.some((line) => line.startsWith(`failed: ${reader}`) && line.endsWith(' s)')));
  assert.ok(lines.some((line) => line.startsWith(`passed: ${settings}`) && line.endsWith(' s)')));
  assert.equal(
    runSelection(
      plan,
      () => true,
      () => {},
    ),
    0,
  );
});

test('a change to the planner alone runs the unchanged runner and all other listed tests', () => {
  const planner = 'scripts/ci/plan.ts';
  const runner = 'scripts/test/ci-runner.test.ts';
  const plan = planFor([planner], { [planner]: '', [runner]: '' });
  assert.deepEqual([...plan.run].sort(), [reader, runner, guard, settings]);
});

test('the whole suite leaves a newly renamed unlisted test to CI and drops its old name', () => {
  const old = 'packages/core/test/old.test.ts';
  const renamed = 'packages/core/test/renamed.test.ts';
  const plan = planFor([old, renamed, helper], { [renamed]: '' });
  assert.deepEqual([...plan.run].sort(), [reader, guard, settings]);
  assert.deepEqual(plan.left.map(({ file }) => file).sort(), [
    helper,
    renamed,
    wholeFile,
    launcher,
    'test/support-modules.test.mjs',
  ]);
  assert.ok(!plan.run.includes(old));
});

test('a private path stops the scan before any candidate is read', () => {
  for (const name of ['.env', '.ENV.example', 'keys.env', 'private.pem', '.local/file']) {
    assert.throws(() => checkPaths([`scripts/test/${name}`]), /private path/);
  }
  checkPaths(['scripts/test/ordinary.test.ts', 'packages/cli/src/keys.ts']);
});
