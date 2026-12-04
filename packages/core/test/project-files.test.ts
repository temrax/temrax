// The project's own files as stack and runner adapters read them: the manifest's dependencies,
// read as npm and pnpm read them, and a package's launcher contained in the checkout (claim 8 at
// the manifest). Projects and packages are invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  dependsOn,
  findPackageBin,
  readProjectManifest,
  scriptsName,
} from '@temrax/core/project-files';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-project-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('a dependency is a name with a version string; any other entry is unknown', () => {
  assert.equal(dependsOn({ devDependencies: { toy: '1.0.0' } }, 'toy'), true);
  assert.equal(dependsOn({ dependencies: { toy: 'workspace:*' } }, 'toy'), true);
  assert.equal(dependsOn({ dependencies: { other: '1.0.0' } }, 'toy'), false);
  assert.equal(dependsOn({}, 'toy'), false);
  for (const manifest of [
    { devDependencies: { toy: null } },
    { devDependencies: { toy: 1 } },
    { dependencies: { toy: { version: '1.0.0' } } },
    { dependencies: [] },
    { devDependencies: 'toy' },
  ])
    assert.equal(dependsOn(manifest, 'toy'), null, JSON.stringify(manifest));
});

test('the manifest is read as JSON with an object at its root, else not at all', (t) => {
  assert.deepEqual(readProjectManifest(project(t, { 'package.json': '{"name":"toy"}' })), {
    name: 'toy',
  });
  for (const text of ['{', '[]', 'null'])
    assert.equal(readProjectManifest(project(t, { 'package.json': text })), null, text);
  assert.equal(readProjectManifest(project(t, {})), null);
});

test('a launcher is the regular file the package names, relative to the root', (t) => {
  const manifest = (bin: unknown) => JSON.stringify({ name: 'toy-tool', version: '2.0.0', bin });
  const root = project(t, {
    'package.json': '{}',
    'node_modules/toy-tool/package.json': manifest({ toy: './bin/toy.js' }),
    'node_modules/toy-tool/bin/toy.js': '',
  });
  assert.deepEqual(findPackageBin(root, 'toy-tool', 'toy'), {
    outcome: 'found',
    version: '2.0.0',
    launcher: 'node_modules/toy-tool/bin/toy.js',
  });
  assert.deepEqual(findPackageBin(root, 'absent-tool', 'toy'), { outcome: 'absent' });
  const climbing = project(t, {
    'package.json': '{}',
    'node_modules/toy-tool/package.json': manifest({ toy: '../../../toy.js' }),
  });
  assert.deepEqual(findPackageBin(climbing, 'toy-tool', 'toy'), { outcome: 'outside' });
  const folder = project(t, {
    'package.json': '{}',
    'node_modules/toy-tool/package.json': manifest({ toy: './bin' }),
    'node_modules/toy-tool/bin/inside': '',
  });
  assert.deepEqual(findPackageBin(folder, 'toy-tool', 'toy'), { outcome: 'unreadable' });
  const unnamed = project(t, {
    'package.json': '{}',
    'node_modules/toy-tool/package.json': manifest(7),
  });
  assert.deepEqual(findPackageBin(unnamed, 'toy-tool', 'toy'), { outcome: 'unreadable' });
});

test('a script names a tool as a word, through a path too; broken scripts are unknown', () => {
  const named = (scripts: unknown) => scriptsName({ scripts }, 'vitest');
  assert.equal(named({ test: 'vitest run' }), true);
  assert.equal(named({ unit: 'pnpm exec vitest --run' }), true);
  assert.equal(named({ unit: 'node node_modules/vitest/vitest.mjs run' }), true);
  assert.equal(named({ test: 'node --test', lint: 'vitestish my-vitest vitest_x' }), false);
  assert.equal(scriptsName({}, 'vitest'), false);
  assert.equal(named([]), null);
  assert.equal(named({ test: 1 }), null);
});
