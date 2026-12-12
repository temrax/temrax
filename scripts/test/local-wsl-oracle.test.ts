// Expected partitions from the local selection rules, before the implementation.
// The selector, host list, repository contents and installed tools play no part in the oracle.
import assert from 'node:assert/strict';
import test from 'node:test';
import { selectionSummary, wslPlan } from '../ci/local-selection.ts';

const router = 'packages/router/test/router.test.ts';
const other = 'packages/router-extra/test/router.test.ts';
const script = 'scripts/test/pinned-review.test.ts';
const hook = '.githooks/test/hooks.test.ts';
const source = 'packages/router/src/index.ts';
const tools = { gitleaks: false, gh: true };

function deferred(file: string, reason = 'host exclusion') {
  return { file, reason };
}

test('only a change in the matching package brings its selected test to WSL', () => {
  const left = [deferred(router), deferred(other), deferred(script)];
  assert.deepEqual(wslPlan(['docs/guide.md'], left, tools), { run: [], left });
  assert.deepEqual(wslPlan([source], left, tools), {
    run: [router],
    left: [deferred(other), deferred(script)],
  });
  assert.deepEqual(wslPlan([source, 'packages/router-extra/README.md'], left, tools), {
    run: [router, other],
    left: [deferred(script)],
  });
});

test('removing the option or removing the file from the selection prevents its run', () => {
  const left = [deferred(router)];
  assert.deepEqual(wslPlan([source], left, tools), { run: [router], left: [] });
  assert.deepEqual(wslPlan([source], left, undefined), { run: [], left });
  assert.deepEqual(wslPlan([source], [], tools), { run: [], left: [] });
});

test('a script change brings only selected script tests, even beside a package change', () => {
  const left = [deferred(script), deferred(router), deferred(hook)];
  assert.deepEqual(wslPlan([source, 'scripts-old/ci/a.ts'], left, tools), {
    run: [router],
    left: [deferred(script), deferred(hook)],
  });
  assert.deepEqual(wslPlan([source, 'scripts/ci/a.ts'], left, tools), {
    run: [script, router],
    left: [deferred(hook)],
  });
});

test('only the three workflow files that use the Python environment need pytest', () => {
  for (const [folder, name] of [
    ['cli', 'synthetic-suite'],
    ['cli', 'stack-adapter'],
    ['runner-pytest', 'real-pytest'],
  ]) {
    const changes = [`packages/${folder}/package.json`];
    const integration = `packages/${folder}/test/${name}.test.ts`;
    const unit = `packages/${folder}/test/${name}-unit.test.ts`;
    assert.deepEqual(wslPlan(changes, [deferred(integration)], tools), {
      run: [],
      left: [deferred(integration, 'needs pytest')],
    });
    assert.deepEqual(wslPlan(changes, [deferred(unit)], tools), { run: [unit], left: [] });
  }
});

test('the hook users in scripts need the scanner in the distribution', () => {
  const files = ['scripts/test/checked-gh.test.ts', 'scripts/test/bootstrap-hooks.test.ts'];
  const left = files.map((file) => deferred(file));
  const changes = ['scripts/checked-gh.ts'];
  assert.deepEqual(wslPlan(changes, left, tools), {
    run: [],
    left: files.map((file) => deferred(file, 'needs gitleaks')),
  });
  assert.deepEqual(wslPlan(changes, left, { ...tools, gitleaks: true }), { run: files, left: [] });
});

test('only the review starter test needs the default GitHub CLI location', () => {
  const changes = ['scripts/pinned-review.ts'];
  const twin = 'scripts/test/pinned-review-gegenprobe.test.ts';
  const left = [deferred(script), deferred(twin)];
  assert.deepEqual(wslPlan(changes, left, tools), { run: [script, twin], left: [] });
  assert.deepEqual(wslPlan(changes, left, { ...tools, gh: false }), {
    run: [twin],
    left: [deferred(script, 'needs gh')],
  });
});

test('a WSL failure alone changes a successful command to a failure, as does a host failure', () => {
  const host = { run: 2, failed: 0 };
  const wsl = { distribution: 'Example', run: 3, failed: 0, seconds: '4.20' };
  const result = { head: 'abcdef012345', seconds: '6.00', left: 5, host, wsl };
  assert.deepEqual(selectionSummary(result), {
    line: 'local selection: 2 run, 0 failed; WSL Example: 3 run, 0 failed in 4.20 s; 5 left to CI, 6.00 s at abcdef0',
    exitCode: 0,
  });
  assert.equal(selectionSummary({ ...result, wsl: { ...wsl, failed: 1 } }).exitCode, 1);
  assert.equal(selectionSummary({ ...result, host: { ...host, failed: 1 } }).exitCode, 1);
});

test('without WSL the original line and exit status apply on success and failure', () => {
  for (const failed of [0, 1]) {
    const host = { run: 2, failed };
    assert.deepEqual(selectionSummary({ head: 'abcdef012345', seconds: '1.00', left: 8, host }), {
      line: `local selection: 2 run, ${failed} failed, 8 left to CI, 1.00 s at abcdef0`,
      exitCode: failed,
    });
  }
});
