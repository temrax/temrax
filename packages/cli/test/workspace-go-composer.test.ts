import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { programOnPath } from '../src/commands/profile.ts';
import { stepEnvironment } from '../src/verify-plan.ts';
import { checkLocalModules } from '../src/workspace-modules.ts';
import { git } from './support/gate-world.ts';
import { configuration } from './support/test-command.ts';
import { gitPath, makeWorld } from './support/world.ts';

const go = programOnPath(process.platform, process.env.PATH, 'go', process.cwd());
const goOptions = { skip: !go && 'Go is not installed' };

async function checkModules(
  repo: Parameters<typeof checkLocalModules>[0],
  commands: Parameters<typeof checkLocalModules>[1],
  overrides: Record<string, string> = {},
) {
  checkLocalModules(repo, commands, {
    ...stepEnvironment(process.platform, process.env),
    ...overrides,
  });
}

function shop(t: TestContext, candidateFiles: Record<string, string> = {}) {
  const world = makeWorld(t, { candidateFiles });
  const other = join(world.root, 'other');
  mkdirSync(other);
  const link = (from: string, to: string) => {
    mkdirSync(dirname(from), { recursive: true });
    symlinkSync(to, from, 'junction');
  };
  return { ...world, other, link };
}

test('Composer resolves the application from the vendor folder of the PHP command', async (t) => {
  const { repository, root, link } = shop(t, {
    'app/composer.json': JSON.stringify({ autoload: { 'psr-4': { 'Shop\\': 'src/' } } }),
  });
  const vendor = join(root, 'other', 'vendor');
  mkdirSync(vendor);
  writeFileSync(join(vendor, 'autoload.php'), '<?php');
  link(join(repository, 'app/vendor'), vendor);
  const repo = { repository, git: gitPath() };
  const command = {
    name: 'cart',
    tool: 'php',
    cwd: 'app',
    format: 'junit-xml',
    reports: 'stdout' as const,
  };
  await checkModules(repo, [{ ...command, cwd: '.' }]);
  await assert.rejects(
    checkModules(repo, [command]),
    /Composer.*app.*folder "other".*composer install/u,
  );
});

test('Composer can load external dependencies and use the worktree’s own vendor', async (t) => {
  const { repository, other, link } = shop(t, {
    'composer.json': '{"autoload-dev":{"classmap":["tests/"]}}',
  });
  const vendor = join(repository, 'vendor');
  mkdirSync(vendor);
  writeFileSync(join(vendor, 'autoload.php'), '<?php');
  link(join(vendor, 'other'), other);
  await checkModules({ repository, git: gitPath() }, [
    { name: 'cart', tool: 'php', format: 'junit-xml', reports: 'stdout' },
  ]);
});

test(
  'Go uses the nearest go.work and distinguishes another module from a second copy',
  goOptions,
  async (t) => {
    const { root, repository } = shop(t, {
      'cart/go.mod': 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n',
      'price/go.mod': 'module example.org/price\n',
    });
    const outside = join(root, 'other');
    const work = join(repository, 'go.work');
    const other = join(outside, 'go.mod');
    writeFileSync(other, 'module example.org/money\n');
    writeFileSync(work, 'go 1.18\nuse (\n ./cart\n "../other" // shared\n)\n');
    const check = () =>
      checkModules({ repository, git: gitPath() }, [
        { name: 'cart', tool: 'go', cwd: 'cart', format: 'go-json', reports: 'stdout' },
      ]);
    await check();
    writeFileSync(other, 'module example.org/price\n');
    await assert.rejects(
      check(),
      /example.org\/price.*folder "other".*go.work.*price.*verify check/u,
    );
    writeFileSync(work, 'go 1.18\nuse ./cart\nreplace example.org/price => ../other\n');
    await assert.rejects(check(), /example.org\/price.*verify check/u);
    writeFileSync(join(repository, 'cart', 'go.work'), 'go 1.18\nuse .\nuse ../price\n');
    await check();
  },
);

function shopWithInnerCheckout(t: TestContext, files: Record<string, string> = {}) {
  const world = shop(t, files);
  const inner = join(world.repository, '.claude', 'worktrees', 'x');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', inner, 'HEAD']);
  return { ...world, inner };
}

test('the outer checkout refuses the nested worktree vendor but accepts its own', async (t) => {
  const { repository, inner, link } = shopWithInnerCheckout(t, {
    'composer.json': '{"autoload":{"classmap":["src/"]}}',
  });
  const check = (folder: string) =>
    checkModules({ repository: folder, git: gitPath() }, [
      { name: 'cart', tool: 'composer', args: ['test'], format: 'exit-code', reports: 'stdout' },
    ]);
  const vendor = join(inner, 'vendor');
  mkdirSync(vendor);
  writeFileSync(join(vendor, 'autoload.php'), '<?php');
  link(join(repository, 'vendor'), vendor);
  await assert.rejects(check(repository), /Composer.*outside this checkout.*composer install/u);
  await check(inner);
});

test(
  'the outer checkout refuses a go.work pointing into a nested worktree',
  goOptions,
  async (t) => {
    const { repository } = shopWithInnerCheckout(t, {
      'cart/go.mod': 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n',
      'price/go.mod': 'module example.org/price\n',
    });
    const check = () =>
      checkModules({ repository, git: gitPath() }, [
        { name: 'cart', tool: 'go', cwd: 'cart', format: 'go-json', reports: 'stdout' },
      ]);
    const work = join(repository, 'go.work');
    writeFileSync(work, 'go 1.18\nuse ./cart\nuse ./.claude/worktrees/x/price\n');
    await assert.rejects(check(), /example.org\/price.*outside this checkout.*go.work/u);
    writeFileSync(work, 'go 1.18\nuse ./cart\nuse ./price\n');
    await check();
  },
);

test('composer test uses the vendor folder of the application', async (t) => {
  const { repository, root, link } = shop(t, {
    'composer.json': '{"autoload":{"classmap":["src/"]}}',
  });
  const shared = join(root, 'other', 'vendor');
  mkdirSync(shared);
  writeFileSync(join(shared, 'autoload.php'), '<?php');
  const check = () =>
    checkModules({ repository, git: gitPath() }, [
      { name: 'cart', tool: 'composer', args: ['test'], format: 'exit-code', reports: 'stdout' },
    ]);
  const vendor = join(repository, 'vendor');
  link(vendor, shared);
  await assert.rejects(check(), /Composer.*other.*link.*composer install/u);
  unlinkSync(vendor);
  mkdirSync(vendor);
  writeFileSync(join(vendor, 'autoload.php'), '<?php');
  await check();
});

const choices = [
  ['', 'price'],
  ['use ./price', 'price'],
  ['use ../other', '../other'],
  ['replace example.org/price => ./price', 'price'],
  ['replace example.org/price => ../other', '../other'],
  ['replace example.org/price v1.0.0 => ../other', '../other'],
  ['use ./price\nreplace example.org/price v1.0.0 => ../other', 'price'],
  ['replace example.org/price v1.0.0 => ../other\nuse ./price', 'price'],
  ['use ../other\nreplace example.org/price v1.0.0 => ./price', '../other'],
  [
    'use (\n "./price" // in this checkout\n)\nreplace (\n example.org/price v1.0.0 => "../other"\n)',
    'price',
  ],
  ['replace (\n example.org/price v1.0.0 => "../other"\n)', '../other'],
  ['use ../money\nreplace example.org/price v1.0.0 => ../other', '../other'],
  ['replace example.org/price => ../money', '../money'],
  ['replace example.org/price v1.1.0 => ../other', 'price'],
  ['replace example.org/price v1.0.0 => ./price\nreplace example.org/price => ../other', 'price'],
  [
    'replace example.org/price => ./price\nreplace example.org/price v1.0.0 => ../other',
    '../other',
  ],
  ['use ./price\nreplace example.org/price => ../other', 'invalid'],
] as const;

test(
  'the checkout check agrees with the folder Go takes for use and replace',
  goOptions,
  async (t) => {
    const { repository, root, other } = shop(t, {
      'cart/go.mod':
        'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\nreplace example.org/price => ../price\n',
      'price/go.mod': 'module example.org/price\n\ngo 1.18\n',
    });
    writeFileSync(join(other, 'go.mod'), 'module example.org/price\n\ngo 1.18\n');
    mkdirSync(join(root, 'money'));
    writeFileSync(join(root, 'money/go.mod'), 'module example.org/money\n\ngo 1.18\n');
    const work = join(repository, 'go.work');
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GOPATH: join(root, 'go'),
      GOCACHE: join(root, 'cache'),
      GOWORK: work,
      GOENV: 'off',
      GOPROXY: 'off',
      GOSUMDB: 'off',
      GOTOOLCHAIN: 'local',
    };
    const options = {
      cwd: join(repository, 'cart'),
      env,
      windowsHide: true,
      encoding: 'utf8' as const,
    };
    for (const [directives, folder] of choices) {
      writeFileSync(work, 'go 1.18\nuse ./cart\n' + directives + '\n');
      const result = spawnSync(go!.found, ['list', '-m', '-f', '{{.Dir}}', 'example.org/price'], {
        ...options,
        timeout: 5000,
      });
      if (folder === 'invalid') {
        assert.match(result.stderr, /replaced at all versions/u);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          relative(repository, realpathSync.native(result.stdout.trim())).replaceAll('\\', '/'),
          folder,
          directives,
        );
      }

      const check = checkModules({ repository, git: gitPath() }, [
        { name: 'cart', tool: 'go', cwd: 'cart', format: 'go-json', reports: 'stdout' },
      ]);
      if (folder === 'price' || folder === 'invalid') await assert.doesNotReject(check, directives);
      else
        await assert.rejects(
          check,
          /example.org\/price.*outside this checkout.*go.work.*verify check/u,
          directives,
        );
    }
  },
);

test(
  'go.mod replacements are checked only when Go selects the other copy',
  goOptions,
  async (t) => {
    const price = 'module example.org/price\n\ngo 1.18\n';
    const { repository, other, root } = shop(t, {
      'cart/go.mod': 'module example.org/cart\n',
      'price/go.mod': price,
    });
    const spaced = join(root, 'other copy');
    mkdirSync(spaced);
    for (const folder of [other, spaced]) writeFileSync(join(folder, 'go.mod'), price);
    const command = {
      name: 'cart',
      tool: 'go',
      args: ['-C', 'cart', 'test', './...'],
      format: 'go-json',
      reports: 'stdout' as const,
    };
    const base = 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n';
    const rows = [
      ['replace example.org/price => ' + JSON.stringify(join(repository, 'price')), false],
      ['replace example.org/price => ' + JSON.stringify(other), true],
      ['replace (\n "example.org/price" => "../../other copy" // shared\n)', true],
      ['replace example.org/price v1.0.0 => ../../other', true],
      [
        'replace example.org/price v1.1.0 => ../../other\nreplace example.org/price => ../price',
        false,
      ],
      [
        'replace example.org/price v1.0.0 => ../price\nreplace example.org/price => ../../other',
        false,
      ],
      [
        'replace example.org/price v1.0.0 => ../../other\nreplace example.org/price => ../price',
        true,
      ],
      ['replace example.org/cart => ../../other\nreplace example.org/price => ../price', false],
      ['require example.org/missing v1.0.0\nreplace example.org/price => ../../other', true],
    ] as const;
    for (const [lines, outside] of rows) {
      writeFileSync(join(repository, 'cart/go.mod'), base + lines + '\n');
      const check = checkModules({ repository, git: gitPath() }, [command], { GOWORK: 'off' });
      if (outside)
        await assert.rejects(check, /price.*outside this checkout.*go.mod.*line/u, lines);
      else await assert.doesNotReject(check, lines);
    }
  },
);

test(
  'Go honors the active workspace, module file and command vendor mode',
  goOptions,
  async (t) => {
    const price = 'module example.org/price\n\ngo 1.18\n';
    const cart = 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n';
    const local = cart + 'replace example.org/price => ../price\n';
    const outside = cart + 'replace example.org/price => ../../other\n';
    const { root, repository, other, link } = shop(t, {
      'cart/go.mod': local,
      'price/go.mod': price,
    });
    writeFileSync(join(other, 'go.mod'), price);
    const check = (env: Record<string, string> = {}, args = ['test']) =>
      checkModules(
        { repository, git: gitPath() },
        [{ name: 'cart', tool: 'go', cwd: 'cart', args, format: 'go-json', reports: 'stdout' }],
        env,
      );
    const wrong = /example.org\/price.*other.*outside this checkout.*line \d+.*verify check/u;
    const work = join(repository, 'go.work');
    const parent = join(root, 'go.work');
    writeFileSync(parent, 'go 1.18\nuse ./repository/cart\nuse ./other\n');
    const outsideWork =
      /go\.work.*outside this checkout.*go work init \.\/cart \.\/price.*verify check/u;
    await assert.rejects(check(), outsideWork);
    await check({ GOWORK: 'off' });
    const initialized = spawnSync(go!.found, ['work', 'init', './cart', './price'], {
      cwd: repository,
      env: {
        ...stepEnvironment(process.platform, process.env),
        GOWORK: 'off',
        GOPROXY: 'off',
        GOTOOLCHAIN: 'local',
      },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(initialized.status, 0, initialized.stderr);
    await check();
    const overridden =
      /go\.work.*outside this checkout.*Use the go\.work in this checkout.*GOWORK override/u;
    await assert.rejects(check({ GOWORK: parent }), overridden);
    link(join(repository, 'alias'), other);
    writeFileSync(work, 'go 1.18\nuse ./cart\nuse ./alias\n');
    await assert.rejects(check(), wrong);
    const module = join(repository, 'cart/go.mod');
    writeFileSync(module, outside);
    writeFileSync(work, 'go 1.18\nuse ./cart\nreplace example.org/price => ./price\n');
    await check();
    await assert.rejects(check({ GOWORK: 'off' }), wrong);
    // An unavailable toolchain leaves the diagnosis to Go, even if the
    // installed go binary could read the module by itself.
    const env = { GOWORK: 'off', GOTOOLCHAIN: 'go1.99.0+path' };
    if (
      spawnSync(go!.found, ['version'], {
        env: { ...stepEnvironment(process.platform, process.env), ...env, GOPROXY: 'off' },
        timeout: 5000,
        windowsHide: true,
      }).status === 1
    )
      await check(env);
    const goenv = join(root, 'settings');
    writeFileSync(goenv, 'GOWORK=' + parent + '\n');
    await assert.rejects(check({ GOENV: goenv }), overridden);
    writeFileSync(module, local);
    writeFileSync(join(root, 'active.mod'), outside);
    await assert.rejects(
      check({ GOWORK: 'off', GOFLAGS: '-modfile=../../active.mod' }),
      /active\.mod.*outside this checkout.*-modfile/u,
    );
    writeFileSync(module, outside);
    const vendor = join(repository, 'cart/vendor');
    mkdirSync(vendor);
    writeFileSync(
      join(vendor, 'modules.txt'),
      '# example.org/price v1.0.0 => ../../other\n## explicit; go 1.18\nexample.org/price\n# example.org/price => ../../other\n',
    );
    await check({ GOWORK: 'off' });
    await assert.rejects(check({ GOWORK: 'off' }, ['test', '-mod=readonly']), wrong);
  },
);

test('Composer uses the actual install path for tracked packages and the configured vendor directory', async (t) => {
  const { root, repository, other, link } = shop(t, {
    'composer.json': JSON.stringify({
      config: { 'vendor-dir': 'lib' },
      autoload: { 'psr-4': { 'Shop\\': 'src/' } },
    }),
    'packages/price/composer.json': '{"name":"shop/price"}',
  });
  const check = () =>
    checkModules({ repository, git: gitPath() }, [
      { name: 'cart', tool: 'php', format: 'junit-xml', reports: 'stdout' },
    ]);
  const lib = join(repository, 'lib');
  const shared = join(root, 'other/lib');
  mkdirSync(shared);
  writeFileSync(join(shared, 'autoload.php'), '<?php');
  link(lib, shared);
  await assert.rejects(check(), /Composer.*outside this checkout.*composer install/u);
  unlinkSync(lib);
  writeFileSync(
    join(repository, 'composer.json'),
    JSON.stringify({
      config: { 'vendor-dir': '../other/lib' },
      autoload: { 'psr-4': { 'Shop\\': 'src/' } },
    }),
  );
  await assert.rejects(check(), /vendor-dir.*inside this checkout.*composer install/u);
  writeFileSync(
    join(repository, 'composer.json'),
    JSON.stringify({ config: { 'vendor-dir': 'lib' } }),
  );
  mkdirSync(join(shared, 'composer'));
  mkdirSync(join(shared, 'shop/price'), { recursive: true });
  writeFileSync(
    join(shared, 'composer/installed.json'),
    JSON.stringify({ packages: [{ name: 'shop/price', 'install-path': '../shop/price' }] }),
  );
  link(lib, shared);
  await assert.rejects(check(), /link.*composer install/u);
  unlinkSync(lib);
  mkdirSync(join(lib, 'composer'), { recursive: true });
  writeFileSync(join(lib, 'autoload.php'), '<?php');
  const price = join(lib, 'shop/price');
  for (const [name, source, refuse] of [
    ['shop/price', join(repository, 'packages/price'), false],
    ['shop/price', other, true],
    ['other/price', other, false],
  ] as const) {
    const packages = [{ name, 'install-path': '../shop/price' }];
    writeFileSync(join(lib, 'composer/installed.json'), JSON.stringify({ packages }));
    link(price, source);
    if (refuse)
      await assert.rejects(
        check(),
        /shop\/price.*outside this checkout.*composer reinstall shop\/price/u,
      );
    else await check();
    unlinkSync(price);
  }
});

test(
  'verify check and run stop before testing a different copy of the Go module',
  goOptions,
  async (t) => {
    const { repository, host, root, base, lines } = makeWorld(t, {
      config: configuration([
        {
          name: 'cart',
          tool: 'go',
          args: ['-C', 'cart', 'test', '-json', './...'],
          format: 'go-json',
          reports: 'stdout',
        },
      ]),
      candidateFiles: {
        'cart/go.mod': 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n',
        'price/go.mod': 'module example.org/price\n\ngo 1.18\n',
        'cart/go.work': 'go 1.18\nuse .\nreplace example.org/price v1.0.0 => ../../other\n',
      },
    });
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'other/go.mod'), 'module example.org/price\n\ngo 1.18\n');
    for (const operation of ['check', 'run']) {
      const args = ['verify', operation, '--repository', repository, '--git', gitPath()];
      if (operation === 'run') args.push('--base', base);
      const exit = await run(args, {
        ...host,
        environment: { ...host.environment, HOME: root, USERPROFILE: root },
      });
      assert.notEqual(exit, 0);
      assert.equal(JSON.parse(lines.at(-1)!).refusal, 'workspace_outside_checkout', lines.at(-1));
    }
  },
);

test('Composer refuses a mirror of a tracked package from outside and allows local and registry copies', async (t) => {
  const name = 'shop/price';
  const { repository, other } = shop(t, {
    'composer.json': '{}',
    'packages/price/composer.json': JSON.stringify({ name }),
  });
  const vendor = join(repository, 'vendor');
  mkdirSync(join(vendor, 'composer'), { recursive: true });
  mkdirSync(join(vendor, name), { recursive: true });
  writeFileSync(join(vendor, 'autoload.php'), '<?php');
  const check = (type: string, url: string) => {
    const packages = [{ name, 'install-path': '../shop/price', dist: { type, url } }];
    writeFileSync(join(vendor, 'composer/installed.json'), JSON.stringify({ packages }));
    return checkModules({ repository, git: gitPath() }, [
      { name: 'cart', tool: 'composer', args: ['test'], format: 'exit-code', reports: 'stdout' },
    ]);
  };
  await check('path', 'packages/price');
  await check('zip', 'artifact.zip');
  await assert.rejects(
    check('path', other),
    /shop\/price.*outside this checkout.*vendor\/shop\/price.*composer install/u,
  );
});

const altCases = [
  'adjacent comment',
  'adjacent use comment',
  'double slash in quotes',
  'linked go.work',
  'linked go.mod',
] as const;
for (const variant of altCases) {
  test(
    'Go reads the selected folder through ' + variant,
    { skip: goOptions.skip || (process.platform === 'win32' && variant.startsWith('linked')) },
    async (t) => {
      const price = 'module example.org/price\n\ngo 1.18\n';
      const cart = 'module example.org/cart\n\ngo 1.18\nrequire example.org/price v1.0.0\n';
      const { root, other, repository } = shop(t, { 'cart/go.mod': cart, 'price/go.mod': price });
      writeFileSync(join(other, 'go.mod'), price);
      const mod = join(repository, 'cart/go.mod');
      const alternate = join(root, 'with space', 'active.mod');
      mkdirSync(dirname(alternate));
      const env: Record<string, string> = { HOME: root, APPDATA: root, USERPROFILE: root };
      let file = mod;
      if (variant === 'adjacent use comment') file = join(repository, 'go.work');
      if (variant === 'linked go.work') {
        file = join(root, 'active.work');
        symlinkSync(file, join(repository, 'go.work'));
      }
      if (variant === 'linked go.mod') {
        unlinkSync(mod);
        file = alternate;
        symlinkSync(file, mod);
      }
      const cwd = dirname(mod);
      for (const outside of [false, true]) {
        const suffix = variant.endsWith('comment') ? '//selected' : '';
        const replacement =
          variant === 'double slash in quotes'
            ? outside
              ? '"../..//other"'
              : '"..//price"'
            : outside
              ? '../../other'
              : '../price';
        const content =
          variant === 'linked go.work' || variant === 'adjacent use comment'
            ? 'go 1.18\nuse ./cart\nuse ' + (outside ? '../other' : './price')
            : cart + 'replace example.org/price => ' + replacement;
        writeFileSync(file, content + suffix + '\n');
        const result = spawnSync(go!.found, ['list', '-m', '-f', '{{.Dir}}', 'example.org/price'], {
          cwd,
          env: {
            ...stepEnvironment(process.platform, process.env),
            ...env,
            GOPROXY: 'off',
            GOTOOLCHAIN: 'local',
          },
          windowsHide: true,
          timeout: 5000,
          encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          realpathSync.native(result.stdout.trim()),
          realpathSync.native(outside ? other : join(repository, 'price')),
        );
        const check = checkModules(
          { repository, git: gitPath() },
          [{ name: 'cart', tool: 'go', cwd: 'cart', format: 'go-json', reports: 'stdout' }],
          env,
        );
        if (outside) await assert.rejects(check, /price.*outside this checkout/u);
        else await check;
      }
    },
  );
}

test(
  'duplicate local modules are named without suggesting an invalid go work init',
  goOptions,
  async (t) => {
    const price = 'module example.org/price\n\ngo 1.18\n';
    const { repository, root, other } = shop(t, {
      'cart/go.mod': 'module example.org/cart\n\ngo 1.18\n',
      'price/go.mod': price,
      'alt-price/go.mod': price,
    });
    writeFileSync(join(other, 'go.mod'), price);
    writeFileSync(join(root, 'go.work'), 'go 1.18\nuse ./repository/cart\nuse ./other\n');
    await assert.rejects(
      checkModules({ repository, git: gitPath() }, [
        { name: 'cart', tool: 'go', cwd: 'cart', format: 'go-json', reports: 'stdout' },
      ]),
      (error: Error) => {
        assert.match(error.message, /"alt-price"/u);
        assert.match(error.message, /"price"/u);
        assert.doesNotMatch(error.message, /go work init/u);
        return true;
      },
    );
  },
);
