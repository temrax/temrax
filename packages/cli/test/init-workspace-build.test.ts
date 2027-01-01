import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

function setup(project: Readonly<Record<string, string>>) {
  const input = {
    paths: Object.keys(project).sort(),
    read: (path: string) => project[path] ?? null,
    ignored: (path: string) => project['.gitignore'] === 'dist/\n' && path.includes('/dist/'),
  };
  const result = commands(input);
  if (typeof result === 'string') assert.fail(result);
  return { ...result, shown: result.notes?.join('\n') ?? '' };
}

const library = {
  name: '@shop/tax',
  version: '1.0.0',
  main: './dist/index.js',
  scripts: { build: 'tsc' },
};
const root = {
  private: true,
  workspaces: ['packages/*'],
  devDependencies: { vitest: '3.0.0' },
};
const cart = {
  name: 'cart',
  scripts: { test: 'vitest run' },
  dependencies: { '@shop/tax': '*' },
};
const files = {
  '.gitignore': 'dist/\n',
  'package.json': JSON.stringify(root),
  'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
  'packages/tax/package.json': JSON.stringify(library),
  'packages/tax/tsconfig.json': '{"compilerOptions":{"outDir":"dist"}}',
  'packages/tax/index.ts': 'export const rate = 5;',
  'packages/cart/package.json': JSON.stringify(cart),
  'packages/cart/cart.test.ts': "import {rate} from '@shop/tax';",
};

const advice =
  'Build dependencies, then this package, before testing. Keep a plain node --test script intact. ' +
  'For evidence.stack.commands see https://github.com/temrax/temrax/blob/main/docs/technologies/javascript.md#building-workspace-packages';
const taxNote =
  'Workspace package "@shop/tax" is imported by the tests in "packages/cart". ' +
  'Its entry point is "packages/tax/dist/index.js", which Git ignores. ' +
  'No build step found. ' +
  advice;

test('the note names the ignored entry and leaves the test command alone', () => {
  const p = setup(files);
  assert.equal(p.shown, taxNote);
  assert.deepEqual(p.commands, setup({ ...files, '.gitignore': '' }).commands);
  assert.equal(p.commands.length, 1);
  assert.deepEqual(p.commands[0]?.args?.slice(0, 3), ['--workspace=packages/cart', 'run', 'test']);
});

test('an API that imports tax needs its dependencies built first, regardless of folder order', () => {
  const p = setup({
    ...files,
    'packages/api/package.json': JSON.stringify({
      ...library,
      name: '@shop/api',
      types: './dist/index.d.ts',
      dependencies: { '@shop/tax': '*' },
    }),
    'packages/api/index.ts': "import {rate} from '@shop/tax';",
    'packages/tax/package.json': JSON.stringify({ ...library, types: './dist/index.d.ts' }),
    'packages/cart/cart.test.ts': "import '@shop/api';",
  });
  assert.equal(p.shown, taxNote.replaceAll('tax', 'api'));
});

test('a root build for web is never suggested for tax', () => {
  const p = setup({
    ...files,
    'package.json': JSON.stringify({
      ...root,
      scripts: { build: 'npm run build --workspace=web' },
    }),
    'packages/web/package.json': JSON.stringify({ name: 'web', scripts: { build: 'tsc' } }),
    'packages/tax/package.json': JSON.stringify({ ...library, scripts: { compile: 'tsc' } }),
  });
  assert.equal(p.shown, taxNote);
});

test('pnpm setup reports a conditional export without running the build', () => {
  const p = setup({
    ...files,
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'package.json': JSON.stringify({ ...root, packageManager: 'pnpm@10.0.0' }),
    'packages/cart/package.json': JSON.stringify({
      ...cart,
      dependencies: { '@shop/tax': 'workspace:*' },
    }),
    'packages/tax/package.json': JSON.stringify({
      name: library.name,
      exports: { '.': { import: './dist/index.js' } },
      scripts: { build: 'node build.js' },
    }),
    'packages/tax/build.js': "require('node:fs').writeFileSync('started','');",
  });
  assert.equal(p.shown, taxNote);
});

test('Yarn reports the same entry', () => {
  const { 'package-lock.json': _lock, ...workspace } = files;
  const p = setup({ ...workspace, 'yarn.lock': '# yarn lockfile v1\n' });
  assert.equal(p.shown, taxNote);
});

test('an unused root build does not hide ignored declarations', () => {
  const p = setup({
    ...files,
    'package.json': JSON.stringify({ ...root, scripts: { build: 'tsc -b', test: 'vitest run' } }),
    'packages/cart/package.json': JSON.stringify({ ...cart, scripts: {} }),
    'packages/tax/package.json': JSON.stringify({ name: library.name, types: './dist/index.d.ts' }),
  });
  assert.match(p.shown, /packages\/tax\/dist\/index\.d\.ts/u);
  assert.ok(p.shown.endsWith(advice));
});

test('an unknown producer gets one action and no invented command', () => {
  const p = setup({
    ...files,
    'packages/tax/package.json': JSON.stringify({ ...library, scripts: {} }),
  });
  assert.equal(p.shown, taxNote);
});

test('a test can import a hoisted package through a local source file', () => {
  const p = setup({
    ...files,
    'packages/cart/package.json': JSON.stringify({ ...cart, dependencies: {} }),
    'packages/cart/cart.test.ts': "import './total.js';",
    'packages/cart/total.ts': "const tax = require('@shop/tax');",
  });
  assert.equal(p.shown, taxNote);
});

test('a type check cannot supply missing JavaScript', () => {
  const p = setup({
    ...files,
    'packages/tax/package.json': JSON.stringify({ ...library, scripts: { build: 'tsc --noEmit' } }),
  });
  assert.equal(p.shown, taxNote);
});

test('a direct Node command gets no script replacement', () => {
  const p = setup({
    ...files,
    'packages/cart/package.json': JSON.stringify({
      ...cart,
      scripts: { test: 'node --test cart.test.ts' },
    }),
  });
  assert.equal(p.commands[0]?.tool, 'node');
  assert.equal(p.shown, taxNote);
});

const nodeFiles = {
  ...files,
  'package.json': JSON.stringify({ ...root, scripts: { test: 'node --test' } }),
  'packages/cart/package.json': JSON.stringify({ ...cart, scripts: {} }),
  'cart.test.js': "require('@shop/tax');",
};

test('an ignored entry leaves the built-in Node adapter and its commands intact', () => {
  const plain = setup({ ...nodeFiles, '.gitignore': '' });
  const p = setup(nodeFiles);
  assert.equal(plain.keepAdapter, true);
  assert.equal(p.keepAdapter, plain.keepAdapter);
  assert.deepEqual(p.commands, plain.commands);
  assert.ok(p.shown.endsWith(advice));
});

for (const scripts of [
  { test: 'tsc -b && vitest run' },
  { build: 'tsc -b', test: 'npm run build && vitest run' },
  { build: 'tsc -b', pretest: 'npm run build', test: 'vitest run' },
  { test: 'pnpm --filter @shop/tax build && vitest run' },
  { test: 'turbo run build && vitest run' },
  { pretest: 'node prep.js', test: 'vitest run' },
  { test: 'lerna run build && vitest run' },
]) {
  test('no note after preparation in ' + JSON.stringify(scripts), () => {
    const p = setup({
      ...files,
      'package.json': JSON.stringify({ ...root, scripts }),
      'packages/cart/package.json': JSON.stringify({ ...cart, scripts: {} }),
    });
    assert.equal(p.commands.length, 1);
    assert.equal(p.shown, '');
  });
}

test('Jest can load source through moduleNameMapper', () => {
  const jest = {
    ...files,
    'package.json': JSON.stringify({ ...root, devDependencies: { jest: '30.0.0' } }),
    'packages/cart/package.json': JSON.stringify({ ...cart, scripts: { test: 'jest' } }),
  };
  assert.equal(
    setup({
      ...jest,
      'packages/cart/jest.config.js':
        "module.exports = {moduleNameMapper: {'^@shop/(.*)$': '<rootDir>/../$1/index.ts'}};",
    }).shown,
    '',
  );
  assert.equal(
    setup({
      ...jest,
      'packages/cart/jest.config.js':
        "module.exports = {moduleNameMapper: {'^@other/(.*)$': '<rootDir>/../$1/index.ts'}};",
    }).shown,
    taxNote,
  );
  assert.equal(
    setup({
      ...jest,
      'packages/cart/package.json': JSON.stringify({
        ...cart,
        scripts: { test: 'jest' },
        jest: { moduleNameMapper: { '^@shop/tax$': '<rootDir>/../tax/index.ts' } },
      }),
    }).shown,
    '',
  );
});

test('a type-only import never loads the ignored declarations at runtime', () => {
  const p = setup({
    ...files,
    'packages/types/package.json': JSON.stringify({
      name: '@shop/types',
      types: './dist/index.d.ts',
    }),
    'packages/cart/cart.test.ts':
      "import type { Cart } from '@shop/types';\nimport type Types = require('@shop/types');",
  });
  assert.equal(p.shown, '');
});

test('an erased import does not mask a runtime import in the same file', () => {
  const p = setup({
    ...files,
    'packages/cart/cart.test.ts':
      "import type { Rate } from '@shop/tax';\nimport { type Price, rate } from '@shop/tax';",
  });
  assert.equal(p.shown, taxNote);
});

test('type-only imports do not lead to source files that import tax', () => {
  const p = setup({
    ...files,
    'packages/cart/cart.test.ts':
      "import type { Cart } from './total.js';\nimport { type Rate } from '@shop/tax';",
    'packages/cart/total.ts': "import '@shop/tax';",
  });
  assert.equal(p.shown, '');
});

test('a root command limited to a different workspace needs no build', () => {
  const p = setup({
    ...files,
    'package.json': JSON.stringify({
      ...root,
      scripts: { test: 'npm run test --workspace=other' },
    }),
    'packages/other/package.json': JSON.stringify({
      name: 'other',
      scripts: { test: 'vitest run' },
    }),
    'packages/other/total.test.ts': 'export {};',
  });
  assert.equal(p.shown, '');
  assert.equal(p.commands.length, 1);
});

test('a member build still forwards the same report flags on repeat setup', () => {
  const p = setup({
    ...files,
    'packages/cart/package.json': JSON.stringify({
      ...cart,
      scripts: { test: 'npm run build --workspace=@shop/tax && vitest run' },
    }),
  });
  assert.deepEqual(p.commands, setup(files).commands);
  assert.equal(p.shown, '');
});

for (const [name, changes] of [
  [
    'TypeScript paths',
    { 'tsconfig.json': '{"compilerOptions":{"paths":{"@shop/*":["packages/*/index.ts"]}}}' },
  ],
  [
    'Vite alias',
    {
      'vite.config.ts': "export default {resolve:{alias:{'@shop/tax':'./packages/tax/index.ts'}}}",
    },
  ],
  [
    'development export',
    {
      'packages/tax/package.json': JSON.stringify({
        ...library,
        exports: { '.': { development: './index.ts', default: './dist/index.js' } },
      }),
    },
  ],
  ['unignored output', { '.gitignore': 'coverage/\n' }],
  ['unused dependency', { 'packages/cart/cart.test.ts': "// import '@shop/tax';\n" }],
  ['tracked output', { 'packages/tax/dist/index.js': 'export const rate = 5;' }],
  [
    'already built',
    {
      'packages/cart/package.json': JSON.stringify({
        ...cart,
        scripts: { pretest: 'npm run build --workspace=@shop/tax', test: 'vitest run' },
      }),
    },
  ],
  [
    'unused member',
    {
      'packages/cart/package.json': JSON.stringify({ ...cart, dependencies: {} }),
      'packages/cart/cart.test.ts': '',
    },
  ],
] as const) {
  test(name + ' leaves the test script alone', () => {
    const p = setup({ ...files, ...changes });
    assert.doesNotMatch(p.shown, /dist\/index\.js|npm run build/u);
    assert.equal(p.commands.length, 1);
  });
}
