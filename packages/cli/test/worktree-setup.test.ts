import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { unbuiltPackage, worktreeSetup } from '../src/worktree-setup.ts';
import { git } from './support/gate-world.ts';
import { command, commandWorld, configuration, suite, writeFiles } from './support/test-command.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';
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
      assert.match(answer.hint, /Repair the cause, commit, push and run Temrax again\./u);
      assert.match(answer.hint, /If this file comes from .*setup/u);
      assert.match(answer.hint, /Do not commit this file/u);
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

test('the built-in Node step can report the same missing file twice', async (t) => {
  const world = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    {
      ...PROJECT,
      '.gitignore': 'local.json\n.temrax/\n',
      'test/a.test.mjs': `import test from 'node:test';
import { readFileSync } from 'node:fs';
test('reads local settings', () => { readFileSync('local.json'); });
`,
    },
  );
  const linked = join(world.root, 'linked');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(world.repository, { 'local.json': 'private contents' });
  const args = ['--repository', linked, '--git', gitPath()];
  assert.equal(await run(['verify', 'check', ...args], world.host), 1);
  const check = world.line();
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  const result = world.line();
  assert.equal(result.reason, 'red_evidence', JSON.stringify(result));
  const setup = /local\.json.*run the project's own setup in this worktree/u;
  assert.match(check.commands[0].hint, setup, JSON.stringify(check));
  assert.match(result.hint, setup, JSON.stringify(result));
  assert.equal(existsSync(join(linked, 'local.json')), false);
  assert.match(result.hint, /Repair the cause/u);
  // The project's own setup produces fresh settings for this checkout.
  writeFiles(linked, { 'local.json': '{"currency":"EUR"}' });
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 0);
});

test('an old ignored report cannot replace the output of this run or explain a second failure', async (t) => {
  const world = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    {
      ...PROJECT,
      '.gitignore': 'out/\n.temrax/\n',
      'report.mjs': 'export function report() {}\n',
      'test/a.test.mjs': `import test from 'node:test';
import { readFileSync } from 'node:fs';
import { report } from '../report.mjs';
test('writes a report', () => {
  report();
  readFileSync('out/report.json');
});
test('checks tax', () => { throw Error('wrong tax'); });
`,
    },
  );
  const linked = join(world.root, 'linked');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(world.repository, { 'out/report.json': '{"stale":true}' });
  const args = ['--repository', linked, '--git', gitPath()];
  assert.equal(await run(['verify', 'check', ...args], world.host), 1);
  const check = world.line().commands[0];
  assert.equal(check.cases.failed, 2);
  assert.match(check.hint, /check whether they already fail/u);
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  const answer = world.line();
  assert.equal(answer.reason, 'red_evidence');
  assert.match(answer.hint, /Repair the cause, commit, push and run Temrax again\./u);
  assert.match(JSON.stringify(answer.failures), /wrong tax/u);
  for (const hint of [check.hint, answer.hint]) {
    assert.ok(hint.includes(join('out', 'report.json')), hint);
    assert.match(hint, /the run must create it/u);
    assert.match(hint, /Do not copy it from another checkout/u);
    assert.match(hint, /If this file comes from .*setup/u);
  }
  assert.equal(existsSync(join(linked, 'out/report.json')), false);
});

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
  writeFiles(repository, { 'build/cart': 'different' });
  assert.equal(hint("ENOENT: no such file or directory, open 'cart's local.json'"), undefined);
  const node = "ENOENT: no such file or directory, open 'cart'";
  assert.match(hint('[Error [ERR_TEST_FAILURE]: ' + node + '] {') ?? '', /cart/u);
  assert.equal(hint(node + '] {\n' + missing), undefined);
  assert.equal(hint(node + '] extra'), undefined);
  assert.equal(hint("ENOENT: no such file or directory, open 'cart's local.json'] {"), undefined);
  assert.equal(
    hint("FileNotFoundError: [Errno 2] No such file or directory: 'cart's local.json'"),
    undefined,
  );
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
      '.gitignore': 'target/\n.temrax/\ndist/\nnode_modules/\n',
      'plan.json': JSON.stringify({ write: { 'target/result.xml': report }, exit: 1 }),
      ...workspace({ exports: './dist/index.js' }),
    },
    configuration([command()]),
  );
  const scope = join(world.repository, 'node_modules', '@studio');
  mkdirSync(scope, { recursive: true });
  symlinkSync(join(world.repository, 'packages', 'quotes'), join(scope, 'quotes'), 'junction');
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

// The folder of @studio/quotes in a new repository, installed as a link unless `link` is false.
function installed(t: TestContext, manifest: Record<string, unknown>, link = true) {
  const { repository } = commandWorld(
    t,
    { '.gitignore': 'dist/\nbuilt/\n', ...workspace(manifest) },
    configuration([command()]),
  );
  const folder = join(repository, 'node_modules', '@studio', 'quotes');
  mkdirSync(join(repository, 'node_modules', '@studio'), { recursive: true });
  if (link) symlinkSync(join(repository, 'packages', 'quotes'), folder, 'junction');
  const at = (path: string) => join(folder, ...path.split('/'));
  const hint = (reason: string) =>
    unbuiltPackage({ repository, git: gitPath() }, [{ name: 'price', reason }]);
  return { repository, at, hint };
}

const TWO = { import: './dist/index.mjs', require: './dist/index.cjs' };

test('a load failure that names the missing entry file of a workspace package counts', (t) => {
  const { at, hint, repository } = installed(t, { exports: { '.': TWO } });
  for (const reason of [
    `Cannot find module '${at('dist/index.mjs')}' imported from ${repository}/a.mjs`,
    `Cannot find package '${at('dist/index.mjs')}' imported from ${repository}/a.mjs`,
    `Cannot find module '${at('dist/index.cjs')}'. Please verify that "main" is valid`,
    `Cannot find module '${join(repository, 'packages', 'quotes', 'dist', 'index.cjs')}'`,
    VITE,
  ])
    assert.match(hint(reason) ?? '', /packages\/quotes\/dist\/index\.[cm]js/u, reason);
  assert.match(hint(`Cannot find module '${at('dist/index.cjs')}'`) ?? '', /index\.cjs/u);
});

test('a missing link or another missing file keeps the words of before', (t) => {
  // No link: only the name of the package is said, and a build would not make it reachable.
  const absent = installed(t, { exports: { '.': TWO } }, false);
  for (const reason of [
    "Cannot find package '@studio/quotes' imported from a.mjs",
    "Cannot find module '@studio/quotes' from 'src/price.ts'",
    'Failed to resolve import "@studio/quotes" from "src/price.ts". Does the file exist?',
  ])
    assert.equal(absent.hint(reason), undefined, reason);

  // Linked and built for import; what is missing is a file that Git does not ignore.
  const other = installed(t, { exports: { '.': TWO, './extra': './lib/extra.mjs' } });
  writeFiles(other.repository, { 'packages/quotes/dist/index.mjs': 'export {};\n' });
  for (const reason of [
    `Cannot find module '${other.at('lib/extra.mjs')}' imported from a.mjs`,
    `Cannot find module '${other.at('dist/helpers.js')}' imported from a.mjs`,
    VITE,
    "AssertionError: expected '@studio/quotes' to equal '@studio/rates'",
    `Cannot find module '${join(other.repository, '..', 'node_modules', '@studio', 'quotes', 'dist', 'index.cjs')}'`,
  ])
    assert.equal(other.hint(reason), undefined, reason);

  // The same export in an ignored folder is named itself.
  const extra = installed(t, { exports: { '.': TWO, './extra': './built/extra.mjs' } });
  const reason = `Cannot find module '${extra.at('built/extra.mjs')}' imported from a.mjs`;
  assert.match(extra.hint(reason) ?? '', /"packages\/quotes\/built\/extra\.mjs"/u);

  // A copy of the package that is no link to the workspace member: building does not reach it.
  const copied = installed(t, { exports: { '.': TWO } }, false);
  writeFiles(copied.repository, { 'node_modules/@studio/quotes/package.json': '{}' });
  assert.equal(copied.hint(`Cannot find module '${copied.at('dist/index.mjs')}'`), undefined);

  // No ignored entry, an entry without an ending, and one outside the package.
  for (const manifest of [
    { exports: './src/index.js' },
    { exports: { types: './dist/index.d.ts', default: './package.json' } },
    { main: 'dist/index' },
    { exports: '../../dist/outside.js' },
  ])
    assert.equal(installed(t, manifest).hint(VITE), undefined, JSON.stringify(manifest));
});

test('a name alone counts only while every installation of it is the workspace package', (t) => {
  const manifest = JSON.stringify({
    name: '@studio/quotes',
    version: '0.9.0',
    main: 'lib/total.cjs',
  });
  // Another version under the same name: for one importer, below a dependency, in the store of
  // pnpm, and in a package of its own beside the workspace.
  for (const folder of [
    'packages/prices/node_modules',
    'node_modules/shop/node_modules',
    'node_modules/@shop/cart/node_modules/tax/node_modules',
    'node_modules/.pnpm/@studio+quotes@0.9.0/node_modules',
    'examples/node_modules',
  ]) {
    const { hint, repository } = installed(t, { main: './dist/index.js' });
    writeFiles(repository, { 'examples/package.json': '{}', 'packages/prices/package.json': '{}' });
    git(repository, ['add', 'examples', 'packages/prices']);
    assert.match(hint(VITE) ?? '', /"packages\/quotes\/dist\/index\.js"/u, folder);
    writeFiles(repository, { [`${folder}/@studio/quotes/package.json`]: manifest });
    assert.equal(hint(VITE), undefined, folder);
  }
  // Without any installation nothing shows which package the tool found.
  assert.equal(installed(t, { main: './dist/index.js' }, false).hint(VITE), undefined);
});
