import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

function setup(project: Readonly<Record<string, string>>) {
  const input = {
    paths: Object.keys(project).sort(),
    read: (path: string) => project[path] ?? null,
    ignored: (path: string) =>
      project['.gitignore'] === 'dist/\n' && path.startsWith('packages/tax/dist/'),
  };
  const result = commands(input);
  if (typeof result === 'string') assert.fail(result);
  return { commands: result.commands, shown: result.notes?.join('\n') ?? '' };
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

test('npm setup proposes building the imported workspace inside the selected test script', () => {
  const p = setup(files);
  assert.match(
    p.shown,
    /packages\/cart\/package\.json.*"test".*npm run build --workspace=@shop\/tax && vitest run/u,
  );
  assert.equal(p.commands.length, 1);
  assert.deepEqual(p.commands[0]?.args?.slice(0, 3), ['--workspace=packages/cart', 'run', 'test']);
});

test('pnpm setup proposes the producer build for a conditional export without running it', () => {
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
  assert.match(p.shown, /pnpm --filter @shop\/tax run build && vitest run/u);
});

test('Yarn proposes the named workspace build', () => {
  const { 'package-lock.json': _lock, ...workspace } = files;
  const p = setup({ ...workspace, 'yarn.lock': '# yarn lockfile v1\n' });
  assert.match(p.shown, /yarn workspace @shop\/tax run build && vitest run/u);
});

test('a root suite can use an existing workspace build for ignored declarations', () => {
  const p = setup({
    ...files,
    'package.json': JSON.stringify({ ...root, scripts: { build: 'tsc -b', test: 'vitest run' } }),
    'packages/cart/package.json': JSON.stringify({ ...cart, scripts: {} }),
    'packages/tax/package.json': JSON.stringify({ name: library.name, types: './dist/index.d.ts' }),
  });
  assert.match(p.shown, /npm run build && vitest run/u);
});

test('an unknown producer gets one action and no invented command', () => {
  const p = setup({
    ...files,
    'packages/tax/package.json': JSON.stringify({ ...library, scripts: {} }),
  });
  const shown = p.shown;
  assert.match(shown, /@shop\/tax.*dist\/index\.js.*build.*before.*test/u);
  assert.doesNotMatch(shown, /npm run build/u);
});

test('a test can import a hoisted package through a local source file', () => {
  const p = setup({
    ...files,
    'packages/cart/package.json': JSON.stringify({ ...cart, dependencies: {} }),
    'packages/cart/cart.test.ts': "import './total.js';",
    'packages/cart/total.ts': "const tax = require('@shop/tax');",
  });
  assert.match(p.shown, /npm run build --workspace=@shop\/tax && vitest run/u);
});

test('a type check cannot supply missing JavaScript', () => {
  const p = setup({
    ...files,
    'packages/tax/package.json': JSON.stringify({ ...library, scripts: { build: 'tsc --noEmit' } }),
  });
  assert.match(p.shown, /@shop\/tax.*dist\/index\.js.*build.*before.*test/u);
  assert.doesNotMatch(p.shown, /npm run build/u);
});

test('a direct Node command needs a wrapper, not a change to a bypassed test script', () => {
  const p = setup({
    ...files,
    'packages/cart/package.json': JSON.stringify({
      ...cart,
      scripts: { test: 'node --test cart.test.ts' },
    }),
  });
  assert.equal(p.commands[0]?.tool, 'node');
  assert.match(
    p.shown,
    /npm run build --workspace=@shop\/tax.*before.*node-packages-cart.*temrax\.config\.json/u,
  );
  assert.doesNotMatch(p.shown, /set "test"/u);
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

test('the proposed script still forwards the same report flags on repeat setup', () => {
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
