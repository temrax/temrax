// V1.461: what somebody gets who puts a build before `node --test` and follows the advice. The
// project, the compiler, the build and every run are real. Only the supervisor is the plain one.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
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

const reported =
  'node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml test/*.test.js';
const own = {
  name: 'tests',
  tool: 'npm',
  args: ['run', 'test:own'],
  format: 'junit-xml',
  reports: [{ files: 'temrax-report.xml' }],
};

/** The advice of setup and of verification: nothing to copy, and every check that has to stay. */
async function advice(p: ReturnType<typeof shop>) {
  const { hint } = (await p.verify()).line.detail;
  // Setup refuses with a message, or keeps the Node setup and says the same as a hint.
  const { message, hint: setupHint = message } = (await p.init()).line;
  for (const text of [hint, setupHint]) {
    assert.doesNotMatch(text, /--test-command|temrax init|delete/u);
    assert.match(text, /on the default branch/u);
    assert.match(
      text,
      /the build, the type check \(tsc --noEmit -p\) for every tsconfig\.json of this branch and of the default branch, every other check, and all tests/u,
    );
  }
}

test('V1.461: the advice prints no command, and whoever follows it keeps a type error red', async (t) => {
  const p = shop(t, typed);
  assert.equal((await p.init()).exit, EXIT.passed);
  commitAll(p.folder, {});
  p.change('wrong-type', typeError);
  const before = await p.verify();
  assert.equal(before.exit, EXIT.domainBlocked);
  assert.deepEqual(before.line.failures, [{ step: 'typecheck', failed: [] }]);

  p.change('build-first', { ...fromBuild, 'package.json': manifest(built) });
  await advice(p);

  // As the advice says: one script with the build, the type check and the tests.
  p.main();
  const settings = JSON.parse(readFileSync(join(p.folder, 'temrax.config.json'), 'utf8'));
  commitAll(p.folder, {
    ...fromBuild,
    'package.json': manifest({
      ...built,
      'test:own': `npm run build && tsc --noEmit -p tsconfig.json && ${reported}`,
    }),
    '.gitignore': files['.gitignore'] + 'temrax-report.xml\n',
    'temrax.config.json': JSON.stringify({
      ...settings,
      schemaVersion: 10,
      evidence: { ...settings.evidence, stack: { adapter: 'command', commands: [own] } },
    }),
  });
  p.change('wrong-type-after', typeError);
  const wrong = await p.verify();
  assert.equal(wrong.exit, EXIT.domainBlocked);
  assert.match(JSON.stringify(wrong.line.commands), /src\/price\.ts.*TS2322/u);
  p.change('right-type-after', { 'src/price.ts': 'export const price: number = 20;\n' });
  const right = await p.verify();
  assert.equal(right.exit, EXIT.passed, JSON.stringify(right.line));
});

test('V1.461: the advice is the same when only the default branch has the type check or its own settings', async (t) => {
  const p = shop(t, typed);
  assert.equal((await p.init()).exit, EXIT.passed);
  commitAll(p.folder, {});
  const change = { ...fromBuild, 'package.json': manifest(built) };
  p.change('without-tsconfig', change);
  git(p.folder, ['rm', '--quiet', 'tsconfig.json']);
  commitAll(p.folder, {});
  await advice(p);

  p.main();
  const saved = readFileSync(join(p.folder, 'temrax.config.json'), 'utf8');
  const settings = JSON.parse(saved);
  commitAll(p.folder, {
    'temrax.config.json': JSON.stringify({
      ...settings,
      evidence: { ...settings.evidence, stack: { adapter: 'node' } },
    }),
  });
  p.change('default-settings', { ...change, 'temrax.config.json': saved });
  await advice(p);
});

for (const script of ['tsc && node --test', 'tsc && (node --test)', 'run-s build unit:*'] as const)
  test(`V1.461: ${script} gets the advice as well`, async (t) => {
    const p = shop(t, typed);
    assert.equal((await p.init()).exit, EXIT.passed);
    commitAll(p.folder, {});
    const scripts = { ...built, test: script, 'unit:node': 'node --test' };
    p.change('build-first', { ...fromBuild, 'package.json': manifest(scripts) });
    await advice(p);
  });

test('V1.461: a project without a type check gets the same advice and no command', async (t) => {
  const p = shop(t);
  assert.equal((await p.init()).exit, EXIT.passed);
  commitAll(p.folder, {});
  p.change('build-first', { ...fromBuild, 'package.json': manifest(built) });
  await advice(p);
});
