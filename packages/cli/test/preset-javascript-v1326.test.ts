// V1.326: Safe JavaScript refusal promotions (direct node_modules runner, built-in node --test
// reporter override, tracked thin forwarding launchers, deterministic workspace dispatchers) and
// V1.307 refusal-line improvements — with explicit refusal twins so no refusal becomes a guess.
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

test('V1.326: direct node_modules runner auto-configures cleanly while unsafe variants stay refused', async (t) => {
  // Valid: ./node_modules/mocha/bin/mocha.js -R spec --exit (dockerode shape)
  const dockerode = project(t, {
    'package.json': JSON.stringify({
      name: 'dockerode-shape',
      scripts: { test: './node_modules/mocha/bin/mocha.js -R spec --exit' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/container.spec.js': 'it("works", () => {});\n',
  });
  const dockRes = await dockerode.init();
  assert.equal(dockRes.exit, EXIT.passed, JSON.stringify(dockRes.answer));
  const dockCmd = dockerode.stack().commands![0]!;
  assert.equal(dockCmd.tool, 'npx');
  assert.deepEqual(dockCmd.args, [
    '--no-install',
    'mocha',
    '--exit',
    '--reporter',
    'xunit',
    '--reporter-options',
    'output={reports}/mocha.xml',
  ]);

  // Valid: ./node_modules/.bin/vitest run
  const vitestBin = project(t, {
    'package.json': JSON.stringify({
      name: 'vitest-bin-shape',
      scripts: { test: './node_modules/.bin/vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/app.test.ts': 'export {};\n',
  });
  const vbRes = await vitestBin.init();
  assert.equal(vbRes.exit, EXIT.passed, JSON.stringify(vbRes.answer));
  assert.equal(vitestBin.stack().commands![0]!.tool, 'npx');

  // Refusal twins: internal _mocha worker, env prefix, watch flag, undeclared runner, non-pure pretest.
  for (const [label, pkg] of [
    [
      'internal _mocha binary',
      {
        name: 'internal-mocha',
        scripts: { test: './node_modules/mocha/bin/_mocha --exit' },
        devDependencies: { mocha: '11.0.0' },
      },
    ],
    [
      'cross-matched node_modules/jest/bin/mocha.js path',
      {
        name: 'cross-matched-bin',
        scripts: { test: './node_modules/jest/bin/mocha.js --exit' },
        devDependencies: { jest: '29.7.0', mocha: '11.0.0' },
      },
    ],
    [
      'env-prefixed direct node_modules runner',
      {
        name: 'env-direct-mocha',
        scripts: { test: 'FOO=1 ./node_modules/mocha/bin/mocha.js --exit' },
        devDependencies: { mocha: '11.0.0' },
      },
    ],
    [
      'watch flag on direct node_modules runner',
      {
        name: 'watch-direct-mocha',
        scripts: { test: './node_modules/mocha/bin/mocha.js --watch' },
        devDependencies: { mocha: '11.0.0' },
      },
    ],
    [
      'undeclared runner in direct node_modules path',
      {
        name: 'undeclared-mocha',
        scripts: { test: './node_modules/mocha/bin/mocha.js --exit' },
      },
    ],
    [
      'non-pure pretest with direct node_modules runner',
      {
        name: 'pretest-direct-mocha',
        scripts: {
          pretest: 'node scripts/build.js',
          test: './node_modules/mocha/bin/mocha.js --exit',
        },
        devDependencies: { mocha: '11.0.0' },
      },
    ],
  ] as const) {
    const p = project(t, {
      'package.json': JSON.stringify(pkg),
      'package-lock.json': NPM_LOCK_V3,
      'test/a.spec.js': 'it("ok", () => {});\n',
    });
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
  }
});

test('V1.326: built-in node --test reporter override auto-configures while custom reporters and wrappers stay refused', async (t) => {
  // Valid: built-in --test-reporter=spec replaced with junit, preserving coverage & timeout flags (graphql-upload shape)
  const graphql = project(t, {
    'package.json': JSON.stringify({
      name: 'graphql-upload-shape',
      scripts: {
        test: "node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-exclude='**/*.test.*' --test-reporter=spec --test-timeout=10000",
      },
    }),
    'test/upload.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
  });
  const gqlRes = await graphql.init();
  assert.equal(gqlRes.exit, EXIT.passed, JSON.stringify(gqlRes.answer));
  const gqlCmd = graphql.stack().commands![0]!;
  assert.equal(gqlCmd.tool, 'node');
  assert.ok(gqlCmd.args?.includes('--test-reporter=junit'));
  assert.ok(gqlCmd.args?.includes('--test-reporter-destination={reports}/node.xml'));
  assert.ok(gqlCmd.args?.includes('--test'));
  assert.ok(gqlCmd.args?.includes('--test-timeout=10000'));
  assert.ok(gqlCmd.args?.includes('--test-coverage-exclude=**/*.test.*'));
  assert.ok(!gqlCmd.args?.some((arg) => arg.includes('spec')));

  // Valid: space-separated built-in reporter + stdout destination
  const dotStdout = project(t, {
    'package.json': JSON.stringify({
      name: 'dot-stdout-shape',
      scripts: {
        test: 'node --test --test-reporter dot --test-reporter-destination stdout test/a.test.mjs',
      },
    }),
    'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
  });
  const dotRes = await dotStdout.init();
  assert.equal(dotRes.exit, EXIT.passed, JSON.stringify(dotRes.answer));
  const dotCmd = dotStdout.stack().commands![0]!;
  assert.equal(dotCmd.tool, 'node');
  assert.ok(dotCmd.args?.includes('test/a.test.mjs'));
  assert.ok(!dotCmd.args?.includes('dot'));
  assert.ok(!dotCmd.args?.includes('stdout'));

  // Refusal twins: custom file reporter, non-stdout destination, watch conflict, env wrapper, non-pure pretest.
  for (const [label, scripts] of [
    ['custom file reporter', { test: 'node --test --test-reporter=./custom-reporter.mjs' }],
    [
      'non-stdout reporter destination',
      { test: 'node --test --test-reporter=junit --test-reporter-destination=out.xml' },
    ],
    ['watch conflict with built-in reporter', { test: 'node --test --test-reporter=spec --watch' }],
    ['env prefix with built-in reporter', { test: 'FOO=1 node --test --test-reporter=spec' }],
    [
      'non-pure pretest with built-in reporter',
      { pretest: 'node scripts/prep.js', test: 'node --test --test-reporter=spec' },
    ],
    [
      'chained build && node --test --test-reporter=spec cannot rewrite without dropping build or duplicating reporter',
      { build: 'node setup.js', test: 'npm run build && node --test --test-reporter=spec' },
    ],
  ] as const) {
    const p = project(t, {
      'package.json': JSON.stringify({ name: 'node-refusal', scripts }),
      'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
    });
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
  }
});

test('V1.326: tracked thin forwarding launchers auto-configure while unsafe or non-forwarding launchers stay refused', async (t) => {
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
  const dshRes = await dsh.init();
  assert.equal(dshRes.exit, EXIT.passed, JSON.stringify(dshRes.answer));
  assert.deepEqual(dsh.stack().commands![0]!.args, [
    'run',
    'test',
    '--',
    '--reporter=junit',
    '--outputFile={reports}/vitest.xml',
  ]);

  // 2. Thin yargs wrapper + 1-hop shim (react/react shape)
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
  const reactRes = await react.init();
  assert.equal(reactRes.exit, EXIT.passed, JSON.stringify(reactRes.answer));
  assert.equal(react.stack().commands![0]!.tool, 'yarn');
  assert.equal(react.stack().commands![0]!.format, 'jest-json');

  // 3. Clean thin shell `exec jest --runInBand "$@"` without trailing `--`
  const shellJest = project(t, {
    'package.json': JSON.stringify({
      name: 'shell-jest-shape',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'scripts/run-jest.sh' },
      devDependencies: { jest: '29.7.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'scripts/run-jest.sh': '#!/usr/bin/env bash\nset -eo pipefail\nexec jest --runInBand "$@"\n',
    'test/unit/app.test.ts': 'export {};\n',
  });
  const sjRes = await shellJest.init();
  assert.equal(sjRes.exit, EXIT.passed, JSON.stringify(sjRes.answer));
  assert.equal(shellJest.stack().commands![0]!.tool, 'pnpm');
  assert.equal(shellJest.stack().commands![0]!.format, 'jest-json');

  // 4. Clean shell `exec node --test "$@"` without positionals
  const shellNode = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'sh scripts/run.sh' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'scripts/run.sh': '#!/bin/sh\nexec node --test "$@"\n',
    'sample.test.js': "import test from 'node:test';\ntest('ok', () => {});\n",
  });
  const snRes = await shellNode.init();
  assert.equal(snRes.exit, EXIT.passed, JSON.stringify(snRes.answer));
  assert.deepEqual(shellNode.stack().commands![0]!.args, [
    'run',
    'test',
    '--',
    '--test-reporter=junit',
    '--test-reporter-destination={reports}/node.xml',
  ]);

  // 5. Thin JS Vitest wrapper behind prep chain (morluto/rea shape): keeps test:prepare intact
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
  const reaRes = await rea.init();
  assert.equal(reaRes.exit, EXIT.passed, JSON.stringify(reaRes.answer));
  assert.equal(rea.stack().commands![0]!.args?.[1], 'test:with-build');

  // 6. Workspace members invoking tracked shell `exec .../mocha "$@"` wrapper (clean root, no build pretest)
  const openApiClean = project(t, {
    'package.json': JSON.stringify({
      name: 'open-api-clean',
      workspaces: ['packages/*'],
      scripts: { test: 'npm test --workspaces --if-present' },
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
  const oaCleanRes = await openApiClean.init();
  assert.equal(oaCleanRes.exit, EXIT.passed, JSON.stringify(oaCleanRes.answer));
  assert.equal(openApiClean.stack().commands?.length, 2);

  // Refusal twins: trailing `--` before shell exec Jest, `--test-timeout` without `--test`,
  // positional before `$@` in shell node wrapper, non-forwarding launcher, and open-api with build pretest.
  for (const [label, files] of [
    [
      'shell exec Jest invoked with trailing -- option terminator',
      {
        'package.json': JSON.stringify({
          name: 'dashdash-shell-jest',
          scripts: { test: 'scripts/run-jest.sh --bundler=webpack --' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run-jest.sh': '#!/usr/bin/env bash\nexec jest --runInBand "$@"\n',
        'test/a.test.ts': '',
      },
    ],
    [
      'shell exec Jest with -- inside exec body before "$@"',
      {
        'package.json': JSON.stringify({
          name: 'exec-body-dashdash',
          scripts: { test: 'scripts/run-jest.sh' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run-jest.sh': '#!/usr/bin/env bash\nexec jest -- "$@"\n',
        'test/a.test.ts': '',
      },
    ],
    [
      'shell exec Jest with --updateSnapshot inside exec body',
      {
        'package.json': JSON.stringify({
          name: 'exec-body-update-snap',
          scripts: { test: 'scripts/run-jest.sh' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run-jest.sh': '#!/usr/bin/env bash\nexec jest --updateSnapshot "$@"\n',
        'test/a.test.ts': '',
      },
    ],
    [
      'caller passes -u conflicting Jest flag to plain shell exec Jest wrapper',
      {
        'package.json': JSON.stringify({
          name: 'caller-u-shell-jest',
          scripts: { test: 'sh bin/test.sh -u' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'bin/test.sh': '#!/bin/sh\nexec jest "$@"\n',
        'test/a.test.ts': '',
      },
    ],
    [
      'JS wrapper captures process.argv.slice(2) into unused variable without passing to spawnSync',
      {
        'package.json': JSON.stringify({
          name: 'unused-argv-js-wrapper',
          scripts: { test: 'node scripts/test.js' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          'const flags = [...process.argv.slice(2)];\n' +
          "spawnSync(process.execPath, [require.resolve('jest/bin/jest'), 'index.test.js']);\n",
        'index.test.js': '',
      },
    ],
    [
      'JS wrapper filters out flags via process.argv.slice(2).filter(...)',
      {
        'package.json': JSON.stringify({
          name: 'filtered-argv-js-wrapper',
          scripts: { test: 'node scripts/test.js' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          "spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', ...process.argv.slice(2).filter((x) => !x.startsWith('-'))]);\n",
        'index.test.ts': '',
      },
    ],
    [
      'JS wrapper truncates forwarded args via process.argv.slice(2).slice(0, 1)',
      {
        'package.json': JSON.stringify({
          name: 'sliced-argv-js-wrapper',
          scripts: { test: 'node scripts/test.js' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          "spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', ...process.argv.slice(2).slice(0, 1)]);\n",
        'index.test.ts': '',
      },
    ],
    [
      'JS wrapper hardcodes quoted --watch=true, --reporter=dot, or --outputFile=existing.json',
      {
        'package.json': JSON.stringify({
          name: 'equals-flag-js-wrapper',
          scripts: { test: 'node scripts/test.js' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          "spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', '--reporter=dot', '--outputFile=existing.json', ...process.argv.slice(2)]);\n",
        'index.test.ts': '',
      },
    ],
    [
      'yargs Jest wrapper hardcodes --updateSnapshot before ...argv._',
      {
        'package.json': JSON.stringify({
          name: 'yargs-update-snapshot',
          scripts: { test: 'node scripts/jest-cli.js' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/jest-cli.js':
          "const { spawn } = require('child_process');\n" +
          "const yargs = require('yargs');\n" +
          "const argv = yargs.parserConfiguration({ 'unknown-options-as-args': true }).argv;\n" +
          "const args = [require.resolve('jest/bin/jest'), '--updateSnapshot', ...argv._];\n" +
          "spawn('node', args, { stdio: 'inherit' });\n",
        'index.test.js': '',
      },
    ],
    [
      'yargs Jest wrapper places -- before ...argv._',
      {
        'package.json': JSON.stringify({
          name: 'yargs-dashdash',
          scripts: { test: 'node scripts/jest-cli.js' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/jest-cli.js':
          "const { spawn } = require('child_process');\n" +
          "const yargs = require('yargs');\n" +
          "const argv = yargs.parserConfiguration({ 'unknown-options-as-args': true }).argv;\n" +
          "const args = [require.resolve('jest/bin/jest'), '--', ...argv._];\n" +
          "spawn('node', args, { stdio: 'inherit' });\n",
        'index.test.js': '',
      },
    ],
    [
      'yargs Jest wrapper hardcodes --outputFile=results.json before ...argv._',
      {
        'package.json': JSON.stringify({
          name: 'yargs-outputfile',
          scripts: { test: 'node scripts/jest-cli.js' },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/jest-cli.js':
          "const { spawn } = require('child_process');\n" +
          "const yargs = require('yargs');\n" +
          "const argv = yargs.parserConfiguration({ 'unknown-options-as-args': true }).argv;\n" +
          "const args = [require.resolve('jest/bin/jest'), '--outputFile=results.json', ...argv._];\n" +
          "spawn('node', args, { stdio: 'inherit' });\n",
        'index.test.js': '',
      },
    ],
    [
      'JS wrapper mutates argv alias via args.length = 0 before spreading ...args',
      {
        'package.json': JSON.stringify({
          name: 'mutated-length-js-wrapper',
          scripts: { test: 'node scripts/test.js' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/test.js':
          "const { spawnSync } = require('node:child_process');\n" +
          'const args = process.argv.slice(2);\n' +
          'args.length = 0;\n' +
          "spawnSync(process.execPath, [require.resolve('vitest/vitest.mjs'), 'run', ...args]);\n",
        'index.test.ts': '',
      },
    ],
    [
      'node shell wrapper with --test-timeout but no --test token (Codex 2 V1.300 minor)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'sh scripts/run.sh' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run.sh': '#!/bin/sh\nexec node --test-timeout=5000 "$@"\n',
        'sample.test.js': '',
      },
    ],
    [
      'shell exec node --test with positional file before "$@"',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'sh scripts/run.sh' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run.sh': '#!/bin/sh\nexec node --test sample.test.js "$@"\n',
        'sample.test.js': '',
      },
    ],
    [
      'caller passes positional file to shell exec node --test "$@",',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'sh scripts/run.sh sample.test.js' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'scripts/run.sh': '#!/bin/sh\nexec node --test "$@"\n',
        'sample.test.js': '',
      },
    ],
  ] as const) {
    const p = project(t, files);
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
    assert.doesNotMatch(String(res.answer.message), /--test-command "/u, label);
  }
});

test('V1.326: safe workspace dispatchers (lerna, vp run, workspace-graph filter, root echo placeholder) auto-configure with strict refusal twins', async (t) => {
  // 1. Lerna run test WITH package.json workspaces (react-auth-kit shape)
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
  const lernaRes = await lerna.init();
  assert.equal(lernaRes.exit, EXIT.passed, JSON.stringify(lernaRes.answer));
  assert.equal(lerna.stack().commands?.length, 3);
  assert.ok(lerna.stack().commands!.every((cmd) => cmd.format === 'jest-json'));

  // Lerna refusal twins: --since git filter, lerna exec, lerna.json packages diverging from workspaces
  for (const [label, files] of [
    [
      'lerna --since dynamic git filter',
      {
        'package.json': JSON.stringify({
          name: 'lerna-since',
          workspaces: ['packages/*'],
          scripts: { test: 'lerna run test --since origin/main' },
          devDependencies: { jest: '29.7.0', lerna: '8.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'packages/a/package.json': JSON.stringify({ name: 'pkg-a', scripts: { test: 'jest' } }),
        'packages/a/a.test.js': '',
      },
    ],
    [
      'lerna.json declares extra package glob outside package.json workspaces',
      {
        'package.json': JSON.stringify({
          name: 'lerna-mismatch',
          workspaces: ['packages/*'],
          scripts: { test: 'lerna run test' },
          devDependencies: { jest: '29.7.0', lerna: '8.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'lerna.json': JSON.stringify({ packages: ['packages/*', 'extras/*'] }),
        'packages/a/package.json': JSON.stringify({ name: 'pkg-a', scripts: { test: 'jest' } }),
        'packages/a/a.test.js': '',
        'extras/b/package.json': JSON.stringify({ name: 'pkg-b', scripts: { test: 'jest' } }),
        'extras/b/b.test.js': '',
      },
    ],
    [
      'lerna.json selects strict subset of package.json workspaces',
      {
        'package.json': JSON.stringify({
          name: 'lerna-subset',
          workspaces: ['packages/*'],
          scripts: { test: 'lerna run test' },
          devDependencies: { jest: '29.7.0', lerna: '8.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'lerna.json': JSON.stringify({ packages: ['packages/a'] }),
        'packages/a/package.json': JSON.stringify({ name: 'pkg-a', scripts: { test: 'jest' } }),
        'packages/b/package.json': JSON.stringify({ name: 'pkg-b', scripts: { test: 'jest' } }),
        'packages/a/a.test.js': '',
        'packages/b/b.test.js': '',
      },
    ],
  ] as const) {
    const p = project(t, files);
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
  }

  // 2. `vp run -F <pkg> test` (Tencent/cherry-markdown shape)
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
    'packages/extras/package.json': JSON.stringify({
      name: '@cherry/extras',
      scripts: { test: 'vp test run' },
    }),
    'packages/client/test/a.test.ts': '',
    'packages/core/test/b.test.ts': '',
    'packages/extras/test/c.test.ts': '',
  });
  const cherryRes = await cherry.init();
  assert.equal(cherryRes.exit, EXIT.passed, JSON.stringify(cherryRes.answer));
  assert.equal(cherry.stack().commands?.length, 2);
  assert.ok(
    (cherryRes.answer.notRun as { folder: string }[]).some(
      (entry) => entry.folder === 'packages/extras',
    ),
  );

  // 3. Deterministic workspace dependency-graph filter `--filter=@chirpy/main...` (devrsi0n/chirpy shape)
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
      dependencies: { '@chirpy/ui': 'workspace:*' },
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/ui/package.json': JSON.stringify({
      name: '@chirpy/ui',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/unrelated/package.json': JSON.stringify({
      name: '@chirpy/unrelated',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'apps/main/a.test.ts': '',
    'packages/ui/b.test.ts': '',
    'packages/unrelated/c.test.ts': '',
  });
  const chirpyRes = await chirpy.init();
  assert.equal(chirpyRes.exit, EXIT.passed, JSON.stringify(chirpyRes.answer));
  assert.equal(chirpy.stack().commands?.length, 2);
  assert.ok(
    (chirpyRes.answer.notRun as { folder: string }[]).some(
      (entry) => entry.folder === 'packages/unrelated',
    ),
  );

  // Refusal twin for uncertain workspace-graph edge (`b: ^3.0.0` vs local `b@1.0.0`).
  const uncertainEdge = project(t, {
    'package.json': JSON.stringify({
      name: 'uncertain-graph-edge',
      workspaces: ['packages/*'],
      scripts: { test: 'turbo run test --filter=pkg-a...' },
      devDependencies: { turbo: '2.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/a/package.json': JSON.stringify({
      name: 'pkg-a',
      version: '1.0.0',
      dependencies: { 'pkg-b': '^3.0.0' },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/b/package.json': JSON.stringify({
      name: 'pkg-b',
      version: '1.0.0',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/a/a.test.ts': '',
    'packages/b/b.test.ts': '',
  });
  const uncertainRes = await uncertainEdge.init();
  assert.equal(uncertainRes.exit, EXIT.refused, JSON.stringify(uncertainRes.answer));
  assert.match(String(uncertainRes.answer.message), /dynamic filter/u);

  // Refusal twin for aliased `workspace:` edge (`"my-ui": "workspace:pkg-b@*"`) in workspace graph filter.
  const aliasedWorkspaceEdge = project(t, {
    'package.json': JSON.stringify({
      name: 'aliased-workspace-edge',
      workspaces: ['packages/*'],
      scripts: { test: 'turbo run test --filter=pkg-a...' },
      devDependencies: { turbo: '2.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/a/package.json': JSON.stringify({
      name: 'pkg-a',
      version: '1.0.0',
      dependencies: { 'my-ui': 'workspace:pkg-b@*' },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/b/package.json': JSON.stringify({
      name: 'pkg-b',
      version: '1.0.0',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/a/a.test.ts': '',
    'packages/b/b.test.ts': '',
  });
  const aliasedRes = await aliasedWorkspaceEdge.init();
  assert.equal(aliasedRes.exit, EXIT.refused, JSON.stringify(aliasedRes.answer));
  assert.match(String(aliasedRes.answer.message), /dynamic filter/u);

  // Refusal twins for dynamic filter: Git range `[origin/main]`, glob graph `@chirpy/*...`, unknown pkg.
  for (const [label, filterExpr] of [
    ['git range filter', '...[origin/main]'],
    ['glob graph filter', '@chirpy/*...'],
    ['unknown package graph filter', '@chirpy/missing...'],
  ] as const) {
    const p = project(t, {
      'package.json': JSON.stringify({
        name: 'dyn-refusal',
        workspaces: ['packages/*'],
        scripts: { test: `turbo run test --filter=${filterExpr}` },
        devDependencies: { turbo: '2.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'packages/ui/package.json': JSON.stringify({
        name: '@chirpy/ui',
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '3.0.0' },
      }),
      'packages/ui/a.test.ts': '',
    });
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
    assert.match(String(res.answer.message), /dynamic filter/u, label);
  }

  // 4. Workspace root informational `echo` placeholder (anomalyco/opencode shape)
  const opencodeFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'opencode-shape',
      packageManager: 'bun@1.3.0',
      workspaces: ['packages/*'],
      scripts: { test: "echo 'do not run tests from root' && exit 1" },
    }),
    'bun.lock': '{}\n',
  };
  for (const name of ['ai', 'cli', 'core']) {
    opencodeFiles[`packages/${name}/package.json`] = JSON.stringify({
      name: `@oc/${name}`,
      scripts: { test: 'bun test --timeout 5000' },
    });
    opencodeFiles[`packages/${name}/index.test.ts`] = '';
  }
  const opencode = project(t, opencodeFiles);
  const ocRes = await opencode.init();
  assert.equal(ocRes.exit, EXIT.passed, JSON.stringify(ocRes.answer));
  assert.equal(opencode.stack().commands?.length, 3);

  // Refusal twins for echo placeholder: single-package repo, workspace with root tests, echo + custom runner.
  for (const [label, files] of [
    [
      'single-package echo placeholder stays refused',
      {
        'package.json': JSON.stringify({
          name: 'single-echo',
          scripts: { test: "echo 'no tests yet' && exit 1" },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'src/a.test.ts': '',
      },
    ],
    [
      'workspace echo placeholder with root test files stays refused',
      {
        'package.json': JSON.stringify({
          name: 'root-tests-echo',
          workspaces: ['packages/*'],
          scripts: { test: "echo 'do not run tests from root'" },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'src/root.test.ts': '',
        'packages/a/package.json': JSON.stringify({
          name: 'pkg-a',
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'packages/a/a.test.ts': '',
      },
    ],
    [
      'workspace echo chained with custom runner stays refused',
      {
        'package.json': JSON.stringify({
          name: 'echo-plus-cmd',
          workspaces: ['packages/*'],
          scripts: { test: 'echo starting && node scripts/custom.js' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'packages/a/package.json': JSON.stringify({
          name: 'pkg-a',
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '3.0.0' },
        }),
        'packages/a/a.test.ts': '',
      },
    ],
  ] as const) {
    const p = project(t, files);
    const res = await p.init();
    assert.equal(res.exit, EXIT.refused, label);
  }
});

test('V1.326: V1.307 refusal-line improvements cover c8-wrapped script hops (pa11y) and nested subproject chains (openteams)', async (t) => {
  // 1. pa11y shape: `test` includes `npm run test-coverage` (`c8 -- npm run test-unit`) where `test-unit` runs mocha
  const pa11y = project(t, {
    'package.json': JSON.stringify({
      name: 'pa11y-shape',
      scripts: {
        test: 'npm run lint && npm run test-coverage',
        lint: 'eslint .',
        'test-coverage': 'c8 -- npm run test-unit',
        'test-unit': 'mocha test/unit --timeout 5000',
      },
      devDependencies: { c8: '10.0.0', mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/unit/app.test.js': 'it("ok", () => {});\n',
  });
  const pa11yRes = await pa11y.init();
  assert.equal(pa11yRes.exit, EXIT.refused);
  const pa11yMsg = String(pa11yRes.answer.message);
  assert.match(
    pa11yMsg,
    /--test-command "npm run test-unit -- --reporter xunit --reporter-options output=\{reports\}\/mocha-test-unit\.xml" --test-reports "\{reports\}\/mocha-test-unit\.xml"/u,
  );
  const pa11yApplied = await pa11y.init(...extractCopyableFlags(pa11yMsg));
  assert.equal(pa11yApplied.exit, EXIT.passed, JSON.stringify(pa11yApplied.answer));

  // 2. openteams nested subproject chain shape: root wrapper + `frontend/package.json` with `vitest run && tsx ...`
  const openteamsChain = project(t, {
    'package.json': JSON.stringify({ name: 'openteams-root', private: true }),
    'frontend/package.json': JSON.stringify({
      name: 'frontend',
      scripts: { test: 'vitest run && tsx src/components/check.test.tsx' },
      devDependencies: { vitest: '3.0.0', tsx: '4.0.0' },
    }),
    'frontend/package-lock.json': NPM_LOCK_V3,
    'frontend/src/app.test.ts': 'export {};\n',
    'frontend/src/components/check.test.tsx': 'export {};\n',
  });
  const otRes = await openteamsChain.init();
  assert.equal(otRes.exit, EXIT.refused);
  const otMsg = String(otRes.answer.message);
  assert.match(
    otMsg,
    /--test-command "npx --no-install vitest run --reporter=junit --outputFile=\{reports\}\/vitest\.xml" --test-reports "\{reports\}\/vitest\.xml" --test-folder frontend/u,
  );
  const otApplied = await openteamsChain.init(...extractCopyableFlags(otMsg));
  assert.equal(otApplied.exit, EXIT.passed, JSON.stringify(otApplied.answer));

  // Refusal control: nested subproject running ONLY tsx (no recognized runner) stays without a fabricated line
  const openteamsOnlyTsx = project(t, {
    'package.json': JSON.stringify({ name: 'openteams-root', private: true }),
    'frontend/package.json': JSON.stringify({
      name: 'frontend',
      scripts: { test: 'tsx src/components/check.test.tsx' },
      devDependencies: { tsx: '4.0.0' },
    }),
    'frontend/package-lock.json': NPM_LOCK_V3,
    'frontend/src/components/check.test.tsx': 'export {};\n',
  });
  const otOnlyRes = await openteamsOnlyTsx.init();
  assert.equal(otOnlyRes.exit, EXIT.refused);
  assert.doesNotMatch(String(otOnlyRes.answer.message), /--test-command "(?!<command>)/u);
});
