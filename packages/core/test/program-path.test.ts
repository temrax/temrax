import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { programOnPath } from '@temrax/core/project-files';

function installation(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-tools-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const checkout = join(home, 'projects', 'work');
  mkdirSync(checkout, { recursive: true });
  function program(folder: string, name: string) {
    const file = join(home, folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '', { mode: 0o755 });
    return file;
  }
  return { home, checkout, program };
}

test('runner and user installations outside the project remain on PATH', (t) => {
  const { checkout, program } = installation(t);
  for (const [folder, name] of [
    ['setup-pnpm/node_modules/.bin/bin', 'pnpm'],
    ['setup-pnpm/node_modules/.bin/bin', 'pnpm.cmd'],
    ['setup-pnpm/node_modules/.bin', 'pnpm.cmd'],
    ['tools/node_modules/pnpm/bin', 'pnpm'],
    ['AppData/Roaming/npm', 'tool.cmd'],
    ['npm/prefix', 'corepack.cmd'],
    ['npm/prefix', 'pnpm.cmd'],
    ['node/bin', 'pnpm'],
    ['.volta/bin', 'node'],
    ['.nvm/versions/node/v24.14.0/bin', 'node'],
    ['fnm_multishells/one/bin', 'node'],
  ] as const) {
    const file = program(folder, name);
    assert.deepEqual(programOnPath([checkout], [name], dirname(file)), { found: file, file });
  }
});

test('a linked dependency tree remains excluded through an alias to its bin', (t) => {
  const { home, checkout, program } = installation(t);
  const bin = dirname(program('store/deps/.bin', 'tool'));
  symlinkSync(dirname(bin), join(checkout, 'node_modules'), 'junction');
  const alias = join(home, 'alias');
  symlinkSync(bin, alias, 'junction');
  const file = program('independent/node_modules/.bin', 'tool');
  for (const entry of [bin, alias]) {
    assert.equal(programOnPath([checkout], ['tool'], entry), null);
    assert.deepEqual(programOnPath([checkout], ['tool'], [entry, dirname(file)].join(delimiter)), {
      found: file,
      file,
    });
  }
});

test('npm script and npx entries are skipped before an installed program', (t) => {
  const { home, checkout, program } = installation(t);
  const extra = join(home, 'other', 'project');
  mkdirSync(extra, { recursive: true });
  const cache = dirname(program('.npm/_npx/id/node_modules/.bin', 'tool'));
  const dirs = [
    'projects/work/sub/node_modules/.bin',
    'projects/node_modules/.bin',
    'node_modules/.bin',
    'other/node_modules/.bin',
    'npm/cache/_npx/id/node_modules/.bin',
    'custom-cache/_NPX/id/node_modules/tool/bin',
    'node/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin',
  ].map((folder) => dirname(program(folder, 'tool')));
  const alias = join(home, 'alias');
  symlinkSync(cache, alias, 'junction');
  dirs.push(cache, alias);
  const search = () => programOnPath([checkout, extra], ['tool'], dirs.join(delimiter));
  assert.equal(search(), null);
  const file = program('setup-pnpm/node_modules/.bin/bin', 'tool');
  dirs.push(dirname(file));
  assert.deepEqual(search(), { found: file, file });
});

for (const folder of ['cache/_npx/id/bin', 'share/nodejs/@npmcli/run-script/lib/node-gyp-bin'])
  test(`skip ${folder} even outside node_modules and keep searching PATH`, (t) => {
    const { home, checkout, program } = installation(t);
    const injected = dirname(program(folder, 'tool'));
    const alias = join(home, 'alias');
    symlinkSync(injected, alias, 'junction');
    const installed = program('tools/node-gyp-bin-local/bin', 'tool');
    for (const entry of [injected, alias]) {
      assert.equal(programOnPath([checkout], ['tool'], entry), null);
      assert.deepEqual(
        programOnPath([checkout], ['tool'], [entry, dirname(installed)].join(delimiter)),
        {
          found: installed,
          file: installed,
        },
      );
    }
  });

test('a version manager can link to an installed bin directory', (t) => {
  const { home, checkout, program } = installation(t);
  const file = program('fnm/node-versions/v24.14.0/installation/bin', 'node');
  const alias = join(home, 'current');
  symlinkSync(dirname(file), alias, 'junction');
  assert.deepEqual(programOnPath([checkout], ['node'], alias), {
    found: join(alias, 'node'),
    file,
  });
});

test(
  'Corepack and Volta shims stay in their installations',
  { skip: process.platform === 'win32' },
  (t) => {
    const { home, checkout, program } = installation(t);
    for (const [prefix, name, target] of [
      ['corepack', 'pnpm', 'lib/node_modules/corepack/dist/pnpm.js'],
      ['.volta', 'node', 'bin/volta-shim'],
    ] as const) {
      const file = program(prefix, target);
      const bin = join(home, prefix, 'bin');
      mkdirSync(bin, { recursive: true });
      const found = join(bin, name);
      symlinkSync(file, found);
      assert.deepEqual(programOnPath([checkout], [name], bin), { found, file });
    }
  },
);

test(
  'check the resolved file of an installer link',
  { skip: process.platform === 'win32' },
  (t) => {
    const { home, checkout, program } = installation(t);
    const bin = join(home, 'tools/node_modules/.bin');
    mkdirSync(bin, { recursive: true });
    for (const folder of [
      'projects/work',
      'projects/node_modules/pkg',
      'cache/_npx/id/node_modules/pkg',
    ]) {
      const file = program(folder, 'cli');
      const name = 'local-' + folder.split('/').join('-');
      symlinkSync(file, join(bin, name));
      assert.equal(programOnPath([checkout], [name], bin), null);
    }
    const file = program('tools/node_modules/pnpm/bin', 'pnpm.cjs');
    const found = join(bin, 'pnpm');
    symlinkSync(file, found);
    assert.deepEqual(programOnPath([checkout], ['pnpm'], bin), { found, file });
  },
);
