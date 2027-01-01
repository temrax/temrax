import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { environmentSetupNotes } from '../src/presets/environment-notes.ts';
import {
  javascriptExternalNote,
  vitestBrowserConfigState,
  vitestHasTopLevelBrowser,
} from '../src/presets/javascript-project.ts';
import { commands as jsCommands } from '../src/presets/javascript.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const NPM_LOCK_V3 = JSON.stringify({ lockfileVersion: 3, packages: {} }) + '\n';
const PNPM_LOCK_V9 = "lockfileVersion: '9.0'\n";
const YARN_LOCK_V1 = '# yarn lockfile v1\n';

function makeCmd(tool: string, args: readonly string[], name = 'jest'): TestCommandConfig {
  return {
    name,
    tool,
    args: [...args],
    format: 'jest-json',
    reports: [{ files: '{reports}/jest.json' }],
  };
}

function tempRepo(t: TestContext, files: Files) {
  const shown: string[] = [];
  const { root, host, lines } = makeHost(t);
  const terminalHost = {
    ...host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => '',
    }),
  };
  const dir = join(root, 'project');
  mkdirSync(dir);
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(dir, files);

  return {
    dir,
    async runInit() {
      const exit = await run(['init', '--repository', dir], terminalHost);
      const answer = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
      const config =
        exit === EXIT.passed
          ? (JSON.parse(readFileSync(join(dir, 'temrax.config.json'), 'utf8')) as {
              evidence?: { stack?: { commands?: unknown[]; environment?: string[] } };
            })
          : null;
      return { exit, answer, shown: shown.join('\n'), config };
    },
  };
}

test('V1.167: Luxon shape prints one line naming TZ and LIMIT_JEST without values, and clean twin stays unchanged', async (t) => {
  const luxon = tempRepo(t, {
    'package.json': JSON.stringify({
      name: 'luxon-like',
      scripts: { test: 'jest --coverage' },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'jest.config.js': 'module.exports = {};\n',
    'scripts/test': 'TZ="America/New_York" LANG=en_US.utf8 npm run test\n',
    '.github/workflows/test.yml': [
      'name: Test',
      'on: [push]',
      'jobs:',
      '  build-and-test:',
      '    runs-on: ubuntu-latest',
      '    env:',
      '      LANG: en_US.utf8',
      '      LIMIT_JEST: yes',
      '      TZ: America/New_York',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: npm run test',
    ].join('\n'),
  });

  const { exit, shown, config } = await luxon.runInit();
  assert.equal(exit, EXIT.passed);
  assert.equal(config?.evidence?.stack?.environment, undefined);
  assert.match(shown, /does not take over: TZ, LIMIT_JEST\./u);
  assert.doesNotMatch(shown, /America\/New_York/u);
  assert.doesNotMatch(shown, /\byes\b/u);
  assert.doesNotMatch(shown, /\bLANG\b/u);

  const twin = tempRepo(t, {
    'package.json': JSON.stringify({
      name: 'clean-twin',
      scripts: { test: 'jest --coverage' },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'jest.config.js': 'module.exports = {};\n',
    '.github/workflows/test.yml': [
      'name: Test',
      'on: [push]',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: npm run test',
    ].join('\n'),
  });

  const twinRes = await twin.runInit();
  assert.equal(twinRes.exit, EXIT.passed);
  assert.equal(twinRes.config?.evidence?.stack?.environment, undefined);
  assert.doesNotMatch(twinRes.shown, /does not take over|withholds|Tracked environment|\.env/u);
});

test('V1.167: secrets, service blocks, and non-test workflows are excluded; NODE_OPTIONS gets withheld guidance', () => {
  const configured = [makeCmd('npm', ['--silent', 'run', 'test'])];
  const files: Files = {
    '.github/workflows/ci.yml': [
      'name: CI',
      'jobs:',
      '  test:',
      '    services:',
      '      oracle:',
      '        env:',
      '          TZ: Europe/Paris',
      '          ORACLE_PASSWORD: secret',
      '    container:',
      '      env:',
      '        TZ: Asia/Tokyo',
      '    env:',
      '      API_KEY: not-printed',
      '      STRIPE_SECRET: example-value',
      '      AUTH_TOKEN: placeholder',
      `      GENERIC_BEARER: ${'ghp'}${'_placeholder'}`,
      '      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
      '      DYNAMIC_VAR: ${{ github.sha }}',
      '      NODE_OPTIONS: "--max-old-space-size=4096"',
      '    steps:',
      '      - run: npm test',
    ].join('\n'),
    '.github/workflows/release.yml': [
      'name: Release',
      'jobs:',
      '  publish:',
      '    env:',
      '      TZ: Europe/Berlin',
      '    steps:',
      '      - run: npm test',
    ].join('\n'),
    '.gitlab-ci.yml': [
      'services:',
      '  - name: postgres:16',
      '    variables:',
      '      TZ: Pacific/Auckland',
      'test:',
      '  script:',
      '    - npm test',
    ].join('\n'),
    'CONTRIBUTING.md': [
      'Run tests locally:',
      '```sh',
      'CUSTOM_LOCALE=de_DE npm test',
      '```',
      'Prose mention of TZ=UTC without a fenced or backticked test command is ignored.',
    ].join('\n'),
  };

  const notes = environmentSetupNotes(configured, Object.keys(files), (p) => files[p] ?? null);
  const text = notes.join('\n');

  assert.match(text, /does not take over: CUSTOM_LOCALE\./u);
  assert.match(
    text,
    /set NODE_OPTIONS, which Temrax withholds from "evidence\.stack\.environment"/u,
  );
  assert.doesNotMatch(text, /\bTZ\b/u);
  assert.doesNotMatch(
    text,
    /API_KEY|STRIPE_SECRET|AUTH_TOKEN|GENERIC_BEARER|GITHUB_TOKEN|ORACLE_PASSWORD|DYNAMIC_VAR/u,
  );
  assert.doesNotMatch(text, /de_DE|max-old-space-size|Europe\/Paris|Asia\/Tokyo|ghp_/u);

  // Codex 2 edge cases: job-level `env:` placed AFTER `steps:` is collected; `uses:` step env
  // (e.g. `actions/checkout@v4` with TZ) never leaks into a subsequent `run: npm test` step.
  const jobEnvAfterSteps = environmentSetupNotes(configured, ['.github/workflows/ci.yml'], () =>
    ['jobs:', '  test:', '    steps:', '      - run: npm test', '    env:', '      TZ: UTC'].join(
      '\n',
    ),
  );
  assert.match(jobEnvAfterSteps.join('\n'), /does not take over: TZ\./u);

  const checkoutOnlyEnv = environmentSetupNotes(configured, ['.github/workflows/ci.yml'], () =>
    [
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        env:',
      '          TZ: UTC',
      '      - run: npm test',
    ].join('\n'),
  );
  assert.deepEqual(checkoutOnlyEnv, []);
});

test('V1.167: tracked .env* files are named from paths only and never read', () => {
  const configured = [makeCmd('npm', ['--silent', 'run', 'test'])];
  const readCalls: string[] = [];
  const read = (path: string) => {
    readCalls.push(path);
    if (/^\.env/iu.test(path.split('/').at(-1)!)) {
      throw new Error(`Must never read ${path}`);
    }
    if (path === 'package.json') {
      return JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '29.7.0' } });
    }
    return null;
  };

  const withEnvTest = environmentSetupNotes(
    configured,
    ['package.json', '.env.test', 'fixtures/.env.test', 'docker/.env'],
    read,
  );
  assert.equal(withEnvTest.length, 1);
  assert.match(
    withEnvTest[0]!,
    /Tracked environment file \(\.env\.test\) present; Temrax does not read \.env files\./u,
  );
  assert.equal(
    readCalls.some((p) => p.includes('.env')),
    false,
  );

  // `.env.example` alone without a dotenv dependency stays quiet.
  const exampleWithoutDotenv = environmentSetupNotes(
    configured,
    ['package.json', '.env.example'],
    read,
  );
  assert.deepEqual(exampleWithoutDotenv, []);

  // `.env.example` with a dotenv dependency is named without reading `.env.example`.
  const exampleWithDotenv = environmentSetupNotes(
    configured,
    ['package.json', '.env.example'],
    (path) => {
      if (path.includes('.env')) throw new Error(`Must never read ${path}`);
      if (path === 'package.json') {
        return JSON.stringify({ dependencies: { dotenv: '16.4.0' } });
      }
      return null;
    },
  );
  assert.equal(exampleWithDotenv.length, 1);
  assert.match(exampleWithDotenv[0]!, /Tracked environment file \(\.env\.example\) present/u);
});

test('V1.167: inline POSIX env note fires for npm/pnpm/Yarn 1 scripts and stays quiet for cross-env, Yarn 4, and bun', () => {
  const npmNotes = javascriptExternalNote(
    [makeCmd('npm', ['--silent', 'run', 'test'])],
    ['package.json', 'package-lock.json'],
    (p) =>
      p === 'package.json'
        ? JSON.stringify({ scripts: { test: 'TZ=UTC NODE_ENV=test jest' } })
        : null,
  );
  assert.ok(npmNotes);
  assert.match(
    npmNotes,
    /Test script "test" sets inline POSIX environment variables \(TZ, NODE_ENV\)/u,
  );
  assert.doesNotMatch(npmNotes, /UTC/u);

  const crossEnvNotes = javascriptExternalNote(
    [makeCmd('npm', ['--silent', 'run', 'test'])],
    ['package.json', 'package-lock.json'],
    (p) =>
      p === 'package.json' ? JSON.stringify({ scripts: { test: 'cross-env TZ=UTC jest' } }) : null,
  );
  assert.equal(crossEnvNotes, null);

  const yarn4Notes = javascriptExternalNote(
    [makeCmd('yarn', ['run', 'test'], 'vitest')],
    ['package.json', 'yarn.lock', '.yarnrc.yml'],
    (p) =>
      p === 'package.json' ? JSON.stringify({ scripts: { test: 'TZ=UTC vitest run' } }) : null,
  );
  assert.equal(yarn4Notes, null);

  const bunNotes = javascriptExternalNote(
    [makeCmd('bun', ['--silent', 'run', 'test'], 'bun')],
    ['package.json', 'bun.lock'],
    (p) => (p === 'package.json' ? JSON.stringify({ scripts: { test: 'TZ=UTC bun test' } }) : null),
  );
  assert.equal(bunNotes, null);
});

test('V1.167: wrapped run-all, pnpm-regex, and task runners refuse instead of silently dropping env prefixes', () => {
  const refusedCases: readonly [string, Files, RegExp][] = [
    [
      'cross-env before run-s',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'cross-env TZ=UTC run-s test:unit test:int',
            'test:unit': 'vitest run src/a',
            'test:int': 'vitest run src/b',
          },
          devDependencies: { vitest: '3.2.4' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      /environment values or a loader in front of a script runner/u,
    ],
    [
      'POSIX env before npm-run-all',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'TZ=UTC npm-run-all test:a test:b',
            'test:a': 'jest a',
            'test:b': 'jest b',
          },
          devDependencies: { jest: '29.7.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      /environment values or a loader in front of a script runner/u,
    ],
    [
      'POSIX env before pnpm script regex',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'TZ=UTC pnpm /^test:.*/',
            'test:a': 'vitest run a',
            'test:b': 'vitest run b',
          },
          devDependencies: { vitest: '3.2.4' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
      },
      /environment values or a loader in front of a script pattern/u,
    ],
    [
      'cross-env before turbo run test',
      {
        'package.json': JSON.stringify({
          workspaces: ['packages/*'],
          scripts: { test: 'cross-env TZ=UTC turbo run test' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'packages/a/package.json': JSON.stringify({
          name: '@org/a',
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '3.2.4' },
        }),
      },
      /environment values or a loader in front of "turbo"/u,
    ],
    [
      'cross-env before pnpm -r test',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'cross-env NODE_ENV=test pnpm -r test' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'packages/a/package.json': JSON.stringify({
          name: '@org/a',
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '3.2.4' },
        }),
      },
      /environment values or a loader in front of "pnpm"/u,
    ],
  ];

  for (const [label, files, pattern] of refusedCases) {
    const answer = jsCommands({ paths: Object.keys(files), read: (p) => files[p] ?? null });
    assert.equal(
      typeof answer,
      'string',
      `${label}: expected refusal, got ${JSON.stringify(answer)}`,
    );
    assert.match(answer as string, pattern, label);
  }

  // Matching valid counterpart: env moved into each called script passes and preserves PM run.
  const validFiles: Files = {
    'package.json': JSON.stringify({
      scripts: {
        test: 'run-s test:unit test:int',
        'test:unit': 'cross-env TZ=UTC vitest run src/a',
        'test:int': 'cross-env TZ=UTC vitest run src/b',
      },
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  };
  const validAnswer = jsCommands({
    paths: Object.keys(validFiles),
    read: (p) => validFiles[p] ?? null,
  });
  assert.notEqual(typeof validAnswer, 'string', `valid twin failed: ${String(validAnswer)}`);
  assert.equal((validAnswer as Exclude<typeof validAnswer, string>).commands.length, 2);
});

test('ollama shape: mode-gated Vitest browser config runs unit tests and names browser script, while unconditional or browser-mode-only refuses', () => {
  const ollamaConfig = `
import { defineConfig, configDefaults } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
export default defineConfig((configEnv) => ({
  test: {
    environment: 'jsdom',
    ...(configEnv.mode === 'browser'
      ? {
          browser: { enabled: true, provider: playwright(), headless: true },
          include: ['**/*.browser.test.tsx'],
        }
      : {
          exclude: [...configDefaults.exclude, '**/*.browser.test.tsx'],
        }),
  },
}));
`;

  assert.deepEqual(vitestBrowserConfigState(ollamaConfig), {
    unconditional: false,
    gatedModes: ['browser'],
  });
  assert.equal(vitestHasTopLevelBrowser(ollamaConfig, []), false);
  assert.equal(vitestHasTopLevelBrowser(ollamaConfig, ['--mode', 'browser']), true);
  assert.equal(vitestHasTopLevelBrowser(ollamaConfig, ['--mode=browser']), true);

  // Also verify `&&` spread, `if (mode === 'browser')`, and `browser: { enabled: mode === 'browser' }` gates.
  assert.deepEqual(
    vitestBrowserConfigState(
      `export default defineConfig(({ mode }) => ({ test: { ...(mode === 'browser' && { browser: { enabled: true } }) } }));`,
    ),
    { unconditional: false, gatedModes: ['browser'] },
  );
  assert.deepEqual(
    vitestBrowserConfigState(
      `export default defineConfig(({ mode }) => { if (mode === 'browser') { return { test: { browser: { enabled: true } } }; } return { test: {} }; });`,
    ),
    { unconditional: false, gatedModes: ['browser'] },
  );
  assert.deepEqual(
    vitestBrowserConfigState(
      `export default defineConfig(({ mode }) => ({ test: { browser: { enabled: mode === 'browser', provider: playwright() } } }));`,
    ),
    { unconditional: false, gatedModes: ['browser'] },
  );
  // Codex 2 edge case: tight `{browser:` with no space after `{` is still recognized as mode-gated.
  assert.deepEqual(
    vitestBrowserConfigState(
      `export default defineConfig(({ mode }) => ({ test: { ...(mode === 'browser' ? {browser: { enabled: true }} : {}) } }));`,
    ),
    { unconditional: false, gatedModes: ['browser'] },
  );

  // Valid ollama shape: runs unit `test`, skips `test:browser` and `test:ui` into `notRun`.
  const ollamaFiles: Files = {
    'package.json': JSON.stringify({
      name: 'app',
      scripts: {
        test: 'vitest',
        'test:browser': 'vitest run --mode browser',
        'test:ui': 'vitest --ui',
        'test:coverage': 'vitest --coverage',
      },
      devDependencies: { vitest: '3.2.4', '@vitest/browser-playwright': '3.2.4' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': ollamaConfig,
    'src/App.test.tsx': 'test("ok", () => {});\n',
  };
  const ollamaAns = jsCommands({
    paths: Object.keys(ollamaFiles),
    read: (p) => ollamaFiles[p] ?? null,
  });
  assert.notEqual(typeof ollamaAns, 'string', String(ollamaAns));
  const ok = ollamaAns as Exclude<typeof ollamaAns, string>;
  assert.equal(ok.commands.length, 2);
  assert.equal(ok.commands[1]!.args![1], 'test:coverage');
  assert.equal(ok.commands[0]!.tool, 'npm');
  assert.deepEqual(ok.commands[0]!.args, [
    'run',
    'test',
    '--',
    '--run',
    '--reporter=junit',
    '--outputFile={reports}/vitest.xml',
  ]);
  assert.ok(
    ok.notRun?.some((n) => n.reason.includes('"test:browser"')),
    `expected test:browser in notRun: ${JSON.stringify(ok.notRun)}`,
  );
  assert.ok(
    ok.notRun?.some((n) => n.reason.includes('"test:ui"')),
    `expected test:ui in notRun: ${JSON.stringify(ok.notRun)}`,
  );

  // Non-`test:browser` script name passing `--mode browser` is also kept out of commands and named in `notRun`.
  const renamedBrowserFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:web': 'vitest run --mode browser' },
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': ollamaConfig,
  };
  const renamedAns = jsCommands({
    paths: Object.keys(renamedBrowserFiles),
    read: (p) => renamedBrowserFiles[p] ?? null,
  }) as Exclude<typeof ollamaAns, string>;
  assert.equal(renamedAns.commands.length, 1);
  assert.ok(renamedAns.notRun?.some((n) => n.reason.includes('"test:web"')));

  // Mode-gated config with NO browser script still names the browser mode in `notRun`.
  const noBrowserScriptFiles: Files = {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': ollamaConfig,
  };
  const noScriptAns = jsCommands({
    paths: Object.keys(noBrowserScriptFiles),
    read: (p) => noBrowserScriptFiles[p] ?? null,
  }) as Exclude<typeof ollamaAns, string>;
  assert.equal(noScriptAns.commands.length, 1);
  assert.ok(
    noScriptAns.notRun?.some(
      (n) => n.file === 'vitest.config.ts' && n.reason.includes('mode "browser"'),
    ),
  );

  // Refusal counterparts: browser-mode-only script, unconditional config, negated gate, and default-mode gate.
  const browserOnlyRefusal = jsCommands({
    paths: ['package.json', 'package-lock.json', 'vitest.config.ts'],
    read: (p) =>
      p === 'package.json'
        ? JSON.stringify({
            scripts: { test: 'vitest run --mode browser' },
            devDependencies: { vitest: '3.2.4' },
          })
        : p === 'package-lock.json'
          ? NPM_LOCK_V3
          : ollamaConfig,
  });
  assert.equal(typeof browserOnlyRefusal, 'string');
  assert.match(browserOnlyRefusal as string, /enables browser tests/u);
  assert.match(
    browserOnlyRefusal as string,
    /If all tests run in a browser and the browser is installed on this machine, omit --project, keep any --mode or --config flags from your test script, and add --test-environment PLAYWRIGHT_BROWSERS_PATH\./u,
  );

  for (const [label, cfg] of [
    [
      'unconditional browser',
      `export default { test: { browser: { enabled: true, provider: playwright() } } };`,
    ],
    [
      'negated mode condition',
      `export default defineConfig(({ mode }) => ({ test: { ...(mode !== 'unit' ? { browser: { enabled: true } } : {}) } }));`,
    ],
    [
      'default test mode condition',
      `export default defineConfig(({ mode }) => ({ test: { ...(mode === 'test' ? { browser: { enabled: true } } : {}) } }));`,
    ],
    [
      'compound OR condition ending in browser mode (Codex 2)',
      `export default defineConfig(({ mode }) => ({ test: { ...(mode === 'test' || mode === 'browser' ? { browser: { enabled: true, provider: playwright() } } : {}) } }));`,
    ],
    [
      'compound OR condition starting with browser mode (Codex 2)',
      `export default defineConfig(({ mode }) => ({ test: { ...(mode === 'browser' || mode === 'test' ? { browser: { enabled: true, provider: playwright() } } : {}) } }));`,
    ],
  ] as const) {
    assert.equal(
      vitestBrowserConfigState(cfg).unconditional,
      true,
      `${label}: must be unconditional`,
    );
    const refused = jsCommands({
      paths: ['package.json', 'package-lock.json', 'vitest.config.ts'],
      read: (p) =>
        p === 'package.json'
          ? JSON.stringify({
              scripts: { test: 'vitest run' },
              devDependencies: { vitest: '3.2.4' },
            })
          : p === 'package-lock.json'
            ? NPM_LOCK_V3
            : cfg,
    });
    assert.equal(typeof refused, 'string', `${label}: must refuse`);
    assert.match(refused as string, /enables browser tests/u, label);
  }
});

test('react-native shape: non-test-named launcher script and nested Jest config are named in notRun; clean twin and active --config stay quiet', () => {
  const rnFiles: Files = {
    'package.json': JSON.stringify({
      name: 'rn-like',
      workspaces: ['packages/*', 'private/*'],
      scripts: {
        test: 'jest',
        fantom: './scripts/fantom.sh',
        'format-cpp': './scripts/format.sh',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'yarn.lock': YARN_LOCK_V1,
    'jest.config.js': 'module.exports = {};\n',
    'scripts/fantom.sh':
      '#!/bin/bash\nyarn jest --config private/react-native-fantom/config/jest.config.js\n',
    'scripts/format.sh': '#!/bin/bash\nclang-format --check src/\n',
    'packages/core/package.json': JSON.stringify({ name: '@rn/core' }),
    'private/react-native-fantom/package.json': JSON.stringify({ name: '@rn/fantom' }),
    'private/react-native-fantom/config/jest.config.js': 'module.exports = {};\n',
  };

  const rnAns = jsCommands({ paths: Object.keys(rnFiles), read: (p) => rnFiles[p] ?? null });
  assert.notEqual(typeof rnAns, 'string', String(rnAns));
  const ok = rnAns as Exclude<typeof rnAns, string>;
  assert.equal(ok.commands.length, 1);
  assert.ok(
    ok.notRun?.some((n) => n.file === 'package.json' && n.reason.includes('"fantom"')),
    `expected "fantom" in notRun: ${JSON.stringify(ok.notRun)}`,
  );
  assert.ok(
    ok.notRun?.some(
      (n) =>
        n.file === 'private/react-native-fantom/config/jest.config.js' &&
        n.reason.includes('separate Jest configuration'),
    ),
    `expected nested jest.config.js in notRun: ${JSON.stringify(ok.notRun)}`,
  );
  assert.equal(
    ok.notRun?.some((n) => n.reason.includes('"format-cpp"')),
    false,
    'non-test utility script must not appear in notRun',
  );

  // Active `--config` pointing to a nested config must NOT be falsely reported as unrun.
  const activeCfgFiles: Files = {
    'package.json': JSON.stringify({
      name: 'active-cfg',
      workspaces: ['server'],
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'server/package.json': JSON.stringify({
      name: 'server',
      scripts: { test: 'vitest run --config test/vitest.config.mjs' },
      devDependencies: { vitest: '3.2.4' },
    }),
    'server/test/vitest.config.mjs': 'export default {};\n',
  };
  const activeAns = jsCommands({
    paths: Object.keys(activeCfgFiles),
    read: (p) => activeCfgFiles[p] ?? null,
  }) as Exclude<typeof rnAns, string>;
  assert.equal(
    activeAns.notRun?.some((n) => n.file === 'server/test/vitest.config.mjs') ?? false,
    false,
    `active --config should not be in notRun: ${JSON.stringify(activeAns.notRun)}`,
  );

  // Clean twin without extra launcher scripts or nested configs has zero `notRun`.
  const cleanFiles: Files = {
    'package.json': JSON.stringify({
      name: 'clean-rn',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'yarn.lock': YARN_LOCK_V1,
    'jest.config.js': 'module.exports = {};\n',
  };
  const cleanAns = jsCommands({
    paths: Object.keys(cleanFiles),
    read: (p) => cleanFiles[p] ?? null,
  }) as Exclude<typeof rnAns, string>;
  assert.equal(cleanAns.commands.length, 1);
  assert.equal(cleanAns.notRun, undefined);
});
