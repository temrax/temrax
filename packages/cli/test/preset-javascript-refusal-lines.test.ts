// V1.300: Refused JavaScript projects stay refused, but name an exact, working copyable
// `--test-command` / `--test-reports` line grounded in the project's tracked files (and refuse
// without a fabricated line when no JUnit/Jest-JSON runner can be proven).
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { EXIT } from '../src/outcome.ts';
import { NPM_LOCK_V3, PNPM_LOCK_V9, project } from './support/preset-javascript.ts';
import { commitAll } from './support/test-command.ts';

test('V1.419: the suggested npm command builds TypeScript and reports the compiled test', async (t) => {
  const manifest = (scripts: Record<string, string>) => JSON.stringify({ name: 'sample', scripts });
  const p = project(t, {
    'package.json': manifest({ test: 'node --test test/*.test.ts' }),
    'package-lock.json': NPM_LOCK_V3,
    'test/a.test.ts':
      'export {}; declare const require: any; const { test } = require("node:test"); const name: string = "compiled suite"; test(name, () => {});',
    '.gitignore': 'dist/\n',
  });
  assert.equal((await p.init()).exit, EXIT.passed);
  assert.equal(p.stack().adapter, 'node');
  // Without a tsconfig.json the Node adapter runs no type check that the command could end.
  const scripts = {
    build: 'tsc --rootDir . --outDir dist --module commonjs test/a.test.ts',
    test: 'npm run build && node --test dist/test/*.test.js',
  };
  commitAll(p.folder, { 'package.json': manifest(scripts) });
  const refused = await p.init();
  assert.equal(refused.exit, EXIT.refused);
  const message = String(refused.answer.message);
  const lines = message.split('\n');
  const entry = lines.find((line) => line.startsWith('"test:temrax"'));
  const command = lines.find((line) => line.startsWith('temrax init '));
  assert.ok(entry && command, message);
  commitAll(p.folder, {
    'package.json': manifest({ ...scripts, ...JSON.parse(`{${entry}}`) }),
    '.gitignore': readFileSync(join(p.folder, '.gitignore'), 'utf8') + '\ntemrax-report.xml\n',
  });
  const applied = await p.init(...extractCopyableFlags(command));
  assert.equal(applied.exit, EXIT.passed, JSON.stringify(applied.answer));
  const stack = p.stack();
  assert.equal(stack.adapter, 'command');
  assert.deepEqual(stack.commands?.[0]?.args, ['run', 'test:temrax']);
  assert.deepEqual(stack.commands?.[0]?.reports, [{ files: 'temrax-report.xml' }]);
  execSync('npm run test:temrax', {
    cwd: p.folder,
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: p.folder,
      USERPROFILE: p.folder,
      PATH:
        resolve(import.meta.dirname, '../../../node_modules/.bin') + delimiter + process.env.PATH,
      npm_config_offline: 'true',
      npm_config_cache: join(p.folder, 'cache'),
    },
  });
  assert.match(
    readFileSync(join(p.folder, 'temrax-report.xml'), 'utf8'),
    /<testcase [^>]*name="compiled suite"/u,
  );
});

function extractCopyableFlags(message: string): string[] {
  const start = message.indexOf('--test-command "');
  assert.ok(start >= 0, `expected --test-command "..." in refusal message: ${message}`);
  // Walk shell-quoted words starting at `--test-command` until the terminating period.
  let end = start;
  let quote: '"' | "'" | null = null;
  while (end < message.length) {
    const ch = message[end]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.' && (end + 1 === message.length || message[end + 1] === ' ')) {
      break;
    }
    end += 1;
  }
  const snippet = message.slice(start, end);
  const words = commandWords(snippet);
  assert.ok(words && words.length >= 4, `expected valid CLI flags in: ${snippet}`);
  return [...words];
}

test('V1.300: refused direct node_modules and conflicting node --test reporter variants emit exact working lines and round-trip through init', async (t) => {
  // 1. Direct `./node_modules/mocha/bin/mocha.js` with custom reporter option stays refused, emits clean advice
  const customReporterMocha = project(t, {
    'package.json': JSON.stringify({
      name: 'custom-mocha-shape',
      scripts: { test: './node_modules/mocha/bin/mocha.js -R ./custom-reporter.js --exit' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/container.spec.js': 'it("works", () => {});\n',
  });
  const dockRefused = await customReporterMocha.init();
  assert.equal(dockRefused.exit, EXIT.refused);
  const dockMsg = String(dockRefused.answer.message);
  assert.match(dockMsg, /custom-reporter/u);
  assert.match(
    dockMsg,
    /--test-command "npx --no-install mocha --exit --reporter xunit --reporter-options output=\{reports\}\/mocha\.xml" --test-reports "\{reports\}\/mocha\.xml"/u,
  );
  const dockApplied = await customReporterMocha.init(...extractCopyableFlags(dockMsg));
  assert.equal(dockApplied.exit, EXIT.passed, JSON.stringify(dockApplied.answer));

  // 2. Conflicting `--test-reporter=./custom.mjs` with `--test-timeout=10000` stays refused and emits clean advice
  const customNode = project(t, {
    'package.json': JSON.stringify({
      name: 'custom-node-reporter-shape',
      scripts: {
        test: "node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-exclude='**/*.test.*' --test-reporter=./custom.mjs --test-timeout=10000",
      },
    }),
    'test/upload.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
  });
  const gqlRefused = await customNode.init();
  assert.equal(gqlRefused.exit, EXIT.refused);
  const gqlMsg = String(gqlRefused.answer.message);
  assert.match(gqlMsg, /--test-reporter=\.\/custom\.mjs/u);
  assert.match(
    gqlMsg,
    /--test-command "node --test --test-reporter=junit --test-reporter-destination=\{reports\}\/node\.xml --test-timeout=10000" --test-reports "\{reports\}\/node\.xml"/u,
  );
  const gqlApplied = await customNode.init(...extractCopyableFlags(gqlMsg));
  assert.equal(gqlApplied.exit, EXIT.passed, JSON.stringify(gqlApplied.answer));
});

test('V1.300: refused launcher chains emit exact working lines while non-forwarding or multi-phase launchers stay without a fabricated line', async (t) => {
  // 1. Thin JS Vitest wrapper behind an unexpanded non-prep test launcher + clean test:run script
  const reaRefusedShape = project(t, {
    'package.json': JSON.stringify({
      name: 'rea-refused-shape',
      scripts: {
        test: 'npm run test:with-suite',
        'test:with-suite': 'node scripts/custom-tests.mjs && node scripts/run-vitest.mjs',
        'test:run': 'node scripts/run-vitest.mjs',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'scripts/run-vitest.mjs':
      "import { spawn } from 'node:child_process';\n" +
      "import { fileURLToPath } from 'node:url';\n" +
      "const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));\n" +
      "const args = ['run', ...process.argv.slice(2)];\n" +
      "spawn(process.execPath, [vitest, ...args], { stdio: 'inherit' });\n",
    'test/core.test.ts': 'export {};\n',
  });
  const reaRefused = await reaRefusedShape.init();
  assert.equal(reaRefused.exit, EXIT.refused);
  const reaMsg = String(reaRefused.answer.message);
  assert.match(
    reaMsg,
    /--test-command "npm run test:run -- --reporter=junit --outputFile=\{reports\}\/vitest-test-run\.xml" --test-reports "\{reports\}\/vitest-test-run\.xml"\. This runs only "test:run"; "node scripts\/custom-tests\.mjs" is not part of it\./u,
  );
  const reaApplied = await reaRefusedShape.init(...extractCopyableFlags(reaMsg));
  assert.equal(reaApplied.exit, EXIT.passed, JSON.stringify(reaApplied.answer));

  // 2. Refusal controls: non-forwarding, multi-phase, and batch-loop launchers must NEVER emit a copyable line.
  for (const [label, files] of [
    [
      'non-forwarding node:test wrapper (kikoeru-express shape)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'node scripts/test.js' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          "const args = ['--test', 'dist-test/**/*.test.js'];\n" +
          "spawnSync(process.execPath, args, { stdio: 'inherit' });\n",
      },
    ],
    [
      'multi-phase backend runner (uptime-kuma shape)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'node extra/run-backend-tests.mjs' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'extra/run-backend-tests.mjs':
          "import { spawnSync } from 'node:child_process';\n" +
          'const extraArgs = process.argv.slice(2);\n' +
          "function runPhase(files) { return spawnSync(process.execPath, ['--test', ...extraArgs, ...files]); }\n" +
          "runPhase(['a.test.js']);\nrunPhase(['b.test.js']);\n",
      },
    ],
    [
      'batch-loop bun wrapper (claude-mem without sibling scripts)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'bun scripts/test-lanes.ts fast' },
        }),
        'bun.lock': '{}\n',
        'scripts/test-lanes.ts':
          'const [, ...extraArgs] = process.argv.slice(2);\n' +
          'for (const batch of batches) { Bun.spawn([process.execPath, "test", ...extraArgs, ...batch]); }\n',
      },
    ],
    [
      'dual-spawn runner (pi test-all without workspaces)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'node scripts/test-all.mjs' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test-all.mjs':
          "import { spawn } from 'node:child_process';\n" +
          "spawn(process.execPath, ['--test', 'scripts/*.test.mjs']);\n" +
          "spawn(process.execPath, ['node_modules/vitest/dist/cli.js', '--run', ...process.argv.slice(2)]);\n",
      },
    ],
    [
      'shell wrapper forwarding after positional node --test file',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'sh scripts/run.sh' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run.sh': '#!/bin/sh\nexec node --test sample.test.js "$@"\n',
        'sample.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
      },
    ],
    [
      'script invoking node --test shell wrapper with positional file argument',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'sh scripts/run.sh sample.test.js' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run.sh': '#!/bin/sh\nexec node --test "$@"\n',
        'sample.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
      },
    ],
  ] as const) {
    const p = project(t, files);
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
    assert.doesNotMatch(String(res.answer.message), /--test-command "/u, label);
  }
});

test('V1.300: expanded chain extraction covers nuxt/icon, 8bitworkshop, and riteway shapes and round-trips through init', async (t) => {
  // 1. nuxt/icon shape: `pnpm run test:unit --run && pnpm run test:playground --run && nuxi build ...`
  const nuxt = project(t, {
    'package.json': JSON.stringify({
      name: 'nuxt-icon-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: {
        test: 'pnpm run test:unit --run && pnpm run test:playground --run && nuxi build test/fixtures/app',
        'test:unit': 'vitest',
        'test:playground': 'pnpm -C playgrounds/nuxt run test',
      },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - playgrounds/*\n',
    'vitest.config.ts': 'export default {};\n',
    'playgrounds/nuxt/package.json': JSON.stringify({
      name: 'nuxt-playground',
      scripts: { test: 'vitest' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'test/icon.test.ts': 'export {};\n',
  });
  const nuxtRefused = await nuxt.init();
  assert.equal(nuxtRefused.exit, EXIT.refused);
  const nuxtMsg = String(nuxtRefused.answer.message);
  assert.match(
    nuxtMsg,
    /--test-command "pnpm[^\n"]*run test:unit --run --reporter=junit --outputFile=\{reports\}\/vitest-test-unit\.xml"/u,
  );
  assert.match(nuxtMsg, /not part of it/u);
  const nuxtApplied = await nuxt.init(...extractCopyableFlags(nuxtMsg));
  assert.equal(nuxtApplied.exit, EXIT.passed, JSON.stringify(nuxtApplied.answer));

  // 2a. Build step + Mocha script with env var INSIDE the called script and ONLY tracked targets:
  //     emits exact `npm run test-node -- ...` line.
  const trackedMocha = project(t, {
    'package.json': JSON.stringify({
      name: 'tracked-mocha-shape',
      scripts: {
        test: 'npm run tsbuild && npm run test-node',
        tsbuild: 'tsc --build tsconfig.json',
        'test-node': 'NODE_PATH=$(pwd) mocha --parallel --recursive test/cli',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/cli/basic.js': 'it("ok", () => {});\n',
  });
  const trackedRefused = await trackedMocha.init();
  assert.equal(trackedRefused.exit, EXIT.refused);
  const trackedMsg = String(trackedRefused.answer.message);
  assert.match(
    trackedMsg,
    /--test-command "npm run test-node -- --reporter xunit --reporter-options output=\{reports\}\/mocha-test-node\.xml" --test-reports "\{reports\}\/mocha-test-node\.xml"\. This runs only "test-node"; "tsbuild" is not part of it\./u,
  );
  const trackedApplied = await trackedMocha.init(...extractCopyableFlags(trackedMsg));
  assert.equal(trackedApplied.exit, EXIT.passed, JSON.stringify(trackedApplied.answer));

  // 2b. Refusal control (8bitworkshop shape): when `test-node` targets untracked compiled `gen/test`,
  //     do NOT emit a line that fails in a clean checkout.
  const compiledTarget = project(t, {
    'package.json': JSON.stringify({
      name: 'compiled-mocha-shape',
      scripts: {
        test: 'npm run tsbuild && npm run test-node',
        tsbuild: 'tsc --build tsconfig.json test/tsconfig.json',
        'test-node': 'NODE_PATH=$(pwd) mocha --parallel --recursive test/cli gen/test',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/cli/basic.js': 'it("ok", () => {});\n',
  });
  const compiledRefused = await compiledTarget.init();
  assert.equal(compiledRefused.exit, EXIT.refused);
  assert.doesNotMatch(String(compiledRefused.answer.message), /--test-command "/u);

  // 3. riteway shape: `node source/test.js && vitest run` (runner at link index 1, not 0)
  const riteway = project(t, {
    'package.json': JSON.stringify({
      name: 'riteway-shape',
      scripts: { test: 'node source/test.js && vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.js': 'export default {};\n',
    'source/app.test.js': 'export {};\n',
  });
  const rwRefused = await riteway.init();
  assert.equal(rwRefused.exit, EXIT.refused);
  const rwMsg = String(rwRefused.answer.message);
  assert.match(
    rwMsg,
    /--test-command "npx --no-install vitest run --reporter=junit --outputFile=\{reports\}\/vitest\.xml" --test-reports "\{reports\}\/vitest\.xml"\. This runs only step 2 of "test"; "node source\/test\.js" is not part of it\./u,
  );
  const rwApplied = await riteway.init(...extractCopyableFlags(rwMsg));
  assert.equal(rwApplied.exit, EXIT.passed, JSON.stringify(rwApplied.answer));
});

test('V1.300: refused monorepos emit exact workspace copyable lines (complete up to 6 members, first member with count above 6) and round-trip through init', async (t) => {
  // 1. Lerna monorepo with --since (dynamic git filter) stays refused and emits all 3 member commands
  const lerna = project(t, {
    'package.json': JSON.stringify({
      name: 'lerna-shape',
      workspaces: ['packages/*'],
      scripts: { test: 'npx lerna run test --since origin/main' },
      devDependencies: { jest: '29.7.0', lerna: '8.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'lerna.json': JSON.stringify({ version: '1.0.0' }),
    'packages/a/package.json': JSON.stringify({ name: 'pkg-a', scripts: { test: 'jest' } }),
    'packages/b/package.json': JSON.stringify({ name: 'pkg-b', scripts: { test: 'jest' } }),
    'packages/c/package.json': JSON.stringify({ name: 'pkg-c', scripts: { test: 'jest' } }),
    'packages/a/a.test.js': '',
    'packages/b/b.test.js': '',
    'packages/c/c.test.js': '',
  });
  const lernaRefused = await lerna.init();
  assert.equal(lernaRefused.exit, EXIT.refused);
  const lernaMsg = String(lernaRefused.answer.message);
  assert.match(lernaMsg, /uses "lerna"/u);
  assert.match(lernaMsg, /--workspace=packages\/a/u);
  assert.match(lernaMsg, /--workspace=packages\/b/u);
  assert.match(lernaMsg, /--workspace=packages\/c/u);
  const lernaApplied = await lerna.init(...extractCopyableFlags(lernaMsg));
  assert.equal(lernaApplied.exit, EXIT.passed, JSON.stringify(lernaApplied.answer));
  assert.equal(lerna.stack().commands?.length, 3);

  // 2. Dynamic Turbo Git-range filter stays refused and emits workspace member lines
  const chirpy = project(t, {
    'package.json': JSON.stringify({
      name: 'chirpy-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'turbo run test --filter=...[origin/main]' },
      devDependencies: { turbo: '2.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
    'turbo.json': JSON.stringify({ tasks: { test: {} } }),
    'apps/main/package.json': JSON.stringify({
      name: '@chirpy/main',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/ui/package.json': JSON.stringify({
      name: '@chirpy/ui',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'apps/main/a.test.ts': '',
    'packages/ui/b.test.ts': '',
  });
  const chirpyRefused = await chirpy.init();
  assert.equal(chirpyRefused.exit, EXIT.refused);
  const chirpyMsg = String(chirpyRefused.answer.message);
  assert.match(chirpyMsg, /dynamic filter/u);
  assert.match(chirpyMsg, /--filter \.\/apps\/main/u);
  assert.match(chirpyMsg, /--filter \.\/packages\/ui/u);
  const chirpyApplied = await chirpy.init(...extractCopyableFlags(chirpyMsg));
  assert.equal(chirpyApplied.exit, EXIT.passed, JSON.stringify(chirpyApplied.answer));
  assert.equal(chirpy.stack().commands?.length, 2);

  // 3. Env before turbo + mixed Jest & Vitest formats (happy-dom shape)
  const happyDom = project(t, {
    'package.json': JSON.stringify({
      name: 'happy-dom-shape',
      workspaces: ['packages/*'],
      scripts: { test: 'DO_NOT_TRACK=1 turbo run test && turbo run test:circular' },
      devDependencies: { turbo: '2.0.0', vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'turbo.json': JSON.stringify({ tasks: { test: {} } }),
    'packages/jest-env/package.json': JSON.stringify({
      name: 'jest-env',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/core/package.json': JSON.stringify({
      name: 'core',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/jest-env/a.test.js': '',
    'packages/core/b.test.ts': '',
  });
  const hdRefused = await happyDom.init();
  assert.equal(hdRefused.exit, EXIT.refused);
  const hdMsg = String(hdRefused.answer.message);
  assert.match(hdMsg, /--test-format jest-json/u);
  assert.match(hdMsg, /--test-format junit-xml/u);
  const hdApplied = await happyDom.init(...extractCopyableFlags(hdMsg));
  assert.equal(hdApplied.exit, EXIT.passed, JSON.stringify(hdApplied.answer));
  assert.equal(happyDom.stack().commands?.length, 2);

  // 4. Env-prefixed `vp run` over `vp test` members stays refused and never falls back to bare root vitest
  const cherry = project(t, {
    'package.json': JSON.stringify({
      name: 'cherry-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'CI=1 vp run -F @cherry/client test && vp run -F cherry test' },
      devDependencies: { 'vite-plus': '1.0.0', vitest: '3.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/client/package.json': JSON.stringify({
      name: '@cherry/client',
      scripts: { test: 'vp test run test' },
    }),
    'packages/core/package.json': JSON.stringify({
      name: 'cherry',
      scripts: { test: 'vp test --exclude test/build.spec.js' },
    }),
    'packages/client/test/a.test.ts': '',
    'packages/core/test/b.test.ts': '',
  });
  const cherryRefused = await cherry.init();
  assert.equal(cherryRefused.exit, EXIT.refused);
  const cherryMsg = String(cherryRefused.answer.message);
  assert.doesNotMatch(cherryMsg, /npx --no-install vitest/u);
  assert.match(cherryMsg, /--filter \.\/packages\/client/u);
  assert.match(cherryMsg, /--filter \.\/packages\/core/u);
  const cherryApplied = await cherry.init(...extractCopyableFlags(cherryMsg));
  assert.equal(cherryApplied.exit, EXIT.passed, JSON.stringify(cherryApplied.answer));
  assert.equal(cherry.stack().commands?.length, 2);

  // 5. Bun workspace with custom root script (>6 members) stays refused and emits first member + count
  const opencodeFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'opencode-shape',
      packageManager: 'bun@1.3.0',
      workspaces: ['packages/*'],
      scripts: { test: 'bun scripts/custom-root.ts' },
    }),
    'bun.lock': '{}\n',
  };
  for (const name of ['ai', 'cli', 'client', 'core', 'data', 'locale', 'merman']) {
    opencodeFiles[`packages/${name}/package.json`] = JSON.stringify({
      name: `@oc/${name}`,
      scripts: { test: 'bun test --timeout 5000' },
    });
    opencodeFiles[`packages/${name}/index.test.ts`] = '';
  }
  const opencode = project(t, opencodeFiles);
  const ocRefused = await opencode.init();
  assert.equal(ocRefused.exit, EXIT.refused);
  const ocMsg = String(ocRefused.answer.message);
  assert.match(
    ocMsg,
    /--test-command "bun run test --reporter=junit --reporter-outfile=\{reports\}\/bun-packages-ai\.xml" --test-reports "\{reports\}\/bun-packages-ai\.xml" --test-folder packages\/ai\./u,
  );
  assert.match(ocMsg, /6 other workspace packages/u);
  const ocApplied = await opencode.init(...extractCopyableFlags(ocMsg));
  assert.equal(ocApplied.exit, EXIT.passed, JSON.stringify(ocApplied.answer));

  // 6. Workspace members invoking tracked shell `exec .../mocha "$@"` wrapper (open-api shape)
  const openApi = project(t, {
    'package.json': JSON.stringify({
      name: 'open-api-shape',
      workspaces: ['packages/*'],
      scripts: {
        pretest: 'npm run build',
        test: 'npm test --workspaces --if-present',
        build: 'tsc -b',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'bin/mocha':
      '#!/bin/bash\nset -e\nexec "$(dirname "$0")/../node_modules/.bin/mocha" --recursive "$@"\n',
    'packages/express-openapi/package.json': JSON.stringify({
      name: 'express-openapi',
      scripts: { test: '../../bin/mocha' },
    }),
    'packages/fs-routes/package.json': JSON.stringify({
      name: 'fs-routes',
      scripts: { test: '../../bin/mocha' },
    }),
    'packages/express-openapi/test/a.spec.js': '',
    'packages/fs-routes/test/b.spec.js': '',
  });
  const oaRefused = await openApi.init();
  assert.equal(oaRefused.exit, EXIT.refused);
  const oaMsg = String(oaRefused.answer.message);
  assert.match(
    oaMsg,
    /--workspace=packages\/express-openapi run test -- --reporter xunit --reporter-options output=\{reports\}\/mocha-packages-express-opena\.xml/u,
  );
  assert.match(oaMsg, /--workspace=packages\/fs-routes/u);
  const oaApplied = await openApi.init(...extractCopyableFlags(oaMsg));
  assert.equal(oaApplied.exit, EXIT.passed, JSON.stringify(oaApplied.answer));
});

test('V1.300: sibling unit/node scripts emit exact working lines and broken bare fallbacks (dexcalibur, ng test) are eliminated', async (t) => {
  // 1. Sibling `test-node` Mocha script when root `test` is an own launcher (vscode shape)
  const vscode = project(t, {
    'package.json': JSON.stringify({
      name: 'vscode-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: {
        test: 'node -e "console.error(\'Run ./scripts/test.sh\'); process.exit(1)"',
        'test-node': 'mocha test/unit/node/index.ts --delay --ui=tdd --exit',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'test/unit/node/index.ts': '',
  });
  const vsRefused = await vscode.init();
  assert.equal(vsRefused.exit, EXIT.refused);
  const vsMsg = String(vsRefused.answer.message);
  assert.match(
    vsMsg,
    /--test-command "pnpm[^\n"]*run test-node --reporter xunit --reporter-options output=\{reports\}\/mocha-test-node\.xml" --test-reports "\{reports\}\/mocha-test-node\.xml"\. This runs only "test-node"; "test" is not part of it\./u,
  );
  const vsApplied = await vscode.init(...extractCopyableFlags(vsMsg));
  assert.equal(vsApplied.exit, EXIT.passed, JSON.stringify(vsApplied.answer));

  // 2. Sibling `bun test` scripts beside batch-loop launcher (claude-mem shape)
  const claudeMem = project(t, {
    'package.json': JSON.stringify({
      name: 'claude-mem-shape',
      scripts: {
        test: 'bun scripts/test-lanes.ts fast',
        'test:agents': 'bun test tests/agents/',
        'test:sqlite': 'bun test tests/sqlite/',
      },
    }),
    'bun.lock': '{}\n',
    'tests/agents/a.test.ts': '',
    'tests/sqlite/b.test.ts': '',
  });
  const cmRefused = await claudeMem.init();
  assert.equal(cmRefused.exit, EXIT.refused);
  const cmMsg = String(cmRefused.answer.message);
  assert.match(
    cmMsg,
    /--test-command "bun run test:agents --reporter=junit --reporter-outfile=\{reports\}\/bun-test-agents\.xml" --test-reports "\{reports\}\/bun-test-agents\.xml"/u,
  );
  const cmApplied = await claudeMem.init(...extractCopyableFlags(cmMsg));
  assert.equal(cmApplied.exit, EXIT.passed, JSON.stringify(cmApplied.answer));

  // 3. Multiline backslash-newline + env + `node --import ... mocha.js test/*.test.ts` (dexcalibur shape)
  //    MUST NOT emit broken bare `npx --no-install mocha`.
  const dexcalibur = project(t, {
    'package.json': JSON.stringify({
      name: 'dexcalibur-shape',
      scripts: {
        test:
          ' DEXCALIBUR_TEST=1 TS_NODE_PROJECT=./tsconfig.test2.json node --import \'data:text/javascript,register("ts-node/esm")\' \\\n' +
          '  ./node_modules/mocha/bin/mocha.js test/*.test.ts',
      },
      devDependencies: { mocha: '11.0.0', 'ts-node': '10.9.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ loader: 'ts-node/esm' }),
    'test/helper.mjs': 'export const ok = true;\n',
    'test/app.test.ts': 'it("ok", () => {});\n',
  });
  const dexcRefused = await dexcalibur.init();
  assert.equal(dexcRefused.exit, EXIT.refused);
  assert.doesNotMatch(String(dexcRefused.answer.message), /--test-command "/u);

  // 4. Angular `ng test` with `vitest` in devDependencies (DevSecOps-MaturityModel shape)
  //    MUST NOT emit broken bare `npx --no-install vitest run`.
  const angular = project(t, {
    'package.json': JSON.stringify({
      name: 'angular-shape',
      scripts: { test: 'ng test' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'angular.json': JSON.stringify({ version: 1, projects: { app: {} } }),
    'src/app.spec.ts': 'export {};\n',
  });
  const ngRefused = await angular.init();
  assert.equal(ngRefused.exit, EXIT.refused);
  assert.doesNotMatch(String(ngRefused.answer.message), /--test-command "/u);

  // 5. Shell-unsafe member (`node --test test/**/*.test.ts`) is skipped rather than poisoning
  //    clean sibling workspace members (earendil-works/pi shape).
  const piShape = project(t, {
    'package.json': JSON.stringify({
      name: 'pi-shape',
      workspaces: ['apps/*', 'packages/*'],
      scripts: { test: 'node scripts/test-all.mjs' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'apps/p2/package.json': JSON.stringify({
      name: 'p2',
      scripts: { test: 'node --test test/**/*.test.ts' },
    }),
    'apps/p2/test/a.test.ts': '',
    'packages/agent/package.json': JSON.stringify({
      name: '@pi/agent',
      scripts: { test: 'vitest --run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/agent/index.test.ts': '',
  });
  const piRefused = await piShape.init();
  assert.equal(piRefused.exit, EXIT.refused);
  const piMsg = String(piRefused.answer.message);
  assert.match(piMsg, /--workspace=packages\/agent run test -- --reporter=junit/u);
  const piApplied = await piShape.init(...extractCopyableFlags(piMsg));
  assert.equal(piApplied.exit, EXIT.passed, JSON.stringify(piApplied.answer));

  // 6. Workspace members with unbuilt compiled targets (`out/*.test.js`) are never emitted;
  //    live-server wrappers (`start-server-and-test`) do not emit unserved workspace tests.
  const unbuiltMember = project(t, {
    'package.json': JSON.stringify({
      name: 'unbuilt-member-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'node -e "process.exit(1)"' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/ext/package.json': JSON.stringify({
      name: 'ext',
      scripts: { test: "pnpm exec mocha --ui tdd 'out/*.test.js'" },
    }),
    'packages/ext/src/index.ts': '',
  });
  const unbuiltRefused = await unbuiltMember.init();
  assert.equal(unbuiltRefused.exit, EXIT.refused);
  assert.doesNotMatch(String(unbuiltRefused.answer.message), /--test-command "/u);

  const liveServerWs = project(t, {
    'package.json': JSON.stringify({
      name: 'live-server-ws-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: {
        test: 'pnpm --filter=v4 build && start-server-and-test v4:dev http://localhost:4000 test:dev',
        'test:dev': 'turbo run test',
      },
      devDependencies: { turbo: '2.0.0', vitest: '3.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/tests/package.json': JSON.stringify({
      name: 'tests',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/tests/app.test.ts': '',
  });
  const liveRefused = await liveServerWs.init();
  assert.equal(liveRefused.exit, EXIT.refused);
  assert.doesNotMatch(String(liveRefused.answer.message), /--test-command "/u);
});
