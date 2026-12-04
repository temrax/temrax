// The `node` runner in a workspace project: the root's `test` script alone says nothing about a
// member that runs tests of its own, so such a member makes the suite unknown; a member without a
// `test` script, or one that plainly runs another shipped runner's tool, leaves the root's answer.
// Claims 4 and 18 at the runner boundary. Projects are invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { nodeRunner } from '@temrax/runner-node';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-node-workspaces-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const oneTest = "import test from 'node:test';\ntest('one', () => {});\n";
const rootScript = JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } });
const workspace = { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' };
const toy = (extra: Readonly<Record<string, string>> = {}) => ({
  'package.json': rootScript,
  'test/a.test.mjs': oneTest,
  'packages/alpha/package.json': '{}',
  'packages/alpha/src/b.test.mjs': oneTest,
  ...extra,
});

test('without a workspace declaration the root script is the answer, as before', (t) => {
  assert.deepEqual(nodeRunner({ root: project(t, toy()) }).tests(), {
    outcome: 'found',
    files: ['test/a.test.mjs'],
    definite: true,
  });
});

test('a member that runs tests of its own makes the suite unknown, never the root answer alone', (t) => {
  for (const script of [
    'node --test "src/*.test.mjs"',
    'node ../../tools/run-tests.mjs',
    'pnpm run test:unit',
    'jest',
  ]) {
    const member = JSON.stringify({ scripts: { test: script } });
    const root = project(t, toy({ ...workspace, 'packages/alpha/package.json': member }));
    assert.deepEqual(
      nodeRunner({ root }).tests(),
      { outcome: 'unknown', reason: 'member_tests' },
      script,
    );
  }
});

test('members without tests of their own leave the root answer', (t) => {
  for (const manifest of [
    '{}',
    JSON.stringify({ scripts: { build: 'tsc' } }),
    JSON.stringify({ scripts: { test: 'vitest run' } }),
  ]) {
    const root = project(t, toy({ ...workspace, 'packages/alpha/package.json': manifest }));
    assert.deepEqual(
      nodeRunner({ root }).tests(),
      { outcome: 'found', files: ['test/a.test.mjs'], definite: true },
      manifest,
    );
  }
});

test('an unread workspace declaration or member manifest is unknown', (t) => {
  const cases: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
    [toy({ 'pnpm-workspace.yaml': 'packages: [packages/*]\n' }), 'workspace_unread'],
    [toy({ ...workspace, 'packages/alpha/package.json': '{' }), 'manifest_unread'],
    [
      toy({ ...workspace, 'packages/alpha/package.json': JSON.stringify({ scripts: [] }) }),
      'manifest_unread',
    ],
  ];
  for (const [files, reason] of cases)
    assert.deepEqual(nodeRunner({ root: project(t, files) }).tests(), {
      outcome: 'unknown',
      reason,
    });
});
