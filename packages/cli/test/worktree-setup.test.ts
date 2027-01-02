import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { unbuiltPackage, worktreeSetup } from '../src/worktree-setup.ts';
import { git } from './support/gate-world.ts';
import { command, commandWorld, configuration, suite, writeFiles } from './support/test-command.ts';
import { gitPath } from './support/world.ts';

for (const [label, reason, setup] of [
  [
    'ignored in the main checkout',
    "ENOENT: no such file or directory, open 'config.local.json'",
    true,
  ],
  ['untracked but not ignored', 'java.nio.file.NoSuchFileException: ordinary.json', false],
  [
    'outside the project',
    "FileNotFoundError: [Errno 2] No such file or directory: '../outside.json'",
    false,
  ],
] as const) {
  test(`missing file in a linked worktree: ${label}`, async (t) => {
    const report = suite(`<testcase name="price"><failure message="${reason}"/></testcase>`);
    const world = commandWorld(
      t,
      {
        '.gitignore': 'target/\n.temrax/\nconfig.local.json\noutside.json\n',
        'plan.json': JSON.stringify({ write: { 'target/result.xml': report }, exit: 1 }),
      },
      configuration([command()]),
    );
    const linked = join(world.root, 'linked');
    git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
    writeFiles(world.repository, {
      'config.local.json': 'private contents',
      'ordinary.json': 'ordinary',
    });
    writeFiles(world.root, { 'outside.json': 'outside' });
    const args = ['--repository', linked, '--git', gitPath()];
    assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
    const answer = JSON.parse(world.lines.at(-1)!);
    assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
    assert.ok(answer.commands[0].reasons[0].reason.includes(reason));
    if (setup) {
      assert.match(
        answer.hint,
        /config\.local\.json.*run the project's own setup in this worktree/u,
      );
      assert.doesNotMatch(answer.hint, /commit, push/u);
      assert.doesNotMatch(JSON.stringify(answer), /private contents/u);
      assert.equal(existsSync(join(linked, 'config.local.json')), false);
      assert.equal(await run(['verify', 'check', ...args], world.host), 1);
      const check = JSON.parse(world.lines.at(-1)!);
      assert.match(
        check.commands[0].hint,
        /config\.local\.json.*run the project's own setup in this worktree/u,
      );
    } else assert.equal(answer.hint, withLeftRunning(cures.redTestOfSilentCommand));
  });
}

test('only one unambiguous missing name within the checkout qualifies', (t) => {
  const { repository, root } = commandWorld(
    t,
    { '.gitignore': 'build/\n' },
    configuration([command()]),
  );
  const linked = join(root, 'change');
  git(repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(repository, { 'build/password.txt': 'invented' });
  const hint = (reason: string) =>
    worktreeSetup({ repository: linked, git: gitPath() }, 'build', [{ name: 'example', reason }]);
  const missing = "FileNotFoundError: [Errno 2] No such file or directory: 'password.txt'";
  assert.match(hint(missing) ?? '', /password\.txt/u);
  assert.equal(hint('open("password.txt")'), undefined);
  assert.equal(hint(missing + '\njava.nio.file.NoSuchFileException: other.txt'), undefined);
  assert.equal(
    hint('java.nio.file.NoSuchFileException: ' + join(repository, 'build', 'password.txt')),
    undefined,
  );
  writeFiles(linked, { 'build/password.txt': 'present' });
  assert.equal(hint(missing), undefined);
});

const VITE =
  'Error: Failed to resolve entry for package "@studio/quotes". The package may have incorrect main/module/exports specified in its package.json.';
const workspace = (manifest: Record<string, unknown>) => ({
  'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
  'packages/quotes/package.json': JSON.stringify({ name: '@studio/quotes', ...manifest }),
});

test('a red test that cannot load an unbuilt package of the workspace says to build first', async (t) => {
  const report = suite(`<testcase name="price"><failure>${VITE}</failure></testcase>`);
  const world = commandWorld(
    t,
    {
      '.gitignore': 'target/\n.temrax/\ndist/\n',
      'plan.json': JSON.stringify({ write: { 'target/result.xml': report }, exit: 1 }),
      ...workspace({ exports: './dist/index.js' }),
    },
    configuration([command()]),
  );
  const args = ['--repository', world.repository, '--git', gitPath()];
  const said = /"@studio\/quotes" is not built.*"packages\/quotes\/dist\/index\.js".*build first/u;
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  const answer = JSON.parse(world.lines.at(-1)!);
  assert.match(answer.hint, said);
  assert.doesNotMatch(answer.hint, /commit, push/u);
  assert.equal(await run(['verify', 'check', ...args], world.host), 1);
  assert.match(JSON.parse(world.lines.at(-1)!).commands[0].hint, said);
  // Built, and the same failure: the words of today.
  writeFiles(world.repository, { 'packages/quotes/dist/index.js': 'export {};\n' });
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  assert.equal(JSON.parse(world.lines.at(-1)!).hint, withLeftRunning(cures.redTestOfSilentCommand));
});

test('only a load failure of a workspace package whose ignored entry is missing counts', (t) => {
  const hint = (manifest: Record<string, unknown>, reason: string) => {
    const { repository } = commandWorld(
      t,
      { '.gitignore': 'dist/\n', ...workspace(manifest) },
      configuration([command()]),
    );
    return unbuiltPackage({ repository, git: gitPath() }, [{ name: 'price', reason }]);
  };
  const built = { exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } };
  for (const [manifest, reason] of [
    [built, VITE],
    [{ main: 'dist/index.js' }, "Cannot find module '@studio/quotes' from 'src/price.ts'"],
    [
      built,
      "Cannot find module 'C:\\work\\node_modules\\@studio\\quotes\\dist\\index.js' imported from C:\\work\\a.js",
    ],
  ] as const)
    assert.match(hint(manifest, reason) ?? '', /packages\/quotes\/dist\/index\.js/u, reason);
  for (const [manifest, reason] of [
    // It only names the package; another package; one file of the package; no ignored entry.
    [built, "AssertionError: expected '@studio/quotes' to equal '@studio/rates'"],
    [built, "Cannot find module '@studio/rates'"],
    [built, "Cannot find module '@studio/quotes/helpers'"],
    [{ exports: './src/index.js' }, VITE],
    [{ exports: { types: './dist/index.d.ts', default: './package.json' } }, VITE],
    [{ main: 'dist/index' }, VITE],
    [{ exports: '../../dist/outside.js' }, VITE],
  ] as const)
    assert.equal(hint(manifest, reason), undefined, `${JSON.stringify(manifest)} ${reason}`);
});
