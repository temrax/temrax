import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as javascriptCommands } from '../src/presets/javascript.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return {
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
  };
}

const NPM_LOCK_V3 = JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: {} });

test('V1.175: Rush monorepo without root package.json refuses once with rush.json guidance, while testless or root-vitest repos stay unaffected', async (t) => {
  // Refusal: tsdoc-style Rush monorepo with rush.json at root and nested packages with tests.
  const tsdoc = project(t, {
    'rush.json': JSON.stringify({
      projects: [
        { packageName: '@microsoft/tsdoc', projectFolder: 'tsdoc' },
        { packageName: 'eslint-plugin-tsdoc', projectFolder: 'eslint-plugin' },
      ],
    }),
    'tsdoc/package.json': JSON.stringify({
      name: '@microsoft/tsdoc',
      scripts: { '_phase:test': 'heft test --clean' },
    }),
    'tsdoc/src/__tests__/DocNodeTransforms.test.ts': 'test("ok", () => {});\n',
    'eslint-plugin/package.json': JSON.stringify({
      name: 'eslint-plugin-tsdoc',
      scripts: { '_phase:test': 'heft test --clean' },
    }),
    'eslint-plugin/src/tests/package.test.ts': 'test("ok", () => {});\n',
  });
  const tsdocRes = await tsdoc.init();
  assert.equal(tsdocRes.exit, EXIT.refused);
  const tsdocMsg = String(tsdocRes.answer.message);
  assert.match(tsdocMsg, /Rush monorepo \(rush\.json\)/u);
  assert.match(tsdocMsg, /"projects" folders in rush\.json.*--test-folder/u);
  assert.doesNotMatch(tsdocMsg, /Found JavaScript in "tsdoc"/u);

  // Refusal: root package.json invoking `rush test` directly (even with jest in devDependencies).
  const rushScript = project(t, {
    'package.json': JSON.stringify({
      name: 'rush-root-script',
      scripts: { test: 'rush test' },
      devDependencies: { jest: '29.7.0' },
    }),
    'rush.json': JSON.stringify({ projects: [{ packageName: 'a', projectFolder: 'apps/a' }] }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const rushScriptRes = await rushScript.init();
  assert.equal(rushScriptRes.exit, EXIT.refused);
  assert.match(
    String(rushScriptRes.answer.message),
    /uses "rush".*"projects" folders in rush\.json/u,
  );
  assert.doesNotMatch(String(rushScriptRes.answer.message), /npx --no-install jest/u);

  // Valid counterpart A: Rush repo without any JS/TS tests does not refuse as Rush.
  const emptyRush = javascriptCommands({
    paths: ['rush.json', 'packages/a/package.json', 'packages/a/src/index.ts'],
    read: (file) =>
      file === 'rush.json'
        ? JSON.stringify({ projects: [{ packageName: 'a', projectFolder: 'packages/a' }] })
        : file === 'packages/a/package.json'
          ? JSON.stringify({ name: 'a', scripts: { build: 'tsc' } })
          : '',
  });
  assert.ok(typeof emptyRush !== 'string', String(emptyRush));
  assert.deepEqual(emptyRush.commands, []);

  // Valid counterpart B: root package.json with vitest alongside rush.json configures normally.
  const rushWithVitest = project(t, {
    'rush.json': JSON.stringify({ projects: [] }),
    'package.json': JSON.stringify({
      name: 'rush-with-vitest',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/app.test.ts': 'test("ok", () => {});\n',
  });
  const rushVitestRes = await rushWithVitest.init();
  assert.equal(rushVitestRes.exit, EXIT.passed, JSON.stringify(rushVitestRes.answer));
});

test('V1.175: Lerna monorepos explain lerna.json/workspaces guidance without bogus root runner lines, while auto-configurable subpackages stay configured', async (t) => {
  // Refusal A: root script calls `lerna run test` with jest in root devDependencies.
  const lernaScript = project(t, {
    'package.json': JSON.stringify({
      name: 'lerna-root',
      scripts: { test: 'lerna run test' },
      devDependencies: { lerna: '8.0.0', jest: '29.7.0' },
    }),
    'lerna.json': JSON.stringify({ packages: ['packages/*'] }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({ name: 'core', scripts: { test: 'jest' } }),
  });
  const lernaScriptRes = await lernaScript.init();
  assert.equal(lernaScriptRes.exit, EXIT.refused);
  const lernaScriptMsg = String(lernaScriptRes.answer.message);
  assert.match(lernaScriptMsg, /uses "lerna".*packages listed in lerna\.json.*--test-folder/u);
  assert.doesNotMatch(lernaScriptMsg, /npx --no-install jest/u);

  // Refusal B: lerna.json with unconfigurable subpackages and no root test script.
  const lernaUnconfigured = project(t, {
    'package.json': JSON.stringify({ name: 'lerna-no-root-script' }),
    'lerna.json': JSON.stringify({ packages: ['packages/*'] }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: 'core',
      scripts: { test: 'custom-runner' },
    }),
    'packages/core/src/core.test.ts': 'test("ok", () => {});\n',
  });
  const lernaUnconfRes = await lernaUnconfigured.init();
  assert.equal(lernaUnconfRes.exit, EXIT.refused);
  assert.match(
    String(lernaUnconfRes.answer.message),
    /Lerna monorepo \(lerna\.json\).*packages listed in lerna\.json.*--test-folder/u,
  );

  // Valid counterpart: lerna.json without root test script whose nested package uses clean Vitest still configures.
  const lernaAuto = project(t, {
    'package.json': JSON.stringify({ name: 'lerna-auto' }),
    'lerna.json': JSON.stringify({ packages: ['packages/*'] }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: 'core',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/core/package-lock.json': NPM_LOCK_V3,
    'packages/core/src/core.test.ts': 'test("ok", () => {});\n',
  });
  const lernaAutoRes = await lernaAuto.init();
  assert.equal(lernaAutoRes.exit, EXIT.passed, JSON.stringify(lernaAutoRes.answer));
});

test('V1.175: dynamic workspace filters, pure Cypress, and indirect unrecognized npm scripts tell what to look for', async (t) => {
  // 1. Dynamic workspace filter (chirpy shape) with root vitest still avoids bare root vitest.
  const dynamicFilter = project(t, {
    'package.json': JSON.stringify({
      name: 'dynamic-filter-repo',
      workspaces: ['apps/*'],
      scripts: { test: 'turbo run test --filter=@chirpy-dev/main-app...' },
      devDependencies: { turbo: '2.0.0', vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'apps/main/package.json': JSON.stringify({
      name: '@chirpy-dev/main-app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
  });
  const dynRes = await dynamicFilter.init();
  assert.equal(dynRes.exit, EXIT.refused);
  const dynMsg = String(dynRes.answer.message);
  assert.match(
    dynMsg,
    /dynamic filter "@chirpy-dev\/main-app\.\.\.".*workspace graph or Git history/u,
  );
  assert.match(dynMsg, /--test-folder/u);
  assert.doesNotMatch(dynMsg, /npx --no-install vitest/u);

  // Valid counterpart for filter: static workspace filter still auto-configures.
  const staticFilter = project(t, {
    'package.json': JSON.stringify({
      name: 'static-filter-repo',
      workspaces: ['apps/*'],
      scripts: { test: 'turbo run test --filter=@chirpy-dev/main-app' },
      devDependencies: { turbo: '2.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'apps/main/package.json': JSON.stringify({
      name: '@chirpy-dev/main-app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'apps/main/src/main.test.ts': 'test("ok", () => {});\n',
  });
  const staticRes = await staticFilter.init();
  assert.equal(staticRes.exit, EXIT.passed, JSON.stringify(staticRes.answer));

  // 2. Pure Cypress (Aloha-Editor shape): names server/browser check and JUnit reporter options.
  const pureCypress = project(t, {
    'package.json': JSON.stringify({
      name: 'pure-cypress',
      scripts: { test: 'cypress run' },
      devDependencies: { cypress: '14.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const cyRes = await pureCypress.init();
  assert.equal(cyRes.exit, EXIT.refused);
  assert.match(
    String(cyRes.answer.message),
    /Temrax has no preset for cypress yet\. Check whether the Cypress suite needs a local app server or browser setup.*--reporter junit.*mochaFile=\{reports\}\/cypress-\[hash\]\.xml/u,
  );

  // Valid counterpart for Cypress: mixed Cypress + Vitest still prints the Vitest example.
  const mixedCypress = project(t, {
    'package.json': JSON.stringify({
      name: 'mixed-cypress-vitest',
      scripts: { test: 'cypress run' },
      devDependencies: { cypress: '14.0.0', vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const mixedCyRes = await mixedCypress.init();
  assert.equal(mixedCyRes.exit, EXIT.refused);
  assert.match(String(mixedCyRes.answer.message), /npx --no-install vitest run/u);

  // 3. Indirect unrecognized script link (mercurius shape): names the target script's command.
  const mercurius = project(t, {
    'package.json': JSON.stringify({
      name: 'mercurius-shape',
      scripts: {
        test: 'npm run lint && npm run unit',
        lint: 'eslint .',
        unit: 'borp -p "test/**/*.js"',
      },
      devDependencies: { borp: '0.18.0', eslint: '9.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const mercRes = await mercurius.init();
  assert.equal(mercRes.exit, EXIT.refused);
  assert.match(
    String(mercRes.answer.message),
    /includes "npm run unit" \(script "unit" runs "borp -p 'test\/\*\*\/\*\.js'"\), which is not a recognized test runner\. Check whether that command can write JUnit XML reports\./u,
  );

  // Valid counterpart for indirect script link: `npm run unit` running Vitest configures automatically.
  const validIndirect = project(t, {
    'package.json': JSON.stringify({
      name: 'valid-indirect',
      scripts: {
        test: 'npm run lint && npm run unit',
        lint: 'eslint .',
        unit: 'vitest run',
      },
      devDependencies: { vitest: '3.0.0', eslint: '9.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/basic.test.ts': 'test("ok", () => {});\n',
  });
  const validIndirectRes = await validIndirect.init();
  assert.equal(validIndirectRes.exit, EXIT.passed, JSON.stringify(validIndirectRes.answer));
});
