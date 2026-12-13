// The expected paths on each side are written out independently of the selection rule.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { buildView, openCheckout, readFunctions, type ReviewView } from '../src/index.ts';
import { memoryObjects } from './support/objects.ts';
import { checkoutRoot } from './support/view.ts';

const files = {
  'docs/other.md': 'unchanged',
  'package.json': '{}',
  'packages/a/package.json': '{}',
  'packages/a/src/x.ts': 'export const x = 1;',
  'packages/a/test/x.test.ts': "import '@temrax/c';",
  'packages/a/private.txt': 'excluded',
  'packages/b/package.json': '{}',
  'packages/b/src/y.ts': "export { y } from '@temrax/c';",
  'packages/b/test/y.test.ts': 'test',
  'packages/c/package.json': '{}',
  'packages/c/src/z.ts': 'export const y = 2;',
  'packages/c/private.txt': 'excluded',
  'packages/d/package.json': '{}',
  'packages/d/src/types.ts': 'export type D = number;',
  'pnpm-workspace.yaml': 'packages: [packages/*]',
  'scripts/tool.ts': 'export const tool = 1;',
  'temrax.config.json': '{}',
  'tsconfig.build.json': '{}',
  'tsconfig.json': '{}',
};

function viewOf(
  change: Record<string, string>,
  before: Record<string, string> = {},
  exclude = ['private.txt'],
) {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ ...files, ...before }),
    candidate: objects.commit({ ...files, ...change }),
    security: { exclude, secretPatterns: [] },
  });
}

function assertPaths(view: ReviewView, expected: readonly string[]) {
  for (const side of ['base', 'candidate'] as const)
    assert.deepEqual(
      view.files[side].map((file) => file.path),
      expected,
    );
}

test('an import in a comment adds package c while only package a contributes tests and omissions', async () => {
  const view = await viewOf({
    'packages/a/src/x.ts': "export const x = 2; // import '@temrax/c';",
  });
  const expected = [
    'package.json',
    'packages/a/package.json',
    'packages/a/src/x.ts',
    'packages/a/test/x.test.ts',
    'packages/c/package.json',
    'packages/c/src/z.ts',
    'pnpm-workspace.yaml',
    'temrax.config.json',
    'tsconfig.build.json',
    'tsconfig.json',
  ];
  assertPaths(view, expected);
  assert.deepEqual(view.omissions, [
    { item: 'base:packages/a/private.txt', reason: 'excluded' },
    { item: 'candidate:packages/a/private.txt', reason: 'excluded' },
  ]);
});

function withImports() {
  return viewOf(
    { 'packages/a/src/x.ts': "import { y } from '@temrax/b'; export const x = y;" },
    {
      'packages/a/src/x.ts':
        "import type { D } from '../../d/src/types.ts'; export const x: D = 1;",
    },
  );
}

test('a changed source includes direct imports from either side without their tests or dependencies', async () => {
  const view = await withImports();
  const expected = [
    'package.json',
    'packages/a/package.json',
    'packages/a/src/x.ts',
    'packages/a/test/x.test.ts',
    'packages/b/package.json',
    'packages/b/src/y.ts',
    'packages/d/package.json',
    'packages/d/src/types.ts',
    'pnpm-workspace.yaml',
    'temrax.config.json',
    'tsconfig.build.json',
    'tsconfig.json',
  ];
  assertPaths(view, expected);
});

test('an excluded changed source selects none of its imports from either side', async () => {
  const view = await viewOf(
    { 'packages/a/src/x.ts': "import '@temrax/b';" },
    { 'packages/a/src/x.ts': "import '@temrax/d';" },
    ['private.txt', 'packages/a/src/x.ts'],
  );
  assertPaths(view, [
    'package.json',
    'packages/a/package.json',
    'packages/a/test/x.test.ts',
    'pnpm-workspace.yaml',
    'temrax.config.json',
    'tsconfig.build.json',
    'tsconfig.json',
  ]);
});

for (const [description, source] of [
  [
    'an import after a regex literal',
    "const pattern = () => /`/; import('@temrax/b'); const label = `x`;",
  ],
  ['a package name in a string', "const label = 'see @temrax/b/src/y';"],
  ['a double-quoted relative path in a comment', '// "../../b/src/y.ts"'],
  ['a backtick-quoted relative path', 'const path = `./../../b/src/y.ts`;'],
] as const) {
  test(`${description} selects package b`, async () => {
    const view = await viewOf({ 'packages/a/src/x.ts': source });
    assertPaths(view, [
      'package.json',
      'packages/a/package.json',
      'packages/a/src/x.ts',
      'packages/a/test/x.test.ts',
      'packages/b/package.json',
      'packages/b/src/y.ts',
      'pnpm-workspace.yaml',
      'temrax.config.json',
      'tsconfig.build.json',
      'tsconfig.json',
    ]);
  });
}

test('the API and checkout release the same files on each side', async (t) => {
  const view = await withImports();
  const api = readFunctions(view);
  const checkout = await openCheckout(view, checkoutRoot());
  t.after(() => checkout.remove());
  for (const commit of ['base', 'candidate']) {
    const listed = api.call('list_files', JSON.stringify({ commit, prefix: '' })).split('\n');
    const folder = join(checkout.path, commit);
    const checkedOut = readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .sort();
    assert.deepEqual(checkedOut, listed);
  }
});

test('a docs-only change keeps just the changed document and governing files', async () => {
  const view = await viewOf({ 'docs/other.md': 'changed' });
  assertPaths(view, [
    'docs/other.md',
    'package.json',
    'pnpm-workspace.yaml',
    'temrax.config.json',
    'tsconfig.build.json',
    'tsconfig.json',
  ]);
});

test('a tooling change keeps the whole released tree', async () => {
  const view = await viewOf({ 'scripts/tool.ts': 'export const tool = 2;' });
  const expected = [
    'docs/other.md',
    'package.json',
    'packages/a/package.json',
    'packages/a/src/x.ts',
    'packages/a/test/x.test.ts',
    'packages/b/package.json',
    'packages/b/src/y.ts',
    'packages/b/test/y.test.ts',
    'packages/c/package.json',
    'packages/c/src/z.ts',
    'packages/d/package.json',
    'packages/d/src/types.ts',
    'pnpm-workspace.yaml',
    'scripts/tool.ts',
    'temrax.config.json',
    'tsconfig.build.json',
    'tsconfig.json',
  ];
  assertPaths(view, expected);
});
