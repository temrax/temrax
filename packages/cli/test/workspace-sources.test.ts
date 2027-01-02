import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { checkWorkspaceSources } from '../src/workspace-sources.ts';
import { git } from './support/gate-world.ts';
import { gitPath, makeWorld } from './support/world.ts';

const pkg = '@shop/price';
function shop(t: TestContext, files: Record<string, string> = {}) {
  const world = makeWorld(t, {
    candidateFiles: {
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/cart/package.json': JSON.stringify({
        name: 'cart',
        dependencies: { [pkg]: 'workspace:*' },
      }),
      'packages/price/package.json': JSON.stringify({ name: pkg }),
      ...files,
    },
  });
  const { root, repository } = world;
  const other = join(root, 'other', 'packages', 'price');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: pkg }));
  writeFileSync(join(other, 'index.js'), 'module.exports = 5;');
  const link = (from: string, to: string) => {
    mkdirSync(dirname(from), { recursive: true });
    symlinkSync(to, from, 'junction');
  };
  const check = (folder = repository) =>
    checkWorkspaceSources({ repository: folder, git: gitPath() });
  return { ...world, other, link, check };
}

for (const scheme of ['file', 'link'])
  test(
    scheme + ': distinguishes a home path from a local path with the same last name',
    async (t) => {
      const { repository, other, link, check } = shop(t, {
        'package.json': '{}',
        'pnpm-workspace.yaml': "packages:\n- 'packages/*'\n",
        'packages/cart/package.json': JSON.stringify({
          name: 'cart',
          dependencies: { lib: scheme + ':~/lib' },
        }),
      });
      const manifest = join(repository, 'packages/cart/package.json');
      link(join(repository, 'packages/cart/node_modules/lib'), other);
      await check();
      writeFileSync(
        manifest,
        JSON.stringify({ name: 'cart', dependencies: { lib: scheme + ':../lib' } }),
      );
      await assert.rejects(check(), /lib.*outside this checkout/u);
    },
  );

test('an explicit sibling pattern allows only its selected outside packages', async (t) => {
  const { repository, root, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml':
      "packages:\n- 'packages/cart'\n- '../sibling/*'\n- '!../sibling/excluded'\n",
  });
  const installed = join(repository, 'packages/cart/node_modules', pkg);
  for (const path of ['sibling/price', 'sibling/excluded', 'other/price']) {
    const dir = join(root, path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg }));
    writeFileSync(join(dir, 'index.js'), 'module.exports = 4;');
    link(installed, dir);
    if (path === 'sibling/price') await check();
    else await assert.rejects(check(), /outside this checkout/u);
    unlinkSync(installed);
  }
});

for (const publish of [false, true])
  test(
    'a broken link to missing build output needs a build for ' +
      (publish ? 'publishConfig.directory' : 'link:'),
    async (t) => {
      const version = publish ? 'workspace:*' : 'link:packages/price/dist';
      const { repository, root, link, check, other } = shop(t, {
        'package.json': JSON.stringify({ dependencies: { [pkg]: version } }),
        'packages/cart/package.json': JSON.stringify({
          name: 'cart',
          dependencies: { [pkg]: publish ? 'workspace:*' : 'link:../price/dist' },
        }),
        'packages/price/package.json': JSON.stringify({
          name: pkg,
          ...(publish && { publishConfig: { directory: 'dist' } }),
        }),
        'pnpm-workspace.yaml': "packages:\n- 'packages/*'\n",
      });
      const output = join(repository, 'packages/price/dist');
      mkdirSync(output);
      link(join(repository, 'node_modules', pkg), output);
      rmdirSync(output);
      link(join(root, 'node_modules', pkg), other);
      assert.equal(createRequire(join(repository, 'test.cjs'))(pkg), 5);
      await assert.rejects(check(), (error: Error) => {
        assert.match(error.message, /shop\/price.*outside this checkout.*not built.*build first/u);
        assert.doesNotMatch(error.message, /install/u);
        return true;
      });
      mkdirSync(output);
      writeFileSync(join(output, 'index.js'), 'module.exports = 4;');
      await check();
    },
  );

test('a pnpm namesake above an unrequested app needs no reinstall here', async (t) => {
  const { root, repository, link, check } = shop(t, {
    'packages/server/package.json': '{"name":"server","private":true}',
    'packages/server/index.js': 'module.exports = 4;',
  });
  const stored = join(root, 'node_modules/.pnpm/server@1/node_modules/server');
  mkdirSync(stored, { recursive: true });
  writeFileSync(join(stored, 'index.js'), 'module.exports = 5;');
  const name = join(root, 'node_modules/server');
  link(name, stored);
  assert.equal(createRequire(join(repository, 'test.cjs'))('server'), 5);
  await assert.rejects(check(), /server.*pnpm remove server/u);
  unlinkSync(name);
  await check();
});

test('a shared installation must resolve a workspace package inside this checkout', async (t) => {
  const { root, repository, other, link, check, host, lines } = shop(t);
  const shared = join(root, 'other', 'node_modules');
  link(join(shared, pkg), other);
  link(join(repository, 'node_modules'), shared);
  await assert.rejects(() => check(), /shop\/price.*folder "price".*npm install/u);
  const exit = await run(['verify', 'check', '--repository', repository, '--git', gitPath()], host);
  assert.notEqual(exit, 0);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'workspace_outside_checkout');
});

test('pnpm checks the importer even with a local root link and an external store', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  });
  const modules = join(repository, 'packages/cart/node_modules');
  link(join(repository, 'node_modules', pkg), join(repository, 'packages/price'));
  link(join(modules, '.pnpm'), other);
  link(join(modules, 'chalk'), other);
  const alias = join(root, 'checkout');
  link(alias, repository);
  await check(alias);
  link(join(modules, pkg), other);
  await assert.rejects(() => check(alias), /shop\/price.*pnpm install/u);
});

test('Yarn node_modules with a member and an excluded folder', async (t) => {
  const { repository, other, link, check } = shop(t, {
    'package.json': JSON.stringify({
      packageManager: 'yarn@4.0.0',
      workspaces: { packages: ['packages/*', '!packages/external'] },
    }),
    '.yarnrc.yml': 'nodeLinker: node-modules\n',
    'packages/external/package.json': '{"name":"elsewhere"}',
  });
  link(join(repository, 'node_modules/elsewhere'), other);
  await check();
  link(join(repository, 'node_modules', pkg), other);
  await assert.rejects(() => check(), /shop\/price.*yarn install/u);
});

test('a non-workspace installation can be shared', async (t) => {
  const { repository, root, other, link, check } = shop(t, { 'package.json': '{}' });
  const shared = join(root, 'other', 'node_modules');
  link(join(shared, pkg), other);
  link(join(repository, 'node_modules'), shared);
  await check();
});

for (const scheme of ['file', 'link'])
  test(`an explicit ${scheme}: dependency may live elsewhere`, async (t) => {
    const { repository, other, link, check } = shop(t, {
      'packages/cart/package.json': JSON.stringify({
        name: 'cart',
        dependencies: { [pkg]: scheme + ':../../../other/packages/price' },
      }),
    });
    link(join(repository, 'packages/cart/node_modules', pkg), other);
    await check();
  });

test('a member can also import through node_modules between the member and root', async (t) => {
  const { repository, other, link, check } = shop(t);
  link(join(repository, 'packages/node_modules', pkg), other);
  await assert.rejects(check(), /shop\/price.*packages.*npm install/u);
});

test('Node searches above a nested checkout only until it finds the package', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'packages/price/index.js': 'module.exports = 4;',
  });
  link(join(root, 'node_modules', pkg), other);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*npm install/u);
  link(join(repository, 'node_modules', pkg), join(repository, 'packages/price'));
  await check();
});

test('Node skips the old link after a member moves', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': JSON.stringify({ workspaces: ['packages/cart', 'libs/*'] }),
    'libs/price/package.json': JSON.stringify({ name: pkg }),
    'libs/price/index.js': 'module.exports = 4;',
  });
  const old = join(repository, 'packages/price');
  const installed = join(repository, 'node_modules', pkg);
  link(installed, old);
  unlinkSync(join(old, 'package.json'));
  rmdirSync(old);
  link(join(root, 'node_modules', pkg), other);
  const load = createRequire(join(repository, 'packages/cart/test.cjs'));
  assert.equal(load(pkg), 5);
  await assert.rejects(check(), /shop\/price.*in "\.\.".*npm install/u);
  unlinkSync(installed);
  link(installed, join(repository, 'libs/price'));
  await check();
});

test('Yarn Classic needs --check-files to replace an old link after a move', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'yarn@1.22.22',
      workspaces: ['packages/*'],
    }),
    'packages/cart/package.json': JSON.stringify({ name: 'cart', dependencies: { [pkg]: '*' } }),
  });
  const old = join(repository, 'old-price');
  mkdirSync(old);
  link(join(repository, 'node_modules', pkg), old);
  rmdirSync(old);
  link(join(root, 'node_modules', pkg), other);
  await assert.rejects(check(), /shop\/price.*run "yarn install --check-files"/u);
});

test('a dead link still identifies a deleted member requested by version', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'packages/cart/package.json': JSON.stringify({ name: 'cart', dependencies: { [pkg]: '^1' } }),
  });
  const old = join(repository, 'packages/price');
  const installed = join(repository, 'node_modules', pkg);
  link(installed, old);
  unlinkSync(join(old, 'package.json'));
  rmdirSync(old);
  link(join(root, 'node_modules', pkg), other);
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
  await assert.rejects(check(), /shop\/price.*in "\.\."/u);
  unlinkSync(installed);
  await check();
});

test('a workspace: request identifies a missing member even without a link', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/cart'\n",
  });
  link(join(root, 'node_modules', pkg), other);
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
  await assert.rejects(check(), /shop\/price.*in "\.\."/u);
});

test('a registry dependency and an uninstalled optional dependency are not members', async (t) => {
  const { root, other, link, check, repository } = shop(t, {
    'packages/cart/package.json': JSON.stringify({
      name: 'cart',
      dependencies: { chalk: '^5' },
      optionalDependencies: { extra: '*' },
    }),
  });
  link(join(repository, 'node_modules/chalk'), other);
  link(join(root, 'node_modules/extra'), other);
  await check();
});

test('pnpm resolves a relative member link from the actual scope directory', async (t) => {
  const { root, repository, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/price/index.js': 'module.exports = 4;',
  });
  const scope = join(root, 'other/packages/cart/node_modules/@shop');
  mkdirSync(scope, { recursive: true });
  symlinkSync(join('..', '..', '..', 'price'), join(scope, 'price'), 'dir');
  link(join(repository, 'packages/cart/node_modules/@shop'), scope);
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
  await assert.rejects(check(), /shop\/price.*packages\/cart.*pnpm install/u);
});

test('a partial pnpm install can leave another importer using the checkout above', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/price/index.js': 'module.exports = 4;',
    'packages/tax/package.json': JSON.stringify({
      name: 'tax',
      dependencies: { [pkg]: 'workspace:*' },
    }),
  });
  const local = join(repository, 'packages/price');
  link(join(repository, 'packages/cart/node_modules', pkg), local);
  link(join(root, 'node_modules', pkg), other);
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 4);
  assert.equal(createRequire(join(repository, 'packages/tax/test.cjs'))(pkg), 5);
  await assert.rejects(check(), /shop\/price.*in "\.\.".*pnpm install/u);
  link(join(repository, 'packages/node_modules', pkg), local);
  await check();
});

function shopWithInnerCheckout(t: TestContext, files: Record<string, string> = {}) {
  const world = shop(t, files);
  const inner = join(world.repository, '.claude', 'worktrees', 'x');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', inner, 'HEAD']);
  return { ...world, inner };
}

for (const submodule of [false, true]) {
  test(
    'a workspace member under a local ' + (submodule ? 'submodule' : 'folder') + ' stays usable',
    async (t) => {
      const { repository, link, check } = shop(t);
      const shared = join(repository, 'shared');
      const member = join(shared, 'packages/price');
      mkdirSync(member, { recursive: true });
      writeFileSync(join(member, 'package.json'), JSON.stringify({ name: pkg }));
      writeFileSync(join(member, 'index.js'), 'module.exports = 7;');
      if (submodule) {
        git(shared, ['init', '--quiet', '-b', 'main']);
        git(shared, ['add', 'packages']);
        git(shared, ['commit', '-qm', 'Record shared package']);
        writeFileSync(
          join(repository, '.gitmodules'),
          '[submodule "worktrees/shared"]\n path = shared\n url = https://example.invalid/shared.git\n',
        );
        git(repository, ['add', 'shared', '.gitmodules']);
        git(repository, ['commit', '-qm', 'Pin shared package']);
        git(repository, ['submodule', 'absorbgitdirs', '--', 'shared']);
      }
      link(join(repository, 'node_modules', pkg), member);
      assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 7);
      await check();
    },
  );
}

function pinnedPrice(t: TestContext, files: Record<string, string>) {
  const world = shop(t, files);
  const { repository } = world;
  const shared = join(repository, 'shared');
  const member = join(shared, 'packages/price');
  mkdirSync(member, { recursive: true });
  git(shared, ['init', '--quiet', '-b', 'main']);
  writeFileSync(join(member, 'package.json'), JSON.stringify({ name: pkg }));
  writeFileSync(join(member, 'index.js'), 'module.exports = 18;');
  git(shared, ['add', 'packages']);
  git(shared, ['commit', '-qm', 'Old price']);
  writeFileSync(join(member, 'index.js'), 'module.exports = 99;');
  git(shared, ['commit', '-qam', 'Current price']);
  writeFileSync(
    join(repository, '.gitmodules'),
    '[submodule "shared"]\n path = shared\n url = https://example.invalid/shared.git\n',
  );
  git(repository, ['add', 'shared', '.gitmodules']);
  git(repository, ['commit', '-qm', 'Pin current price']);
  git(repository, ['submodule', 'absorbgitdirs', '--', 'shared']);
  return { ...world, member, shared };
}

test('a worktree of a pinned submodule cannot supply a workspace member', async (t) => {
  const { repository, link, check, member, shared } = pinnedPrice(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'shared/packages/*'\n",
  });
  const other = join(repository, '.claude', 'worktrees', 'x');
  git(shared, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD~1']);
  const installed = join(repository, 'node_modules', pkg);
  link(installed, join(other, 'packages/price'));
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 18);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*pnpm install/u);
  unlinkSync(installed);
  link(installed, member);
  await check();
});

for (const scheme of ['file', 'link'])
  test(
    scheme + ': also selects a pinned local folder outside the workspace patterns',
    async (t) => {
      const { root, repository, link, check, member, shared } = pinnedPrice(t, {
        'package.json': JSON.stringify({
          dependencies: { [pkg]: scheme + ':shared/packages/price' },
        }),
        'pnpm-workspace.yaml': "packages:\n- 'packages/cart'\n",
        'packages/cart/package.json': '{"name":"cart"}',
      });
      const installed = join(repository, 'node_modules', pkg);
      // A new process has no cached resolution of the previous link.
      const price = () =>
        execFileSync(process.execPath, ['-p', 'require("@shop/price")'], {
          cwd: repository,
          encoding: 'utf8',
          windowsHide: true,
        }).trim();
      for (const other of [join(root, 'previous'), join(repository, '.claude/worktrees/x')]) {
        git(shared, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD~1']);
        link(installed, join(other, 'packages/price'));
        assert.equal(price(), '18');
        await assert.rejects(
          check(),
          /shop\/price.*outside this checkout\. Give this worktree.*pnpm install/u,
        );
        unlinkSync(installed);
      }
      link(installed, member);
      assert.equal(price(), '99');
      await check();
    },
  );

for (const path of ['index.js', 'part.js']) {
  test('the outer checkout refuses a link to a nested worktree member with ' + path, async (t) => {
    const { repository, inner, link, check } = shopWithInnerCheckout(t, {
      ['packages/price/' + path]: 'module.exports = "outer";',
    });
    const member = join(inner, 'packages/price');
    writeFileSync(join(member, path), 'module.exports = "inner";');
    const load = createRequire(join(repository, 'packages/cart/test.cjs'));
    const name = path === 'index.js' ? pkg : pkg + '/part.js';
    link(join(repository, 'node_modules', pkg), member);
    assert.equal(load(name), 'inner');
    await assert.rejects(check(), /shop\/price.*outside this checkout.*npm install/u);
    unlinkSync(join(repository, 'node_modules', pkg));
    link(join(repository, 'node_modules', pkg), join(repository, 'packages/price'));
    await check();
  });
}

function nestedShop(
  t: TestContext,
  files: Record<string, string> = {},
  installation: 'own' | 'shared' | 'absent' = 'own',
) {
  const { repository, check, link } = shop(t, files);
  const nested = join(repository, 'nested');
  git(repository, ['worktree', 'add', '--quiet', '--detach', nested, 'HEAD']);
  const local = join(nested, 'packages/price');
  const outer = join(repository, 'packages/price');
  link(join(repository, 'node_modules', pkg), outer);
  if (installation === 'own') link(join(nested, 'node_modules', pkg), local);
  if (installation === 'shared')
    link(join(nested, 'node_modules'), join(repository, 'node_modules'));
  const load = createRequire(join(nested, 'packages/cart/test.cjs'));
  return { local, outer, load, check: () => check(nested) };
}

for (const scheme of ['file', 'link'])
  test(
    'a path to a local member must not silently select the other checkout via ' + scheme + ':',
    async (t) => {
      const { repository, root, link, other, check } = shop(t, {
        'packages/cart/package.json': JSON.stringify({
          name: 'cart',
          dependencies: { [pkg]: scheme + ':../price' },
        }),
        'packages/price/index.js': 'module.exports = 4;',
      });
      const shared = join(root, 'other/node_modules');
      const modules = join(repository, 'packages/cart/node_modules');
      link(join(shared, pkg), other);
      link(modules, shared);
      assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
      await assert.rejects(check(), /shop\/price.*outside this checkout/u);
      unlinkSync(modules);
      link(join(modules, pkg), join(repository, 'packages/price'));
      await check();
    },
  );

test('a peer marked optional does not need an installation in a pnpm workspace', async (t) => {
  const { repository, root, link, other, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n- 'packages/*'\nautoInstallPeers: false\n",
    'packages/cart/package.json': JSON.stringify({
      name: 'cart',
      peerDependencies: { [pkg]: '*' },
      peerDependenciesMeta: { [pkg]: { optional: true } },
    }),
  });
  const modules = join(repository, 'packages/cart/node_modules');
  mkdirSync(modules, { recursive: true });
  link(join(root, 'node_modules', pkg), other);
  await check();
  link(join(modules, pkg), other);
  await assert.rejects(check(), /shop\/price.*outside this checkout/u);
  unlinkSync(join(modules, pkg));
  writeFileSync(
    join(repository, 'packages/cart/package.json'),
    JSON.stringify({
      name: 'cart',
      dependencies: { [pkg]: '*' },
      peerDependencies: { [pkg]: '*' },
      peerDependenciesMeta: { [pkg]: { optional: true } },
    }),
  );
  await assert.rejects(check(), /shop\/price.*outside this checkout/u);
});

test('an unrequested app can move its start file even if the enclosing checkout still has an index', async (t) => {
  const { local, outer, load, check } = nestedShop(t, {
    'packages/cart/package.json': '{"name":"cart"}',
    'packages/price/src/start.js': 'module.exports = 4;',
  });
  writeFileSync(join(outer, 'index.js'), 'module.exports = 5;');
  assert.equal(load(pkg + '/src/start'), 4);
  await check();
  writeFileSync(
    join(dirname(local), 'cart/package.json'),
    JSON.stringify({ name: 'cart', dependencies: { [pkg]: '*' } }),
  );
  assert.equal(load(pkg), 5);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*[Bb]uild/u);
});

for (const version of ['^1.0.0', 'workspace:*'])
  test(
    'a package above cannot replace an uninstalled member requested with ' + version,
    async (t) => {
      const { root, repository, link, check } = shop(t, {
        ...(version === 'workspace:*' && {
          'package.json': '{}',
          'pnpm-workspace.yaml': "packages:\n- 'packages/*'\n",
        }),
        'packages/cart/package.json': JSON.stringify({
          name: 'cart',
          dependencies: { [pkg]: version },
        }),
        'packages/price/package.json': JSON.stringify({ name: pkg, version: '1.0.0' }),
        'packages/price/index.js': 'module.exports = 99;',
      });
      const registry = join(root, 'node_modules', pkg);
      mkdirSync(registry, { recursive: true });
      writeFileSync(
        join(registry, 'package.json'),
        JSON.stringify({ name: pkg, version: '1.0.0' }),
      );
      writeFileSync(join(registry, 'index.js'), 'module.exports = 4;');
      const load = createRequire(join(repository, 'packages/cart/test.cjs'));
      assert.equal(load('../price'), 99);
      assert.equal(load(pkg), 4);
      await assert.rejects(check(), /shop\/price.*outside this checkout.*install/u);
      link(join(repository, 'node_modules', pkg), join(repository, 'packages/price'));
      await check();
      // A member used only by subpath need not have an entry at its root.
      unlinkSync(join(repository, 'packages/price/index.js'));
      await check();
    },
  );

test('an unrelated registry package above a private app has only its name in common', async (t) => {
  const { repository, root, link, check } = shop(t, {
    'packages/server/package.json': '{"name":"server","private":true}',
    'packages/server/app.js': 'module.exports = 4;',
  });
  const app = join(repository, 'packages/server');
  const installed = join(repository, 'node_modules/server');
  const registry = join(root, 'node_modules/server');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, 'package.json'), '{"name":"server","version":"1.0.0"}');
  writeFileSync(join(registry, 'index.js'), 'module.exports = 5;');
  const load = createRequire(join(repository, 'test.cjs'));
  await check();
  link(installed, app);
  assert.equal(load('server/app'), 4);
  assert.equal(load('server'), 5);
  await check();
});

test('a copy installed in the enclosing checkout still supplies the missing entry', async (t) => {
  const { repository, link, check, inner: nested } = shopWithInnerCheckout(t);
  link(join(nested, 'node_modules', pkg), join(nested, 'packages/price'));
  const copy = join(repository, 'node_modules', pkg);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: pkg }));
  writeFileSync(join(copy, 'index.js'), 'module.exports = 5;');
  assert.equal(createRequire(join(nested, 'test.cjs'))(pkg), 5);
  await assert.rejects(check(nested), /shop\/price.*outside this checkout/u);
});

for (const field of ['main', 'exports'])
  test('Node reads ' + field + ' from a linked package.json before searching above', async (t) => {
    const { local, outer, load, check } = nestedShop(t);
    writeFileSync(join(outer, 'index.js'), 'module.exports = 5;');
    writeFileSync(join(local, 'lib.js'), 'module.exports = 4;');
    writeFileSync(join(local, 'manifest.json'), JSON.stringify({ name: pkg, [field]: './lib.js' }));
    unlinkSync(join(local, 'package.json'));
    try {
      symlinkSync('manifest.json', join(local, 'package.json'), 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM')
        return t.skip('file symlinks unavailable');
      throw error;
    }
    assert.equal(load(pkg), 4);
    await check();
  });

test('require skips a local manifest when only the outer package has an index', async (t) => {
  const { local, outer, load, check } = nestedShop(t);
  writeFileSync(join(outer, 'index.js'), 'module.exports = 5;');
  assert.equal(load(pkg), 5);
  await assert.rejects(check(), (error: Error) => {
    assert.match(error.message, /shop\/price.*outside this checkout.*index\.js.*[Bb]uild.*main/u);
    assert.doesNotMatch(error.message, /install/u);
    return true;
  });
  writeFileSync(join(local, 'index.js'), 'module.exports = 4;');
  await check();
});

for (const installation of ['shared', 'absent', 'own'] as const)
  test('subpath-only package, installation = ' + installation, async (t) => {
    const { local, load, check } = nestedShop(
      t,
      { 'packages/price/lib/a.js': 'module.exports = 5;' },
      installation,
    );
    writeFileSync(join(local, 'lib/a.js'), 'module.exports = 4;');
    assert.equal(load(pkg + '/lib/a'), installation === 'own' ? 4 : 5);
    if (installation === 'own') await check();
    else await assert.rejects(check(), /shop\/price.*outside this checkout.*npm install/u);
  });

for (const kind of ['subpath', 'application', 'types'])
  test('no root entry in either checkout for the ' + kind + ' package', async (t) => {
    const { local, outer, load, check } = nestedShop(t, {
      'packages/price/package.json': JSON.stringify({
        name: pkg,
        ...(kind === 'types' && { types: './index.d.ts' }),
        ...(kind === 'application' && { private: true, scripts: { start: 'node app.js' } }),
      }),
    });
    for (const folder of [local, outer]) {
      if (kind === 'subpath') {
        mkdirSync(join(folder, 'lib'));
        writeFileSync(join(folder, 'lib/a.js'), 'module.exports = ' + (folder === local ? 4 : 5));
      } else if (kind === 'types')
        writeFileSync(join(folder, 'index.d.ts'), 'export type Price = number;');
      else writeFileSync(join(folder, 'app.js'), 'console.log(4)');
    }
    if (kind === 'subpath') assert.equal(load(pkg + '/lib/a'), 4);
    assert.throws(() => load(pkg), { code: 'MODULE_NOT_FOUND' });
    await check();
  });

const resolutionCases = [
  ['exports', false, 'outer'],
  ['exports', true, 'outer'],
  ['exports', 0, 'outer'],
  ['exports', 1, 'outer'],
  ['exports', -0.5, 'outer'],
  ['exports', null, 'outer'],
  ['exports', '', 'ERR_INVALID_PACKAGE_TARGET'],
  ['exports', './rate.js', 'local'],
  ['exports', {}, 'ERR_PACKAGE_PATH_NOT_EXPORTED'],
  ['exports', { '.': './rate.js' }, 'local'],
  ['exports', [], 'ERR_PACKAGE_PATH_NOT_EXPORTED'],
  ['exports', ['./rate.js'], 'local'],
  ['main', false, 'outer'],
  ['main', true, 'outer'],
  ['main', 1, 'outer'],
  ['main', null, 'outer'],
  ['main', {}, 'outer'],
  ['main', [], 'outer'],
  ['main', '', 'outer'],
  ['main', './rate.js', 'local'],
  ['main', './lib', 'local index'],
] as const;

for (const [field, value, expected] of resolutionCases)
  test('require with ' + field + ' = ' + JSON.stringify(value), async (t) => {
    const { local, outer, load, check } = nestedShop(t);
    writeFileSync(join(local, 'package.json'), JSON.stringify({ name: pkg, [field]: value }));
    writeFileSync(join(local, 'rate.js'), 'module.exports = "local";');
    mkdirSync(join(local, 'lib'));
    writeFileSync(join(local, 'lib/index.js'), 'module.exports = "local index";');
    writeFileSync(join(outer, 'index.js'), 'module.exports = "outer";');
    if (expected.startsWith('ERR_')) assert.throws(() => load(pkg), { code: expected });
    else assert.equal(load(pkg), expected);
    if (expected === 'outer') await assert.rejects(check(), /shop\/price.*[Bb]uild.*main/u);
    else await check();
  });

for (const broken of ['local', 'outer'])
  test('require stops at a broken ' + broken + ' package.json', async (t) => {
    const { local, outer, load, check } = nestedShop(t);
    writeFileSync(join(broken === 'local' ? local : outer, 'package.json'), '{');
    writeFileSync(join(outer, 'index.js'), 'module.exports = "outer";');
    assert.throws(() => load(pkg), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
    await check();
  });

for (const field of ['main', 'exports'])
  test('a missing file named by ' + field + ' stops Node at the local package', async (t) => {
    const { outer, load, check } = nestedShop(t, {
      'packages/price/package.json': JSON.stringify({ name: pkg, [field]: './index.js' }),
    });
    writeFileSync(join(outer, 'index.js'), 'module.exports = 5;');
    assert.throws(() => load(pkg), { code: 'MODULE_NOT_FOUND' });
    await check();
  });

for (const index of ['index.json', 'index.node'])
  test('require resolves the local ' + index + ' before the outer copy', async (t) => {
    const { local, outer, load, check } = nestedShop(t);
    writeFileSync(join(local, index), '4');
    writeFileSync(join(outer, 'index.js'), 'module.exports = 5;');
    assert.equal(load.resolve(pkg), join(local, index));
    await check();
  });

test('Node skips an empty package folder but stops at an index without a manifest', async (t) => {
  const { repository, root, other, link, check } = shop(t);
  const empty = join(repository, 'node_modules', pkg);
  mkdirSync(empty, { recursive: true });
  link(join(root, 'node_modules', pkg), other);
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
  await assert.rejects(check(), /shop\/price.*in "\.\.".*npm install/u);
  writeFileSync(join(empty, 'index.js'), 'module.exports = 4;');
  await check();
});

for (const [folder, pattern] of [
  ['docs/price', 'docs/*'],
  ['examples/price', 'examples/*'],
  ['samples/price', 'samples/*'],
  ['fixtures/price', 'fixtures/*'],
  ['vendor/price', 'vendor/*'],
  ['third_party/price', 'third_party/*'],
  ['testdata/price', 'testdata/*'],
  ['libs/price', './libs/{price,cart}/'],
] as const)
  test(
    'explicit member matched by ' + pattern + ' also counts for ordinary versions',
    async (t) => {
      const { repository, link, other, check } = shop(t, {
        'package.json': JSON.stringify({
          workspaces: ['packages/cart', pattern, '!libs/{cart,excluded}'],
        }),
        'packages/cart/package.json': JSON.stringify({
          name: 'cart',
          dependencies: { [pkg]: '^1' },
        }),
        [folder + '/package.json']: JSON.stringify({ name: pkg }),
        [folder + '/index.js']: 'module.exports = 4;',
        'libs/cart/package.json': '{"name":"excluded"}',
      });
      const installed = join(repository, 'packages/cart/node_modules', pkg);
      link(join(repository, 'node_modules/excluded'), other);
      link(installed, other);
      assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
      await assert.rejects(check(), /shop\/price.*outside this checkout\. Give this worktree/u);
      unlinkSync(installed);
      link(installed, join(repository, folder));
      await check();
    },
  );

test('manager directory switches select a nested workspace before script arguments', async (t) => {
  const { repository, link, other } = shop(t, {
    'package.json': '{}',
    'web/package.json': '{"workspaces":["libs/*"]}',
    'web/libs/price/package.json': JSON.stringify({ name: pkg }),
  });
  link(join(repository, 'web/node_modules', pkg), other);
  const check = (tool: string, ...args: string[]) =>
    checkWorkspaceSources({ repository, git: gitPath() }, [
      { tool, args, name: 'web', format: 'exit-code', reports: 'stdout' },
    ]);
  for (const args of [['--prefix', 'web'], ['--prefix=web']])
    await assert.rejects(check('npm', ...args, 'test'), /shop\/price.*web.*npm install/u);
  for (const args of [['--dir', 'web'], ['--dir=web'], ['-C', 'web']])
    await assert.rejects(check('pnpm', ...args, 'test'), /shop\/price.*web.*npm install/u);
  await check('npm', 'test', '--', '--prefix', 'web');
  await check('pnpm', 'test', '--dir', 'web');
});

test('a command below a workspace root checks that installation, including its manager', async (t) => {
  const { repository, other, link } = shop(t, {
    'package.json': '{}',
    'web/pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'web/packages/cart/package.json': '{"name":"cart"}',
    'web/packages/price/package.json': JSON.stringify({ name: pkg }),
  });
  const command = {
    name: 'cart',
    cwd: 'web/packages/cart',
    tool: 'pnpm',
    format: 'exit-code',
    reports: 'stdout' as const,
  };
  const check = () => checkWorkspaceSources({ repository, git: gitPath() }, [command]);
  const installed = join(repository, 'web/node_modules', pkg);
  link(installed, other);
  await assert.rejects(check(), /shop\/price.*web.*pnpm install/u);
  unlinkSync(installed);
  link(installed, join(repository, 'web/packages/price'));
  await check();
});

test('an npm root test can load an undeclared member above an uninstalled worktree', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'packages/cart/package.json': '{"name":"cart"}',
    'packages/price/index.js': 'module.exports = 4;',
    'price.test.cjs': 'require("node:assert/strict").equal(require("@shop/price"), 5);',
  });
  link(join(root, 'node_modules', pkg), other);
  const load = createRequire(join(repository, 'price.test.cjs'));
  assert.equal(load('./packages/price'), 4);
  load('./price.test.cjs');
  await assert.rejects(check(), /shop\/price.*in "\.\.".*npm install/u);
});

test('Yarn 4 checks all members above the worktree until it has its own install', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': JSON.stringify({ packageManager: 'yarn@4.0.0', workspaces: ['packages/*'] }),
    '.yarnrc.yml': 'nodeLinker: node-modules\nnmSelfReferences: false\n',
    'packages/cart/package.json': '{"name":"cart"}',
    'packages/price/index.js': 'module.exports = 4;',
    'price.test.cjs': 'require("node:assert/strict").equal(require("@shop/price"), 5);',
  });
  link(join(root, 'node_modules', pkg), other);
  const load = createRequire(join(repository, 'price.test.cjs'));
  assert.equal(load('./packages/price'), 4);
  load('./price.test.cjs');
  await assert.rejects(check(), /shop\/price.*in "\.\.".*yarn install/u);
  mkdirSync(join(repository, 'node_modules'));
  writeFileSync(join(repository, 'node_modules/.yarn-state.yml'), '');
  await check();
});

for (const through of ['node_modules', 'node_modules/.pnpm', 'direct'])
  test('a local importer links an injected copy through ' + through, async (t) => {
    const { repository, root, link, check } = shop(t, {
      'package.json': '{}',
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\ninjectWorkspacePackages: true\n",
    });
    if (through === 'direct')
      writeFileSync(
        join(repository, 'packages/cart/package.json'),
        JSON.stringify({ name: 'cart', dependencies: { [pkg]: '^1' } }),
      );
    const other = join(root, 'other');
    const path = join('node_modules/.pnpm', 'price@file+packages+price', 'node_modules', pkg);
    const copy = join(other, path);
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: pkg }));
    writeFileSync(join(copy, 'index.js'), 'module.exports = 5;');
    if (through !== 'direct') link(join(repository, through), join(other, through));
    const installed = join(repository, 'packages/cart/node_modules', pkg);
    link(installed, through === 'direct' ? copy : join(repository, path));
    assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
    await assert.rejects(check(), /shop\/price.*outside this checkout.*pnpm install/u);
    unlinkSync(installed);
    link(installed, join(repository, 'packages/price'));
    await check();
  });

test('pnpm rejects an injected copy in another worktree’s linked node_modules', async (t) => {
  const { repository, root, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\ninjectWorkspacePackages: true\n",
  });
  const shared = join(root, 'other', 'node_modules');
  const copy = join(shared, '.pnpm', 'price', 'node_modules', pkg);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: pkg }));
  writeFileSync(join(copy, 'index.js'), 'module.exports = 5;');
  link(join(shared, pkg), copy);
  link(join(repository, 'node_modules'), shared);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*pnpm install/u);
});

test('pnpm ignores an unrequested member above an installed nested worktree', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/cart/package.json': '{"name":"cart"}',
  });
  link(join(root, 'node_modules', pkg), other);
  mkdirSync(join(repository, 'packages/cart/node_modules'));
  await check();
});

test('pnpm checks declarations at the root and in members before using an ancestor', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/cart/package.json': '{"name":"cart"}',
  });
  link(join(root, 'node_modules', pkg), other);
  mkdirSync(join(repository, 'node_modules'));
  for (const folder of ['.', 'packages/cart']) {
    const file = join(repository, folder, 'package.json');
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      writeFileSync(file, JSON.stringify({ name: 'consumer', [field]: { [pkg]: 'workspace:*' } }));
      await assert.rejects(check(), /shop\/price.*in "\.\.".*pnpm install/u);
    }
    writeFileSync(file, '{}');
  }
});

test('pnpm accepts registry and injected versions in its global virtual store', async (t) => {
  const { repository, root, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\nenableGlobalVirtualStore: true\n",
    'packages/cart/package.json': JSON.stringify({
      name: 'cart',
      dependencies: { [pkg]: '^1.0.0' },
    }),
  });
  const installed = join(root, 'store', 'links', 'price', 'node_modules', pkg);
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0' }));
  writeFileSync(join(installed, 'index.js'), 'module.exports = 5;');
  const member = join(repository, 'packages/cart/node_modules', pkg);
  link(member, installed);
  await check();
  // pnpm also injects workspace members into the global virtual store.
  writeFileSync(
    join(repository, 'packages/cart/package.json'),
    JSON.stringify({ name: 'cart', dependencies: { [pkg]: 'workspace:*' } }),
  );
  assert.equal(createRequire(join(repository, 'packages/cart/test.cjs'))(pkg), 5);
  await check();
  const foreign = join(root, 'other/node_modules/.pnpm/price/node_modules', pkg);
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'index.js'), 'module.exports = 6;');
  unlinkSync(member);
  link(member, foreign);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*pnpm install/u);
});

test('pnpm resolves a relative member link from the actual node_modules directory', async (t) => {
  const { root, repository, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\ninjectWorkspacePackages: true\n",
    'packages/price/index.js': 'module.exports = 999;',
  });
  writeFileSync(join(other, 'index.js'), 'module.exports = 125;');
  const shared = join(root, 'other', 'packages/cart/node_modules');
  const member = join(shared, pkg);
  mkdirSync(dirname(member), { recursive: true });
  symlinkSync(join('..', '..', '..', 'price'), member, 'dir');
  link(join(repository, 'packages/cart/node_modules'), shared);
  const load = createRequire(join(repository, 'packages/cart/cart.test.cjs'));
  assert.equal(load(pkg), 125);
  await assert.rejects(check(), /shop\/price.*packages\/cart.*pnpm install/u);
});

test('pnpm follows a shared node_modules through to the other worktree source', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  });
  const shared = join(root, 'other', 'node_modules');
  link(join(shared, pkg), other);
  link(join(repository, 'packages/cart/node_modules'), shared);
  await assert.rejects(check(), /shop\/price.*packages\/cart.*folder "price".*pnpm install/u);
});

test('pnpm resolves a member at the importer before looking above the checkout', async (t) => {
  const { repository, root, other, link, check } = shop(t, {
    'packages/price/index.js': 'module.exports = 4;',
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  });
  link(join(root, 'node_modules', pkg), other);
  await assert.rejects(check(), /shop\/price.*outside this checkout.*pnpm install/u);
  link(join(repository, 'packages/cart/node_modules', pkg), join(repository, 'packages/price'));
  await check();
});

for (const nested of [false, true]) {
  test(`Yarn checks installed packages even without an install command (${nested ? 'nested' : 'pnpm linker'})`, async (t) => {
    const base = nested ? 'web/' : '';
    const { repository, other, link } = shop(t, {
      'package.json': '{}',
      [base + 'package.json']: JSON.stringify({
        packageManager: 'yarn@4.0.0',
        workspaces: ['packages/*'],
      }),
      [base + 'packages/price/package.json']: JSON.stringify({ name: pkg }),
      '.yarnrc.yml': nested ? 'nodeLinker: node-modules\n' : 'nodeLinker: pnpm\n',
    });
    const check = () =>
      checkWorkspaceSources({ repository, git: gitPath() }, [
        {
          name: 'cart',
          tool: 'yarn',
          cwd: nested ? 'web' : '.',
          format: 'exit-code',
          reports: 'stdout',
        },
      ]);
    const installed = join(repository, base, 'node_modules', pkg);
    link(installed, other);
    await assert.rejects(check(), /shop\/price.*outside this checkout.*package manager/u);
    unlinkSync(installed);
    link(installed, join(repository, base, 'packages/price'));
    await check();
  });
}

test('Yarn Plug and Play does not use a neighbouring node_modules', async (t) => {
  const { root, other, link, check } = shop(t, {
    'package.json': JSON.stringify({ packageManager: 'yarn@4.0.0', workspaces: ['packages/*'] }),
    '.yarnrc.yml': 'nodeLinker: pnp\n',
  });
  link(join(root, 'node_modules', pkg), other);
  await check();
});

test('pnpm accepts a list in column one and stops at the next setting', async (t) => {
  const { repository, other, link, check } = shop(t, {
    'package.json': '{}',
    'pnpm-workspace.yaml':
      "packages:\n- 'apps/*'\n- 'packages/*'\nonlyBuiltDependencies:\n- 'tools'\n",
    'tools/package.json': '{"name":"tools"}',
  });
  link(join(repository, 'node_modules/tools'), other);
  const installed = join(repository, 'node_modules', pkg);
  link(installed, other);
  await assert.rejects(check(), /shop\/price.*pnpm install/u);
  unlinkSync(installed);
  link(installed, join(repository, 'packages/price'));
  await check();
});
