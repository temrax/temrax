// Decision table from "Local selection before queueing". Expected sets are written here
// directly, independent of the command's file lists, the CI selector and the filesystem.
import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionTests } from '../ci/local-selection.ts';

const guards = ['scripts/test/ci-select.test.ts', 'scripts/test/self-hosting.test.ts'];
const readers = [
  'packages/core/test/evidence.test.ts',
  'packages/core/test/execution.test.ts',
  'packages/core/test/observation.test.ts',
];
const planner = 'scripts/test/ci-runner.test.ts';
const oracle = 'packages/core/test/verify-contracts-oracle.test.ts';
const remote = [
  'packages/core/test/evidence-seams.test.ts',
  'scripts/test/pinned-review.test.ts',
  'scripts/test/pinned-gate.test.ts',
  'scripts/test/keeper-runtime.test.ts',
  'packages/slots/test/slots.test.ts',
  'scripts/test/unclassified.test.ts',
  'packages/core/test/new.test.ts',
  'test/ci-select.test.mjs',
  'scripts/test/nested/self-hosting.test.ts',
];
const files = [...guards, ...readers, planner, oracle, ...remote, 'scripts/test/support/setup.ts'];
const touched = [oracle, ...remote, 'scripts/test/removed.test.ts'];

function check(selected: readonly string[] | null, run: string[], left: string[]) {
  const result = partitionTests(selected, files, touched);
  assert.deepEqual([...result.run].sort(), run.sort());
  assert.deepEqual(result.left.map(({ file }) => file).sort(), left.sort());
  for (const { file, reason } of result.left) assert.ok(reason.trim(), file);
}

test('a concrete list runs safe readers even if untouched and leaves every process fixture to CI', () => {
  check([...readers, planner, ...remote], [...readers, planner], [...remote]);
});

test('the whole suite runs both guards and only touched safe tests alongside them', () => {
  check(null, [...guards, oracle], [...remote, ...readers, planner]);
});

test('an empty selection adds neither guards nor touched tests', () => {
  check([], [], []);
});
