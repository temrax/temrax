// The project's own files as stack and runner adapters read them: the manifest's dependencies,
// read as npm and pnpm read them, and a package's launcher contained in the checkout (claim 8 at
// the manifest). Projects and packages are invented.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  checkoutOf,
  dependsOn,
  findPackageBin,
  programOnPath,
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

test('program lookup checks both a link and its target and keeps the first usable name', (t) => {
  const root = project(t, {
    'work/tool': '',
    'work/.git': 'gitdir: ../metadata',
    'work/..tools/tool': '',
    'node_modules/.bin/tool': '',
    'node_modules/parent/tools/tool': '',
    'Node_Modules/.bin/tool': '',
    'empty/tool/child': '',
    'outside/tool': '',
    'last/tool': '',
  });
  const checkout = checkoutOf(join(root, 'work/..tools'));
  assert.equal(checkout, join(root, 'work'));
  assert.ok(checkout);
  const unsafe = [
    'work',
    'work/..tools',
    'node_modules/.bin',
    'node_modules/parent/tools',
    'Node_Modules/.bin',
  ];
  for (const dir of [...unsafe, 'outside', 'last']) chmodSync(join(root, dir, 'tool'), 0o755);
  const folders = [...unsafe, 'empty'].map((dir) => join(root, dir));
  symlinkSync(checkout, join(root, 'alias'), 'junction');
  folders.push(join(root, 'alias'));
  if (process.platform !== 'win32') {
    const broken = join(root, 'broken');
    mkdirSync(broken);
    symlinkSync(join(root, 'absent'), join(broken, 'tool'));
    folders.push(broken);
    for (const dir of ['work', 'node_modules/.bin']) {
      const alias = join(root, 'link-' + folders.length);
      mkdirSync(alias);
      symlinkSync(join(root, dir, 'tool'), join(alias, 'tool'));
      folders.push(alias);
    }
  }
  const find = (...dirs: string[]) => programOnPath([checkout], ['tool'], dirs.join(delimiter));
  assert.equal(find('', '.', ...folders), null);
  const last = join(root, 'last');
  assert.equal(
    programOnPath([checkout], ['tool'], join(root, 'outside'), [last])?.found,
    join(last, 'tool'),
  );
  const outside = join(root, 'outside');
  const file = join(outside, 'tool');
  // Both spellings reach the same executable outside the checkout, even on another drive.
  const original = process.cwd();
  try {
    process.chdir(root);
    assert.equal(realpathSync.native(join('outside', 'tool')), file);
    assert.equal(find('outside'), null);
    assert.deepEqual(find(outside), { found: file, file });
  } finally {
    process.chdir(original);
  }
  assert.deepEqual(find(...folders, outside, join(root, 'last')), { found: file, file });
  const sibling = join(root, 'work-node_modules');
  symlinkSync(outside, sibling, 'junction');
  assert.deepEqual(find(sibling), { found: join(sibling, 'tool'), file });
  if (process.platform === 'win32') assert.equal(find(outside.slice(2), 'C:outside'), null);
});

test(
  'a global Node launcher can point into its installation, never into a checkout',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = project(t, {
      'work/package.json': '{}',
      'prefix/lib/node_modules/npm/bin/npm-cli.js': '',
      'prefix/lib/node_modules/.bin/local': '',
      'prefix/lib/node_modules/npm/node_modules/nested/tool': '',
    });
    const prefix = join(root, 'prefix');
    const bin = join(prefix, 'bin');
    const file = join(prefix, 'lib/node_modules/npm/bin/npm-cli.js');
    const found = join(bin, 'npm');
    mkdirSync(bin);
    chmodSync(file, 0o755);
    symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', found);
    const work = join(root, 'work');
    assert.deepEqual(programOnPath([work], ['npm'], bin), { found, file });
    assert.equal(programOnPath([prefix], ['npm'], bin), null);
    assert.equal(programOnPath([work, join(prefix, 'lib')], ['npm'], bin), null);
    const alias = join(work, 'bin');
    symlinkSync(bin, alias);
    assert.equal(programOnPath([work], ['npm'], alias), null);
    assert.equal(programOnPath([work], ['npm-cli.js'], dirname(file)), null);
    const other = join(root, 'bin');
    mkdirSync(other);
    // The program behind a link belongs to the installation that holds it, not to the linking folder.
    for (const [name, target] of [
      ['npm', file],
      ['npm', found],
    ] as const) {
      const link = join(other, name);
      symlinkSync(target, link);
      assert.deepEqual(programOnPath([work], [name], other), { found: link, file });
      assert.equal(programOnPath([prefix], [name], other), null);
      unlinkSync(link);
    }
    // Without a launcher of that name in its own installation a file there is no global program.
    symlinkSync(file, join(other, 'unnamed'));
    assert.equal(programOnPath([work], ['unnamed'], other), null);
    for (const target of ['.bin/local', 'npm/node_modules/nested/tool']) {
      const local = join(prefix, 'lib/node_modules', target);
      chmodSync(local, 0o755);
      symlinkSync(local, join(bin, basename(local)));
    }
    assert.equal(programOnPath([work], ['local', 'tool'], bin), null);
    for (const name of ['local', 'tool']) symlinkSync(join(bin, name), join(other, name));
    assert.equal(programOnPath([work], ['local', 'tool'], other), null);
  },
);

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
