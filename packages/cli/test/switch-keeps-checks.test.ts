// V1.461: what somebody gets who follows the printed switch to a test command word for word. The
// project, the compiler, the build and every run are real. Only the supervisor is the plain one.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/javascript.ts';
import { suiteProblem, switchStop } from '../src/suite-problem.ts';
import { git } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';
import { commitAll, writeFiles, type Files } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

usePlainSupervisor();

const manifest = (scripts: Record<string, string>) =>
  JSON.stringify({
    name: 'shop',
    type: 'module',
    scripts,
    devDependencies: { typescript: '5.9.3' },
  });
// Stands in for esbuild: it writes JavaScript and leaves the types unread, as esbuild does.
const bundler = [
  "const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
  "const { stripTypeScriptTypes } = require('node:module');",
  "mkdirSync('dist', { recursive: true });",
  "writeFileSync('dist/price.js', stripTypeScriptTypes(readFileSync('src/price.ts', 'utf8')));",
].join('\n');
const today = { test: 'node --test test/*.test.js' };
// A build that leaves the types out, as most bundlers do.
const built = {
  build: 'esbuild src/price.ts --outdir=dist',
  test: 'npm run build && node --test test/*.test.js',
};
const files: Files = {
  'package.json': manifest(today),
  '.gitignore': 'node_modules/\ndist/\n',
  'src/price.ts': 'export const price: number = 10;\n',
  'test/price.test.js':
    "import { ok } from 'node:assert';\nimport test from 'node:test';\nimport { price } from '../src/price.ts';\ntest('price', () => ok(price));\n",
};
const fromBuild = {
  'test/price.test.js': files['test/price.test.js']!.replace('src/price.ts', 'dist/price.js'),
};
const typeError = { 'src/price.ts': "export const price: number = 'ten';\n" };
const typed = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { types: [] }, include: ['src'] }),
};

function shop(t: TestContext, extra: Files = {}) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'shop');
  const compiler = {
    version: '5.9.3',
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
    integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
    bin: { tsc: 'bin/tsc' },
  };
  const lock = (packages: object) => JSON.stringify({ lockfileVersion: 3, packages });
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch=main']);
  commitAll(folder, {
    ...files,
    'package-lock.json': lock({
      '': { devDependencies: { typescript: '5.9.3' } },
      'node_modules/typescript': compiler,
    }),
    ...extra,
  });
  writeFiles(folder, {
    'node_modules/.package-lock.json': lock({ 'node_modules/typescript': compiler }),
    'node_modules/.bin/tsc': "#!/usr/bin/env node\nrequire('../typescript/lib/tsc.js');\n",
    'node_modules/.bin/tsc.cmd': '@node "%~dp0tsc" %*\r\n',
    'node_modules/.bin/esbuild': `#!/usr/bin/env node\n${bundler}`,
    'node_modules/.bin/esbuild.cmd': '@node "%~dp0esbuild" %*\r\n',
  });
  for (const name of ['tsc', 'esbuild']) chmodSync(join(folder, 'node_modules/.bin', name), 0o755);
  const installed = realpathSync(
    resolve(import.meta.dirname, '../../../node_modules/typescript-5.9'),
  );
  for (const name of ['package.json', 'bin', 'lib'])
    cpSync(join(installed, name), join(folder, 'node_modules/typescript', name), {
      recursive: true,
      // Only the compiler and its declarations. The editor services and translations are large.
      filter: (source) => !/[\\/]lib[\\/](?!_?tsc\.js$|lib\.[^\\/]*d\.ts$)/u.test(source),
    });
  const call = async (...argv: string[]) => {
    const exit = await run([...argv, '--repository', folder], host);
    return { exit, line: JSON.parse(lines.at(-1)!) };
  };
  return {
    folder,
    init: (...options: string[]) => call('init', ...options),
    verify: () =>
      call('verify', 'run', '--base', git(folder, ['rev-parse', 'main']), '--git', gitPath()),
    change(name: string, change: Files) {
      git(folder, ['switch', '--quiet', '--create', name, 'main']);
      commitAll(folder, change);
    },
    main: () => git(folder, ['switch', '--quiet', 'main']),
  };
}

const COMMAND = /temrax init|--test-command/u;
const reported =
  'node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml test/*.test.js';

test('V1.461: no printed switch ends the type check, and the way by hand keeps a type error red', async (t) => {
  const p = shop(t, typed);
  assert.equal((await p.init()).exit, EXIT.passed);
  commitAll(p.folder, {});
  p.change('wrong-type', typeError);
  const before = await p.verify();
  assert.equal(before.exit, EXIT.domainBlocked);
  assert.deepEqual(before.line.failures, [{ step: 'typecheck', failed: [] }]);

  p.change('build-first', { ...fromBuild, 'package.json': manifest(built) });
  const { hint } = (await p.verify()).line.detail;
  const again = (await p.init()).line.message;
  for (const text of [hint, again]) {
    assert.doesNotMatch(text, COMMAND);
    assert.match(
      text,
      /would end what Temrax checks today: the type check \(tsc --noEmit -p tsconfig\.json\)/u,
    );
    assert.match(text, /By hand on the default branch, add a script that runs tsc --noEmit/u);
  }

  // By hand, as the sentence says: the type check, the build, the tests, and the saved settings.
  p.main();
  const settings = JSON.parse(readFileSync(join(p.folder, 'temrax.config.json'), 'utf8'));
  const own = {
    name: 'tests',
    tool: 'npm',
    args: ['run', 'test:own'],
    format: 'junit-xml',
    reports: [{ files: 'temrax-report.xml' }],
  };
  commitAll(p.folder, {
    ...fromBuild,
    'package.json': manifest({
      ...built,
      'test:own': `tsc --noEmit -p tsconfig.json && npm run build && ${reported}`,
    }),
    '.gitignore': files['.gitignore'] + 'temrax-report.xml\n',
    'temrax.config.json': JSON.stringify({
      ...settings,
      schemaVersion: 10,
      evidence: { ...settings.evidence, stack: { adapter: 'command', commands: [own] } },
    }),
  });
  p.change('wrong-type-by-hand', typeError);
  const wrong = await p.verify();
  assert.equal(wrong.exit, EXIT.domainBlocked);
  assert.match(JSON.stringify(wrong.line.commands), /src\/price\.ts.*TS2322/u);
  p.change('right-type-by-hand', { 'src/price.ts': 'export const price: number = 20;\n' });
  const right = await p.verify();
  assert.equal(right.exit, EXIT.passed, JSON.stringify(right.line));
});

test('V1.461: a project without a type check gets the command, and following it word for word ends green', async (t) => {
  const p = shop(t);
  assert.equal((await p.init()).exit, EXIT.passed);
  commitAll(p.folder, {});
  const change = { ...fromBuild, 'package.json': manifest(built) };
  p.change('build-first', change);
  const lines = String((await p.verify()).line.detail.hint).split('\n');
  assert.ok(lines.includes(`"test:temrax": "npm run build && ${reported}"`), lines.join('\n'));
  const command =
    'temrax init --test-command "npm run test:temrax" --test-reports "temrax-report.xml"';
  assert.ok(lines.includes(command), lines.join('\n'));

  p.main();
  commitAll(p.folder, {
    'package.json': manifest({ ...today, 'test:temrax': reported }),
    '.gitignore': files['.gitignore'] + 'temrax-report.xml\n',
  });
  const applied = await p.init(...commandWords(command)!.slice(2));
  assert.equal(applied.exit, EXIT.passed, JSON.stringify(applied.line));
  commitAll(p.folder, {});
  p.change('build-first-again', {
    ...fromBuild,
    'package.json': manifest({ ...built, 'test:temrax': `npm run build && ${reported}` }),
  });
  const after = await p.verify();
  assert.equal(after.exit, EXIT.passed, JSON.stringify(after.line));
  assert.equal(after.line.counts.cases, 1);
});

test('V1.461: saved settings of its own never meet a command that setup refuses, nor the advice to delete them', async (t) => {
  const p = shop(t);
  assert.equal((await p.init()).exit, EXIT.passed);
  const saved = JSON.parse(readFileSync(join(p.folder, 'temrax.config.json'), 'utf8'));
  const withStack = (stack: object) => ({ ...saved, evidence: { ...saved.evidence, stack } });
  const command = {
    name: 'other',
    tool: 'npm',
    args: ['run', 'other'],
    format: 'junit-xml',
    reports: [{ files: 'other.xml' }],
  };
  for (const [settings, why] of [
    [{ ...saved, schemaVersion: 10, githubHost: 'git.example.test' }, /settings of its own/u],
    [withStack({ adapter: 'node' }), /settings of its own/u],
    [
      { ...withStack({ adapter: 'command', commands: [command] }), schemaVersion: 10 },
      /already names your test commands/u,
    ],
  ] as const) {
    commitAll(p.folder, {
      'package.json': manifest(built),
      'temrax.config.json': JSON.stringify(settings),
    });
    const { line } = await p.init();
    for (const text of [JSON.stringify(line), suiteProblem('node', p.folder)!.hint]) {
      assert.match(text, why);
      assert.doesNotMatch(text, COMMAND);
      assert.doesNotMatch(text, /delete/iu);
    }
  }
});

test('V1.461: a check or a suite that the command would not run stops it as well', (t) => {
  const p = shop(t);
  const config = (checks: string[]) => ({
    'package.json': manifest(built),
    'temrax.config.json': JSON.stringify({
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node', checks } },
    }),
  });
  writeFiles(p.folder, config(['lint']));
  const unread = suiteProblem('node', p.folder)!.hint;
  assert.match(unread, /cannot tell which checks the command would end \(lint_tool_unavailable\)/u);
  assert.match(unread, /correct what is named there first/u);
  assert.doesNotMatch(unread, COMMAND);
  // The Node adapter runs Playwright beside "node --test", and one command would run only Node's.
  writeFiles(p.folder, {
    ...config([]),
    'package.json': JSON.stringify({
      scripts: built,
      devDependencies: { '@playwright/test': '1.61.1' },
    }),
    'playwright.config.ts': "export default { testDir: './e2e' };\n",
    'e2e/cart.spec.ts': "import { test } from '@playwright/test'; test('cart', async () => {});\n",
  });
  const browser = suiteProblem('node', p.folder)!.hint;
  assert.match(browser, /end what Temrax checks today: the playwright tests/u);
  assert.match(browser, /starts this script and the commands of all other tests/u);
  assert.doesNotMatch(browser, COMMAND);
  // A command for a folder below the root would replace the tests of the root.
  writeFiles(p.folder, config([]));
  assert.match(switchStop(p.folder, 'web')!, /end what Temrax checks today: the other tests/u);
});

test('V1.461: a pinned pnpm keeps its protection in the printed command', (t) => {
  const p = shop(t);
  const pinned = (version: string) => {
    writeFiles(p.folder, {
      'package.json': JSON.stringify({ packageManager: `pnpm@${version}`, scripts: built }),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    });
    const paths = ['package.json', 'pnpm-lock.yaml', 'test/price.test.js'];
    const answer = commands({
      paths,
      read: (path) => (paths.includes(path) ? readFileSync(join(p.folder, path), 'utf8') : null),
    });
    return [suiteProblem('node', p.folder)!.hint, String(answer)];
  };
  for (const [version, flags] of [
    ['9.15.0', ''],
    ['10.12.0', '--config.manage-package-manager-versions=false '],
    [
      '11.9.0',
      '--config.manage-package-manager-versions=false --config.verify-deps-before-run=false ',
    ],
  ] as const)
    for (const text of pinned(version))
      assert.ok(text.includes(`temrax init --test-command "pnpm ${flags}run test:temrax"`), text);
});
