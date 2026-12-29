// V1.300: Refused JavaScript projects stay refused, but name an exact, working copyable
// `--test-command` / `--test-reports` line grounded in the project's tracked files (and refuse
// without a fabricated line when no JUnit/Jest-JSON runner can be proven).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { EXIT } from '../src/outcome.ts';
import {
  NPM_LOCK_V3,
  PNPM_LOCK_V9,
  project,
  YARN_CLASSIC_LOCK,
} from './support/preset-javascript.ts';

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

test('V1.300: direct node_modules runner and conflicting node --test reporter emit exact working lines and round-trip through init', async (t) => {
  // 1. Direct `./node_modules/mocha/bin/mocha.js -R spec --exit` (dockerode shape)
  const dockerode = project(t, {
    'package.json': JSON.stringify({
      name: 'dockerode-shape',
      scripts: { test: './node_modules/mocha/bin/mocha.js -R spec --exit' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/container.spec.js': 'it("works", () => {});\n',
  });
  const dockRefused = await dockerode.init();
  assert.equal(dockRefused.exit, EXIT.refused);
  const dockMsg = String(dockRefused.answer.message);
  assert.match(dockMsg, /launcher of your own/u);
  assert.match(
    dockMsg,
    /--test-command "npx --no-install mocha --exit --reporter xunit --reporter-options output=\{reports\}\/mocha\.xml" --test-reports "\{reports\}\/mocha\.xml"/u,
  );
  const dockApplied = await dockerode.init(...extractCopyableFlags(dockMsg));
  assert.equal(dockApplied.exit, EXIT.passed, JSON.stringify(dockApplied.answer));

  // 2. Conflicting `--test-reporter=spec` with `--test-timeout=10000` and glob coverage exclude (graphql-upload shape)
  const graphql = project(t, {
    'package.json': JSON.stringify({
      name: 'graphql-upload-shape',
      scripts: {
        test: "node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-exclude='**/*.test.*' --test-reporter=spec --test-timeout=10000",
      },
    }),
    'test/upload.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
  });
  const gqlRefused = await graphql.init();
  assert.equal(gqlRefused.exit, EXIT.refused);
  const gqlMsg = String(gqlRefused.answer.message);
  assert.match(gqlMsg, /--test-reporter=spec/u);
  assert.match(
    gqlMsg,
    /--test-command "node --test --test-reporter=junit --test-reporter-destination=\{reports\}\/node\.xml --test-timeout=10000" --test-reports "\{reports\}\/node\.xml"/u,
  );
  const gqlApplied = await graphql.init(...extractCopyableFlags(gqlMsg));
  assert.equal(gqlApplied.exit, EXIT.passed, JSON.stringify(gqlApplied.answer));
});

test('V1.300: tracked thin forwarding launchers (JS, shell exec, yargs) emit exact working lines while non-forwarding or multi-phase launchers stay without a fabricated line', async (t) => {
  // 1. Thin JS Vitest wrapper forwarding process.argv.slice(2) (DSH-Spicy shape)
  const dsh = project(t, {
    'package.json': JSON.stringify({
      name: 'dsh-shape',
      scripts: { test: 'node scripts/test.mjs' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'scripts/test.mjs':
      "import { spawnSync } from 'node:child_process';\n" +
      "import { createRequire } from 'node:module';\n" +
      "import { dirname, join } from 'node:path';\n" +
      'const require = createRequire(import.meta.url);\n' +
      "const res = spawnSync(process.execPath, [join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'), 'run', ...process.argv.slice(2)], { stdio: 'inherit' });\n" +
      'process.exitCode = res.status ?? 1;\n',
    'test/app.test.ts': 'export {};\n',
  });
  const dshRefused = await dsh.init();
  assert.equal(dshRefused.exit, EXIT.refused);
  const dshMsg = String(dshRefused.answer.message);
  assert.match(dshMsg, /launcher of your own/u);
  assert.match(
    dshMsg,
    /--test-command "npm run test -- --reporter=junit --outputFile=\{reports\}\/vitest\.xml" --test-reports "\{reports\}\/vitest\.xml"/u,
  );
  const dshApplied = await dsh.init(...extractCopyableFlags(dshMsg));
  assert.equal(dshApplied.exit, EXIT.passed, JSON.stringify(dshApplied.answer));

  // 2. Thin JS Vitest wrapper behind build chain + clean test:run script (morluto/rea shape)
  const rea = project(t, {
    'package.json': JSON.stringify({
      name: 'rea-shape',
      scripts: {
        test: 'npm run test:with-build',
        'test:with-build': 'npm run test:prepare && node scripts/run-vitest.mjs',
        'test:prepare': 'node scripts/prepare.mjs',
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
  const reaRefused = await rea.init();
  assert.equal(reaRefused.exit, EXIT.refused);
  const reaMsg = String(reaRefused.answer.message);
  assert.match(reaMsg, /launcher of your own/u);
  assert.match(
    reaMsg,
    /--test-command "npm run test:run -- --reporter=junit --outputFile=\{reports\}\/vitest-test-run\.xml" --test-reports "\{reports\}\/vitest-test-run\.xml"\. This runs only "test:run"; "test:prepare" is not part of it\./u,
  );
  const reaApplied = await rea.init(...extractCopyableFlags(reaMsg));
  assert.equal(reaApplied.exit, EXIT.passed, JSON.stringify(reaApplied.answer));

  // 3. Thin shell `exec jest ... "$@"` wrapper (vercel/next.js shape)
  const next = project(t, {
    'package.json': JSON.stringify({
      name: 'next-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: {
        test: 'scripts/run-jest.sh --bundler=webpack --headless --',
        'test-unit': 'jest test/unit/',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'scripts/run-jest.sh': '#!/usr/bin/env bash\nset -eo pipefail\nexec jest --runInBand "$@"\n',
    'test/unit/app.test.ts': 'export {};\n',
  });
  const nextRefused = await next.init();
  assert.equal(nextRefused.exit, EXIT.refused);
  const nextMsg = String(nextRefused.answer.message);
  assert.match(nextMsg, /launcher of your own/u);
  assert.match(
    nextMsg,
    /--test-command "pnpm[^\n"]*run test --ci --no-cache --no-watchman --bail=0 --json --outputFile=\{reports\}\/jest\.json" --test-format jest-json --test-reports "\{reports\}\/jest\.json"/u,
  );
  const nextApplied = await next.init(...extractCopyableFlags(nextMsg));
  assert.equal(nextApplied.exit, EXIT.passed, JSON.stringify(nextApplied.answer));

  // 4. Thin yargs wrapper + 1-hop shim (react/react shape)
  const react = project(t, {
    'package.json': JSON.stringify({
      name: 'react-shape',
      packageManager: 'yarn@1.22.22',
      scripts: { test: 'node ./scripts/jest/jest-cli.js' },
      devDependencies: { jest: '29.7.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'scripts/jest/jest.js': "require('jest-cli/bin/jest');\n",
    'scripts/jest/jest-cli.js':
      "const { spawn } = require('child_process');\n" +
      "const yargs = require('yargs');\n" +
      "const argv = yargs.parserConfiguration({ 'unknown-options-as-args': true }).argv;\n" +
      "const args = ['./scripts/jest/jest.js', '--config', './scripts/jest/config.js', ...argv._];\n" +
      "spawn('node', args, { stdio: 'inherit' });\n",
    'packages/react/index.test.js': 'export {};\n',
  });
  const reactRefused = await react.init();
  assert.equal(reactRefused.exit, EXIT.refused);
  const reactMsg = String(reactRefused.answer.message);
  assert.match(reactMsg, /launcher of your own/u);
  assert.match(
    reactMsg,
    /--test-command "yarn run test --ci --no-cache --no-watchman --bail=0 --json --outputFile=\{reports\}\/jest\.json" --test-format jest-json --test-reports "\{reports\}\/jest\.json"/u,
  );
  const reactApplied = await react.init(...extractCopyableFlags(reactMsg));
  assert.equal(reactApplied.exit, EXIT.passed, JSON.stringify(reactApplied.answer));

  // 5. Refusal controls: non-forwarding, multi-phase, and batch-loop launchers must NEVER emit a copyable line.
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

  // 6. Valid twin for shell `exec node --test "$@"` without positional file arguments.
  const nodeShellValid = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'sh scripts/run.sh' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'scripts/run.sh': '#!/bin/sh\nexec node --test "$@"\n',
    'sample.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
  });
  const nodeShellRefused = await nodeShellValid.init();
  assert.equal(nodeShellRefused.exit, EXIT.refused);
  const nodeShellMsg = String(nodeShellRefused.answer.message);
  assert.match(nodeShellMsg, /launcher of your own/u);
  assert.match(
    nodeShellMsg,
    /--test-command "npm run test -- --test-reporter=junit --test-reporter-destination=\{reports\}\/node\.xml" --test-reports "\{reports\}\/node\.xml"/u,
  );
  const nodeShellApplied = await nodeShellValid.init(...extractCopyableFlags(nodeShellMsg));
  assert.equal(nodeShellApplied.exit, EXIT.passed, JSON.stringify(nodeShellApplied.answer));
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
  // 1. Lerna monorepo with 3 Jest workspace packages (react-auth-kit shape)
  const lerna = project(t, {
    'package.json': JSON.stringify({
      name: 'lerna-shape',
      workspaces: ['packages/*'],
      scripts: { test: 'npx lerna run test' },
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

  // 2. Dynamic Turbo filter (chirpy shape)
  const chirpy = project(t, {
    'package.json': JSON.stringify({
      name: 'chirpy-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'turbo run test --filter=@chirpy/main...' },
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

  // 4. `vp run` orchestrator over `vp test` members (cherry-markdown shape) — never broken root vitest
  const cherry = project(t, {
    'package.json': JSON.stringify({
      name: 'cherry-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'vp run -F @cherry/client test && vp run -F cherry test' },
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

  // 5. Bun workspace refusing root (`echo 'do not run tests from root'`, >6 members, opencode shape)
  const opencodeFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'opencode-shape',
      packageManager: 'bun@1.3.0',
      workspaces: ['packages/*'],
      scripts: { test: "echo 'do not run tests from root' && exit 1" },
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
