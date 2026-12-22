// `temrax init` for JavaScript and TypeScript (`docs/technologies/javascript.md`): Jest, Yarn,
// Bun, workspaces, Jest alongside Playwright, early refusals for unsupported setups, and byte-for-
// byte preservation of existing npm, pnpm and Python configurations.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { command, commitAll, runOnce, type Files, type ToolPlan } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    read,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    untouched: () =>
      ['temrax.config.json', 'AGENTS.md', 'CLAUDE.md', '.claude'].every(
        (name) => !existsSync(join(folder, name)),
      ),
  };
}

const before = (stack: string) => `{
  "schemaVersion": 7,
  "operation": {
    "mode": "single-user"
  },
  "evidence": {
    "verify": {
      "effectLevel": "required"
    }${stack}
  },
  "mergeGovernance": {
    "gate": {
      "effectLevel": "required"
    }
  }
}
`;
const NODE_BEFORE = before('');
const PYTHON_BEFORE = before(',\n    "stack": {\n      "adapter": "python"\n    }');

const NPM_LOCK_V3 = JSON.stringify({ lockfileVersion: 3, packages: {} });
const PNPM_LOCK_V9 = "lockfileVersion: '9.0'\n";
const YARN_CLASSIC_LOCK = '# yarn lockfile v1\n';
const YARN_BERRY_LOCK = '__metadata:\n  version: 10\n';

test('supported npm, pnpm and Python projects keep their exact version 7 configuration byte for byte', async (t) => {
  const rows: readonly [string, Files, string, string][] = [
    [
      'npm with node --test patterns',
      {
        'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
        'package-lock.json': NPM_LOCK_V3,
        'test/sum.test.js': '',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'npm with plain node --test (V1.41)',
      {
        'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
        'package-lock.json': NPM_LOCK_V3,
        'test/sum.test.js': '',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'npm with Vitest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'src/sum.test.ts': '',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'pnpm with Vitest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'src/sum.test.ts': '',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'npm with Playwright',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'playwright test' },
          devDependencies: { '@playwright/test': '1.66.1' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'playwright.config.ts': 'export default {};\n',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'npm with Vitest and Playwright',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'playwright.config.ts': 'export default {};\n',
      },
      NODE_BEFORE,
      'node',
    ],
    [
      'Python with pytest',
      { 'pyproject.toml': '[project]\nname = "toy"\n', 'tests/test_sum.py': '' },
      PYTHON_BEFORE,
      'python',
    ],
  ];
  for (const [label, files, expectedConfig, expectedStack] of rows) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, expectedStack, label);
    assert.equal(world.read(), expectedConfig, label);
  }
});

test('init configures Jest with npm, Yarn Classic, Yarn Berry node-modules and workspaces', async (t) => {
  const expectedJest = {
    name: 'jest',
    tool: 'npx',
    args: [
      '--no-install',
      'jest',
      '--ci',
      '--no-cache',
      '--no-watchman',
      '--json',
      '--outputFile={reports}/jest.json',
    ],
    format: 'jest-json',
    reports: [{ files: '{reports}/jest.json' }],
  };

  for (const [label, files] of [
    [
      'npm + Jest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
    [
      'Yarn Classic + Jest workspace with root config',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'jest' },
          devDependencies: { jest: '30.5.2' },
        }),
        'yarn.lock': YARN_CLASSIC_LOCK,
        'jest.config.cjs': 'module.exports = { projects: ["<rootDir>/packages/*"] };\n',
        'packages/billing/package.json': '{"name":"@sample/billing"}',
        'packages/tax/package.json': '{"name":"@sample/tax"}',
      },
    ],
    [
      'Yarn Berry with nodeLinker: node-modules + Jest',
      {
        'package.json': JSON.stringify({
          private: true,
          packageManager: 'yarn@4.19.0',
          workspaces: ['packages/*'],
          devDependencies: { jest: '30.5.2' },
        }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.yarnrc.yml': 'nodeLinker: node-modules\n',
        'jest.config.cjs': 'module.exports = {};\n',
        'packages/billing/package.json': '{"name":"@sample/billing"}',
      },
    ],
  ] as const) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    assert.deepEqual(world.stack(), { adapter: 'command', commands: [expectedJest] }, label);
  }

  // Workspace without root jest.config passes --projects for declaring members.
  const memberOnly = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: { packages: ['packages/*'] },
      devDependencies: { jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'packages/billing/package.json': '{"name":"@sample/billing"}',
    'packages/billing/jest.config.cjs': 'module.exports = {};\n',
    'packages/tax/package.json': '{"name":"@sample/tax"}',
    'packages/tax/jest.config.cjs': 'module.exports = {};\n',
    'packages/shared/package.json': '{"name":"@sample/shared"}',
  });
  const { exit, answer } = await memberOnly.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(memberOnly.stack().commands![0]!.args, [
    ...expectedJest.args,
    '--projects',
    'packages/billing',
    'packages/tax',
  ]);
});

test('init configures Yarn with Vitest or node --test, and Jest alongside Playwright', async (t) => {
  const yarnVitest = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
  });
  assert.equal((await yarnVitest.init()).exit, EXIT.passed);
  assert.deepEqual(yarnVitest.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'javascript',
        tool: 'npx',
        args: [
          '--no-install',
          'vitest',
          'run',
          '--reporter=junit',
          '--outputFile={reports}/vitest.xml',
        ],
        format: 'junit-xml',
        reports: [{ files: '{reports}/vitest.xml' }],
      },
    ],
  });

  const jestAndPlaywright = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest', 'test:e2e': 'playwright test' },
      devDependencies: { jest: '30.5.2', '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'jest.config.cjs': 'module.exports = {};\n',
    'playwright.config.ts': 'export default {};\n',
  });
  const { exit, answer } = await jestAndPlaywright.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(jestAndPlaywright.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'jest',
        tool: 'npx',
        args: [
          '--no-install',
          'jest',
          '--ci',
          '--no-cache',
          '--no-watchman',
          '--json',
          '--outputFile={reports}/jest.json',
        ],
        format: 'jest-json',
        reports: [{ files: '{reports}/jest.json' }],
      },
      {
        name: 'playwright',
        tool: 'npx',
        args: [
          '--no-install',
          'playwright',
          'test',
          '--reporter=junit',
          '--retries=0',
          '--forbid-only',
          '--update-snapshots=none',
          '--output={reports}/playwright',
        ],
        format: 'junit-xml',
        reports: 'stdout',
      },
    ],
    environment: ['PLAYWRIGHT_BROWSERS_PATH'],
  });

  // Workspace member Playwright config alongside root Jest.
  const memberPw = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*', 'packages/*'],
      devDependencies: { jest: '30.5.2', '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'jest.config.cjs': 'module.exports = {};\n',
    'apps/web/package.json': '{"name":"@sample/web"}',
    'apps/web/playwright.config.ts': 'export default {};\n',
    'packages/tax/package.json': '{"name":"@sample/tax"}',
  });
  assert.equal((await memberPw.init()).exit, EXIT.passed);
  assert.ok(
    memberPw.stack().commands![1]!.args!.includes('--config=apps/web/playwright.config.ts'),
  );
});

test('init configures Bun test projects and Bun as package manager for Jest', async (t) => {
  const expectedBun = {
    name: 'bun',
    tool: 'bun',
    args: ['test', '--reporter=junit', '--reporter-outfile={reports}/bun.xml'],
    format: 'junit-xml',
    reports: [{ files: '{reports}/bun.xml' }],
  };

  for (const [label, files] of [
    [
      'Bun workspace with bun.lock and test script',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'bun test' },
        }),
        'bun.lock': '{ "lockfileVersion": 2 }\n',
        'packages/tax/package.json': '{"name":"@sample/tax"}',
        'packages/tax/src/vat.test.ts': '',
      },
    ],
    [
      'Bun with binary bun.lockb and test files without scripts.test',
      {
        'package.json': JSON.stringify({ name: 'bun-app' }),
        'bun.lockb': 'binary-placeholder',
        'src/app.test.ts': '',
      },
    ],
  ] as const) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.deepEqual(world.stack(), { adapter: 'command', commands: [expectedBun] }, label);
  }

  // Bun as package manager running Jest.
  const bunJest = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'bun.lock': '{ "lockfileVersion": 2 }\n',
  });
  assert.equal((await bunJest.init()).exit, EXIT.passed);
  assert.equal(bunJest.stack().commands![0]!.name, 'jest');
  assert.equal(bunJest.stack().commands![0]!.format, 'jest-json');
});

test('init refuses unsupported Yarn linkers, conflicting files, bunfig junit and other runners early', async (t) => {
  const rows: readonly [string, Files, string, RegExp][] = [
    [
      'Yarn Berry Plug n Play file',
      {
        'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.pnp.cjs': '',
      },
      'stack_unsupported',
      /Plug'n'Play/u,
    ],
    [
      'Yarn Berry without .yarnrc.yml (defaults to PnP)',
      {
        'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
        'yarn.lock': YARN_BERRY_LOCK,
      },
      'stack_unsupported',
      /Plug'n'Play/u,
    ],
    [
      'Yarn Berry with nodeLinker: pnp',
      {
        'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.yarnrc.yml': 'nodeLinker: pnp\n',
      },
      'stack_unsupported',
      /nodeLinker "pnp"/u,
    ],
    [
      'Yarn Berry with nodeLinker: pnpm',
      {
        'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.yarnrc.yml': 'nodeLinker: pnpm\n',
      },
      'stack_unsupported',
      /nodeLinker "pnpm"/u,
    ],
    [
      'competing root lockfiles',
      {
        'package.json': JSON.stringify({ devDependencies: { jest: '30.5.2' } }),
        'yarn.lock': YARN_CLASSIC_LOCK,
        'package-lock.json': NPM_LOCK_V3,
      },
      'stack_unsupported',
      /Competing lockfiles/u,
    ],
    [
      'bunfig.toml overriding JUnit output',
      {
        'package.json': JSON.stringify({ scripts: { test: 'bun test' } }),
        'bun.lock': '{ "lockfileVersion": 2 }\n',
        'bunfig.toml': '[test.reporter]\njunit = "./junit.xml"\n',
      },
      'stack_unsupported',
      /bunfig\.toml.*junit/u,
    ],
    [
      'unsupported Mocha runner',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'stack_unsupported',
      /no preset for mocha/u,
    ],
    [
      'unrecognized test script',
      {
        'package.json': JSON.stringify({ scripts: { test: 'custom-runner --all' } }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'stack_unsupported',
      /does not know the test script/u,
    ],
    [
      'task runner with no workspace members',
      {
        'package.json': JSON.stringify({ scripts: { test: 'turbo run test' } }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'stack_unsupported',
      /Task runner "turbo".*matched no workspace member/u,
    ],
    [
      'Deno project not confused with Node or Bun',
      {
        'package.json': JSON.stringify({ name: 'helper' }),
        'deno.json': '{ "tasks": { "test": "deno test" } }\n',
      },
      'stack_unsupported',
      /Deno/u,
    ],
    [
      'Yarn project with no tests',
      {
        'package.json': JSON.stringify({ name: 'empty-yarn' }),
        'yarn.lock': YARN_CLASSIC_LOCK,
      },
      'stack_unknown',
      /but no test/u,
    ],
  ];

  for (const [label, files, refusal, pattern] of rows) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.refusal, refusal, label);
    assert.match(answer.message, pattern, label);
    assert.ok(world.untouched(), label);
  }
});

test('init handles mixed repositories without confusing helper package.json files', async (t) => {
  const mixed = project(t, {
    'backend/pyproject.toml': '[project]\nname = "api"\n',
    'backend/tests/test_api.py': '',
    'frontend/package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'frontend/yarn.lock': YARN_CLASSIC_LOCK,
  });
  const { exit, answer } = await mixed.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(
    mixed.stack().commands!.map(({ name, cwd, format }) => [name, cwd, format]),
    [
      ['jest', 'frontend', 'jest-json'],
      ['python', 'backend', 'junit-xml'],
    ],
  );

  // Point 13: discovered JS/TS tests without a runner or script must be refused in a mixed repo.
  for (const [label, frontendFiles, pattern] of [
    [
      'test files with no scripts.test',
      {
        'frontend/package.json': JSON.stringify({ name: 'web' }),
        'frontend/src/math.test.ts': '',
      },
      /src\/math\.test\.ts/u,
    ],
    [
      'workspace member test script without root runner',
      {
        'frontend/package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
        'frontend/packages/ui/package.json': JSON.stringify({
          name: '@web/ui',
          scripts: { test: 'tsx --test' },
        }),
      },
      /packages\/ui\/package\.json/u,
    ],
    [
      'workspace member test script unrecognized while root runs Jest',
      {
        'frontend/package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { jest: '30.5.2' },
        }),
        'frontend/jest.config.cjs': 'module.exports = {};\n',
        'frontend/packages/cli/package.json': JSON.stringify({
          name: '@web/cli',
          scripts: { test: 'tsx --test' },
        }),
      },
      /packages\/cli\/package\.json/u,
    ],
    [
      'nested non-workspace package with tests outside workspaces',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'frontend/e2e/package.json': JSON.stringify({
          name: 'e2e',
          devDependencies: { '@playwright/test': '1.66.1' },
        }),
      },
      /nested JavaScript project.*e2e/u,
    ],
    [
      'shell-chained root test script with || operator',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'jest || node --test' },
          devDependencies: { jest: '30.5.2' },
        }),
      },
      /shell syntax/u,
    ],
    [
      'root test script mismatched with declared runner',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'tsx --test' },
          devDependencies: { jest: '30.5.2' },
        }),
      },
      /does not match the detected test runner/u,
    ],
    [
      'unsupported uvu runner',
      {
        'frontend/package.json': JSON.stringify({ devDependencies: { uvu: '0.5.6' } }),
      },
      /no preset for uvu/u,
    ],
    [
      'nested deno.json inside JavaScript folder',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'frontend/tools/deno.json': '{ "tasks": { "test": "deno test" } }\n',
      },
      /tools\/deno\.json/u,
    ],
  ] as const) {
    const blocked = project(t, {
      'backend/pyproject.toml': '[project]\nname = "api"\n',
      'backend/tests/test_api.py': '',
      ...frontendFiles,
    });
    const res = await blocked.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), /JavaScript in "frontend"/u, label);
    assert.match(String(res.answer.message), pattern, label);
  }
});

test('real Bun and Playwright JUnit reports yield the expected verdicts', async (t) => {
  const fixturesDir = join(import.meta.dirname, 'fixtures', 'reports', 'javascript');
  const fixtureBytes = (name: string) => readFileSync(join(fixturesDir, name));
  const fixtureText = (name: string) => readFileSync(join(fixturesDir, name), 'utf8');
  const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
  const rows: readonly [
    string,
    { passed: number; failed: number; skipped: number; flaky: number },
  ][] = [
    ['bun-green.xml', { passed: 5, failed: 0, skipped: 0, flaky: 0 }],
    ['bun-red.xml', { passed: 4, failed: 1, skipped: 0, flaky: 0 }],
    ['bun-compile-error-syntax.xml', { passed: 0, failed: 2, skipped: 0, flaky: 0 }],
    ['bun-compile-error-import.xml', { passed: 3, failed: 1, skipped: 0, flaky: 0 }],
    ['bun-all-skipped.xml', { passed: 0, failed: 0, skipped: 3, flaky: 0 }],
    ['bun-mixed-skipped.xml', { passed: 5, failed: 0, skipped: 2, flaky: 0 }],
    ['bun-retry-flaky.xml', { passed: 5, failed: 0, skipped: 0, flaky: 1 }],
    ['bun-retry-red.xml', { passed: 3, failed: 1, skipped: 0, flaky: 0 }],
    ['playwright-green.xml', { passed: 2, failed: 0, skipped: 0, flaky: 0 }],
    ['playwright-red.xml', { passed: 1, failed: 1, skipped: 0, flaky: 0 }],
    ['playwright-skipped.xml', { passed: 0, failed: 0, skipped: 2, flaky: 0 }],
  ];
  for (const [file, expected] of rows) {
    const cases = junitXml(fixtureBytes(file));
    assert.deepEqual(
      {
        passed: cases.filter((entry) => entry.outcome === 'passed').length,
        failed: cases.filter((entry) => entry.outcome === 'failed').length,
        skipped: cases.filter((entry) => entry.outcome === 'skipped').length,
        flaky: cases.filter((entry) => entry.flaky === true).length,
      },
      expected,
      file,
    );
  }
  const bunCommand = command({
    name: 'bun',
    format: 'junit-xml',
    reports: [{ files: '{reports}/bun.xml' }],
  });
  assert.deepEqual(
    (
      await runOnce(
        t,
        bunCommand,
        plan({ write: { '{reports}/bun.xml': fixtureText('bun-green.xml') } }),
      )
    ).evidence,
    { total: 5, passed: 5, failed: 0, skipped: 0 },
  );
  assert.equal(
    (
      await runOnce(
        t,
        bunCommand,
        plan({ write: { '{reports}/bun.xml': fixtureText('bun-all-skipped.xml') } }),
      )
    ).evidence,
    'tool_failed',
  );
  const pwCommand = command({ name: 'playwright', format: 'junit-xml', reports: 'stdout' });
  assert.deepEqual(
    (await runOnce(t, pwCommand, plan({ print: fixtureText('playwright-green.xml') }))).evidence,
    { total: 2, passed: 2, failed: 0, skipped: 0 },
  );
  assert.equal(
    (await runOnce(t, pwCommand, plan({ print: fixtureText('playwright-skipped.xml') }))).evidence,
    'tool_failed',
  );
});

test('init preserves script words, drops harmless interactive flags, and refuses conflicting gates', async (t) => {
  const cases: readonly [string, Files, string, readonly string[]][] = [
    [
      'jest --config',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'jest --config ci/jest.unit.js' },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'jest',
      ['--config', 'ci/jest.unit.js'],
    ],
    [
      'jest --selectProjects with harmless --watch and --reporters dropped',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'jest --selectProjects unit --watch --reporters default' },
          devDependencies: { jest: '30.5.2' },
        }),
        'yarn.lock': YARN_CLASSIC_LOCK,
      },
      'jest',
      ['--selectProjects', 'unit'],
    ],
    [
      'vitest run --config keeps words and leaves standard node adapter',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run --config vitest.unit.config.ts' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'javascript',
      ['--config', 'vitest.unit.config.ts'],
    ],
    [
      'playwright test --config keeps words and leaves standard node adapter',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'playwright test --config e2e/pw.config.ts' },
          devDependencies: { '@playwright/test': '1.66.1' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'playwright',
      ['--config', 'e2e/pw.config.ts'],
    ],
    [
      'bun test with folder and timeout flags',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'bun test tests/unit --timeout 5000' },
        }),
        'bun.lock': '{ "lockfileVersion": 2 }\n',
      },
      'bun',
      ['tests/unit', '--timeout', '5000'],
    ],
  ];

  for (const [label, files, expectedName, expectedWords] of cases) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    const [cmd] = world.stack().commands!;
    assert.equal(cmd!.name, expectedName, label);
    for (const word of expectedWords) assert.ok(cmd!.args!.includes(word), `${label}: ${word}`);
    assert.ok(!cmd!.args!.includes('--watch'), label);
    assert.ok(!cmd!.args!.includes('--reporters'), label);
  }

  // Conflicting gate words (coverage thresholds, snapshot updates) are refused rather than dropped.
  for (const [label, script] of [
    ['jest --coverageThreshold', 'jest --coverage --coverageThreshold={"global":{"lines":80}}'],
    ['vitest --coverage.thresholds', 'vitest run --coverage --coverage.thresholds.lines=80'],
    ['playwright --update-snapshots=all', 'playwright test --update-snapshots=all'],
  ] as const) {
    const world = project(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { jest: '30.5.2', vitest: '4.0.0', '@playwright/test': '1.66.1' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.refusal, 'stack_unsupported', label);
    assert.ok(world.untouched(), label);
  }
});

test('init covers member Playwright and Vitest configs, unique long names, and refuses silent gaps', async (t) => {
  // Case 2: Playwright at root AND in a workspace member both get commands.
  const rootAndMemberPw = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*'],
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'playwright.config.ts': 'export default {};\n',
    'apps/web/package.json': JSON.stringify({
      name: '@sample/web',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'apps/web/playwright.config.ts': 'export default {};\n',
  });
  assert.equal((await rootAndMemberPw.init()).exit, EXIT.passed);
  const pwCommands = rootAndMemberPw.stack().commands!;
  assert.equal(pwCommands.length, 2);
  assert.equal(pwCommands[0]!.name, 'playwright');
  assert.equal(pwCommands[1]!.name, 'playwright-apps-web');
  assert.ok(pwCommands[1]!.args!.includes('--config=apps/web/playwright.config.ts'));
  assert.notEqual(
    pwCommands[0]!.args!.find((arg) => arg.startsWith('--output=')),
    pwCommands[1]!.args!.find((arg) => arg.startsWith('--output=')),
  );

  // Case 3: Vitest only in workspace members (Yarn & Bun) emits one command per member config.
  for (const [label, lock] of [
    ['Yarn', { 'yarn.lock': YARN_CLASSIC_LOCK }],
    ['Bun', { 'bun.lock': '{ "lockfileVersion": 2 }\n' }],
  ] as const) {
    const memberVitest = project(t, {
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/*'],
        devDependencies: { vitest: '4.0.0' },
      }),
      ...lock,
      'packages/a/package.json': '{"name":"@sample/a","scripts":{"test":"vitest run"}}',
      'packages/a/vitest.config.ts': 'export default {};\n',
      'packages/b/package.json': '{"name":"@sample/b","scripts":{"test":"vitest run"}}',
      'packages/b/vitest.config.ts': 'export default {};\n',
    });
    const res = await memberVitest.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    const cmds = memberVitest.stack().commands!;
    assert.equal(cmds.length, 2, label);
    assert.deepEqual(
      cmds.map((entry) => entry.name),
      ['vitest-packages-a', 'vitest-packages-b'],
      label,
    );
    assert.ok(cmds[0]!.args!.includes('--root') && cmds[0]!.args!.includes('packages/a'), label);
    assert.ok(
      cmds[0]!.args!.includes('--config') && cmds[0]!.args!.includes('vitest.config.ts'),
      label,
    );
    assert.ok(cmds[1]!.args!.includes('--root') && cmds[1]!.args!.includes('packages/b'), label);
  }

  // Case 4: Jest at root and in member passes when root declares projects, refuses when not.
  const jestRootNoProjects = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'jest.config.cjs': 'module.exports = { testEnvironment: "node" };\n',
    'packages/a/package.json': '{"name":"@sample/a"}',
    'packages/a/jest.config.cjs': 'module.exports = {};\n',
  });
  const jestNoProjRes = await jestRootNoProjects.init();
  assert.equal(jestNoProjRes.exit, EXIT.refused);
  assert.equal(jestNoProjRes.answer.refusal, 'stack_unsupported');
  assert.match(String(jestNoProjRes.answer.message), /packages\/a\/jest\.config\.cjs/u);

  const jestRootWithProjects = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'jest.config.cjs': 'module.exports = { projects: ["<rootDir>/packages/*"] };\n',
    'packages/a/package.json': '{"name":"@sample/a"}',
    'packages/a/jest.config.cjs': 'module.exports = {};\n',
  });
  assert.equal((await jestRootWithProjects.init()).exit, EXIT.passed);

  // Case 5: Tests in workspace member with neither script nor runner while another member has Jest.
  const uncoveredMember = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'packages/a/package.json': '{"name":"@sample/a"}',
    'packages/a/jest.config.cjs': 'module.exports = {};\n',
    'packages/b/package.json': '{"name":"@sample/b"}',
    'packages/b/y.test.ts': 'export {};\n',
  });
  const uncoveredRes = await uncoveredMember.init();
  assert.equal(uncoveredRes.exit, EXIT.refused);
  assert.equal(uncoveredRes.answer.refusal, 'stack_unsupported');
  assert.match(String(uncoveredRes.answer.message), /packages\/b\/y\.test\.ts/u);

  // Case 6: Further test scripts with another configuration are refused, watch scripts stay valid.
  for (const [label, scripts, pattern] of [
    [
      'test:integration with another jest config',
      { test: 'jest', 'test:integration': 'jest --config jest.integration.js' },
      /test:integration/u,
    ],
    [
      'test:e2e with another playwright config',
      { test: 'vitest run', 'test:e2e': 'playwright test --config e2e/pw.config.ts' },
      /test:e2e/u,
    ],
  ] as const) {
    const extraScriptRepo = project(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { jest: '30.5.2', vitest: '4.0.0', '@playwright/test': '1.66.1' },
      }),
      'yarn.lock': YARN_CLASSIC_LOCK,
    });
    const res = await extraScriptRepo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), pattern, label);
  }

  const watchScriptOk = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:watch': 'vitest --watch' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal((await watchScriptOk.init()).exit, EXIT.passed);

  // Case 7 + long member name regression + examples/ workspace skip (trpc/trpc):
  // duplicate basenames and >32-char package names stay unique and valid, while examples/ members do not become commands.
  const sameTailAndLong = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*/*', 'packages/*', 'examples/*'],
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'apps/a/e2e/package.json': '{"name":"a-e2e"}',
    'apps/a/e2e/playwright.config.ts': 'export default {};\n',
    'apps/b/e2e/package.json': '{"name":"b-e2e"}',
    'apps/b/e2e/playwright.config.ts': 'export default {};\n',
    'packages/next-prisma-websockets-starter/package.json': '{"name":"ws"}',
    'packages/next-prisma-websockets-starter/playwright.config.ts': 'export default {};\n',
    'examples/demo-app/package.json': '{"name":"demo"}',
    'examples/demo-app/playwright.config.ts': 'export default {};\n',
  });
  const longRes = await sameTailAndLong.init();
  assert.equal(longRes.exit, EXIT.passed, JSON.stringify(longRes.answer));
  const names = sameTailAndLong.stack().commands!.map((entry) => entry.name);
  assert.equal(new Set(names).size, 3);
  assert.ok(names.every((name) => name.length <= 32));
  assert.ok(names.includes('playwright-apps-a-e2e'));
  assert.ok(names.includes('playwright-apps-b-e2e'));
  assert.ok(!names.some((name) => name.includes('demo')));

  // Single-step script indirection in the same package.json (e.g. excalidraw: "pnpm test:app" -> "vitest").
  const oneHop = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'pnpm test:app', 'test:app': 'vitest' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default {};\n',
  });
  const oneHopRes = await oneHop.init();
  assert.equal(oneHopRes.exit, EXIT.passed, JSON.stringify(oneHopRes.answer));
  assert.equal(oneHopRes.answer.stack, 'command');
  assert.equal(oneHop.stack().commands![0]!.name, 'javascript');
  assert.ok(oneHop.stack().commands![0]!.args!.includes('vitest'));

  // Two-step script indirection is not followed and refuses cleanly.
  const twoHop = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'pnpm test:a', 'test:a': 'pnpm test:b', 'test:b': 'vitest' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const twoHopRes = await twoHop.init();
  assert.equal(twoHopRes.exit, EXIT.refused, JSON.stringify(twoHopRes.answer));
  assert.equal(twoHopRes.answer.refusal, 'stack_unsupported');

  // Extra test scripts behind helpers (cross-env, dotenv) or one-step indirection are refused.
  for (const [label, scripts, pattern] of [
    [
      'test:integration behind cross-env',
      {
        test: 'jest',
        'test:integration': 'cross-env NODE_ENV=test jest --config jest.int.js',
      },
      /test:integration/u,
    ],
    [
      'test:e2e behind dotenv',
      {
        test: 'vitest run',
        'test:e2e': 'dotenv -e .env.test -- playwright test',
      },
      /test:e2e/u,
    ],
    [
      'test:e2e one-step indirection',
      {
        test: 'vitest run',
        'test:e2e': 'pnpm e2e',
        e2e: 'playwright test --config e2e/pw.config.ts',
      },
      /test:e2e/u,
    ],
  ] as const) {
    const helperExtra = project(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { jest: '30.5.2', vitest: '4.0.0', '@playwright/test': '1.66.1' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    const res = await helperExtra.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), pattern, label);
  }

  // Root test files outside workspace members are refused when Jest emits --projects <members>.
  const jestRootTestBesideMembers = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'test/x.test.ts': 'export {};\n',
    'packages/a/package.json': '{"name":"@sample/a"}',
    'packages/a/jest.config.cjs': 'module.exports = {};\n',
  });
  const rootTestRes = await jestRootTestBesideMembers.init();
  assert.equal(rootTestRes.exit, EXIT.refused, JSON.stringify(rootTestRes.answer));
  assert.equal(rootTestRes.answer.refusal, 'stack_unsupported');
  assert.match(String(rootTestRes.answer.message), /test\/x\.test\.ts/u);

  // Nested project below tests/ with its own real test script is refused, while fixture packages without one are ignored.
  const nestedUnderTests = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/e2e/package.json': JSON.stringify({
      name: 'e2e',
      scripts: { test: 'playwright test' },
    }),
  });
  const nestedTestsRes = await nestedUnderTests.init();
  assert.equal(nestedTestsRes.exit, EXIT.refused, JSON.stringify(nestedTestsRes.answer));
  assert.equal(nestedTestsRes.answer.refusal, 'stack_unsupported');
  assert.match(String(nestedTestsRes.answer.message), /tests\/e2e/u);

  const fixtureUnderTests = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/helper/package.json': JSON.stringify({ name: 'helper-fixture' }),
  });
  assert.equal((await fixtureUnderTests.init()).exit, EXIT.passed);
});

test('init handles variables in front of runners honestly: accepts runner defaults, refuses fixed and withheld values', async (t) => {
  // Jest and Vitest both set NODE_ENV=test by default in Temrax's clean environment.
  for (const [label, script, devDependencies, expectedName] of [
    ['cross-env NODE_ENV=test jest', 'cross-env NODE_ENV=test jest', { jest: '30.5.2' }, 'jest'],
    ['NODE_ENV=test vitest run', 'NODE_ENV=test vitest run', { vitest: '4.0.0' }, 'javascript'],
    [
      'cross-env NODE_ENV=test vitest --run',
      'cross-env NODE_ENV=test vitest --run',
      { vitest: '4.0.0' },
      'javascript',
    ],
  ] as const) {
    const world = project(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies,
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    assert.equal(world.stack().commands![0]!.name, expectedName, label);
  }

  // Non-default fixed values, withheld variables and dotenv loaders are refused naming the variable or loader.
  for (const [label, script, pattern] of [
    ['TZ=UTC vitest run', 'TZ=UTC vitest run', /TZ=UTC.*cannot fix environment values/u],
    ['NODE_ENV=production vitest run', 'NODE_ENV=production vitest run', /NODE_ENV=production/u],
    [
      'cross-env TEST_BACKEND=1 node --test',
      'cross-env TEST_BACKEND=1 node --test',
      /TEST_BACKEND=1/u,
    ],
    [
      'NODE_OPTIONS withheld variable',
      "NODE_ENV=test NODE_OPTIONS='--experimental-vm-modules' vitest --run",
      /NODE_OPTIONS.*withholds/u,
    ],
    ['dotenv loader', 'dotenv -e ../../.env -- vitest run', /dotenv -e \.\.\/\.\.\/\.env/u],
  ] as const) {
    const world = project(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { vitest: '4.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.refused, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.refusal, 'stack_unsupported', label);
    assert.match(String(answer.message), pattern, label);
    assert.ok(world.untouched(), label);
  }
});

test('init expands task runners into per-member commands without running the task runner itself', async (t) => {
  // 1. Turborepo with filter, root //#task, passthrough args, and mixed Vitest + node --test members.
  const turboRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: {
        test: 'turbo run test test:root --filter=!@app/docs -- --bail 1',
        'test:root': 'vitest run --config vitest.root.config.mts',
      },
      devDependencies: { turbo: '2.5.0', vitest: '4.0.0' },
    }),
    'turbo.json': JSON.stringify({ tasks: { '//#test:root': { cache: false }, test: {} } }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.root.config.mts': 'export default {};\n',
    'packages/api/package.json': JSON.stringify({
      name: '@app/api',
      scripts: { test: 'vitest run' },
    }),
    'packages/api/vitest.config.ts': 'export default {};\n',
    'packages/docs/package.json': JSON.stringify({
      name: '@app/docs',
      scripts: { test: 'echo docs' },
    }),
    'packages/lint/package.json': JSON.stringify({
      name: '@app/lint',
      scripts: { test: 'node --test rules/*.test.mjs' },
    }),
  });
  const turboRes = await turboRepo.init();
  assert.equal(turboRes.exit, EXIT.passed, JSON.stringify(turboRes.answer));
  const turboCmds = turboRepo.stack().commands!;
  assert.equal(turboCmds.length, 3);
  assert.ok(turboCmds.every((entry) => !entry.args!.includes('turbo') && entry.tool !== 'turbo'));
  assert.ok(
    turboCmds.some(
      (entry) =>
        entry.name === 'vitest' &&
        entry.args!.includes('--config') &&
        entry.args!.includes('vitest.root.config.mts') &&
        entry.args!.includes('--bail'),
    ),
  );
  assert.ok(
    turboCmds.some(
      (entry) =>
        entry.name === 'vitest-packages-api' &&
        entry.args!.includes('--root') &&
        entry.args!.includes('packages/api') &&
        entry.args!.includes('--bail'),
    ),
  );
  assert.ok(
    turboCmds.some(
      (entry) =>
        entry.name === 'node-packages-lint' &&
        entry.tool === 'node' &&
        entry.args!.includes('packages/lint/rules/*.test.mjs'),
    ),
  );

  // 2. Lage across workspace members with Vitest and Jest.
  const lageRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: { packages: ['packages/*'] },
      scripts: { test: 'lage test --continue' },
      devDependencies: { lage: '2.14.0', vitest: '4.0.0', jest: '30.5.2' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'packages/core/package.json': JSON.stringify({
      name: '@app/core',
      scripts: { test: 'vitest --run' },
    }),
    'packages/web/package.json': JSON.stringify({
      name: '@app/web',
      scripts: { test: 'jest --config jest.web.cjs' },
    }),
    'packages/web/jest.web.cjs': 'module.exports = {};\n',
  });
  const lageRes = await lageRepo.init();
  assert.equal(lageRes.exit, EXIT.passed, JSON.stringify(lageRes.answer));
  const lageCmds = lageRepo.stack().commands!;
  assert.equal(lageCmds.length, 2);
  assert.ok(lageCmds.every((entry) => entry.tool !== 'lage'));
  assert.deepEqual(
    lageCmds.map((entry) => entry.name),
    ['vitest-packages-core', 'jest-packages-web'],
  );
  assert.ok(lageCmds[1]!.args!.includes('packages/web/jest.web.cjs'));

  // 3. Nx run-many reading both package.json scripts and project.json targets.
  const nxRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'pnpm nx run-many -t test --skip-nx-cache' },
      devDependencies: { nx: '21.0.0', jest: '30.5.2', vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/billing/package.json': JSON.stringify({ name: '@app/billing' }),
    'packages/billing/project.json': JSON.stringify({
      targets: { test: { executor: '@nx/jest:jest', options: { jestConfig: 'jest.config.ts' } } },
    }),
    'packages/shared/package.json': JSON.stringify({
      name: '@app/shared',
      scripts: { test: 'vitest run' },
    }),
  });
  const nxRes = await nxRepo.init();
  assert.equal(nxRes.exit, EXIT.passed, JSON.stringify(nxRes.answer));
  const nxCmds = nxRepo.stack().commands!;
  assert.equal(nxCmds.length, 2);
  assert.deepEqual(
    nxCmds.map((entry) => entry.name),
    ['jest-packages-billing', 'vitest-packages-shared'],
  );
  assert.ok(nxCmds[0]!.args!.includes('packages/billing/jest.config.ts'));

  // 4. pnpm -r test, yarn workspaces foreach, and npm --workspaces.
  for (const [label, lock, rootScript] of [
    ['pnpm -r test', { 'pnpm-lock.yaml': PNPM_LOCK_V9 }, 'pnpm --recursive test'],
    [
      'yarn workspaces foreach',
      { 'yarn.lock': YARN_CLASSIC_LOCK },
      'yarn workspaces foreach -A run test',
    ],
    [
      'npm --workspaces',
      { 'package-lock.json': NPM_LOCK_V3 },
      'npm run test --workspaces --if-present',
    ],
  ] as const) {
    const repo = project(t, {
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/**/*'],
        scripts: { test: rootScript },
        devDependencies: { vitest: '4.0.0' },
      }),
      ...lock,
      'packages/ai/package.json': JSON.stringify({
        name: '@app/ai',
        scripts: { test: 'vitest run' },
      }),
      'packages/nested/db/package.json': JSON.stringify({
        name: '@app/db',
        scripts: { test: 'vitest run' },
      }),
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.deepEqual(
      repo.stack().commands!.map((entry) => entry.name),
      ['vitest-packages-ai', 'vitest-packages-nested-db'],
      label,
    );
  }

  // pnpm-workspace.yaml takes precedence over a stale package.json#workspaces list.
  const pnpmPrecedence = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'turbo run test' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "internal-packages/*"\n',
    'packages/api/package.json': JSON.stringify({
      name: '@app/api',
      scripts: { test: 'vitest run' },
    }),
    'internal-packages/auth/package.json': JSON.stringify({
      name: '@app/auth',
      scripts: { test: 'vitest run' },
    }),
  });
  const pnpmRes = await pnpmPrecedence.init();
  assert.equal(pnpmRes.exit, EXIT.passed, JSON.stringify(pnpmRes.answer));
  assert.deepEqual(
    pnpmPrecedence.stack().commands!.map((entry) => entry.args!.find((arg) => arg.includes('/'))),
    ['internal-packages/auth', 'packages/api'],
  );

  // 5. Dynamic task-runner filters (--affected, git ranges) are refused cleanly.
  for (const [label, rootScript] of [
    ['nx affected', 'nx affected -t test'],
    ['turbo --affected', 'turbo run test --affected'],
    ['turbo dependency filter', 'turbo run test --filter=@app/api...'],
  ] as const) {
    const repo = project(t, {
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/*'],
        scripts: { test: rootScript },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
      'packages/api/package.json': JSON.stringify({
        name: '@app/api',
        scripts: { test: 'vitest run' },
      }),
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
  }
});

test('init splits && chains of known runners, names non-test build/check links, and emits per-member scripts', async (t) => {
  // 1. && chain with node --run one-step indirection + playwright test -> two commands.
  const chainRepo = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'node --run test-backend && playwright test',
        'test-backend': 'node --test "test/backend/*.test.mjs"',
      },
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'playwright.config.ts': 'export default {};\n',
  });
  const chainRes = await chainRepo.init();
  assert.equal(chainRes.exit, EXIT.passed, JSON.stringify(chainRes.answer));
  const chainCmds = chainRepo.stack().commands!;
  assert.equal(chainCmds.length, 2);
  assert.deepEqual(
    chainCmds.map((entry) => [entry.name, entry.tool]),
    [
      ['node', 'node'],
      ['playwright', 'npx'],
    ],
  );
  assert.ok(chainCmds[0]!.args!.includes('test/backend/*.test.mjs'));

  // 2. && chain containing a build or check step refuses and explicitly names that step.
  for (const [label, scripts, expectedStep] of [
    ['tsc before vitest', { test: 'tsc --noEmit && vitest run' }, /tsc --noEmit/u],
    [
      'pnpm run build before jest',
      { test: 'pnpm run build && jest', build: 'vite build' },
      /build/u,
    ],
    [
      'turbo run build before vitest',
      { test: 'turbo run build && vitest run' },
      /turbo run build/u,
    ],
  ] as const) {
    const repo = project(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0', jest: '30.5.2' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), /build or check step/u, label);
    assert.match(String(res.answer.message), expectedStep, label);
  }

  // 3. Workspace members with their own scripts (Vitest alongside root Vitest without projects,
  // plus node --test and npm-run-all members) each receive their own folder-scoped command.
  const memberRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: {
        test: 'vitest run',
        'test:packages': 'pnpm --filter "./packages/**" -r test',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
    'packages/api-client/package.json': JSON.stringify({
      name: '@app/api-client',
      scripts: { test: 'vitest run' },
    }),
    'packages/api-client/vitest.config.ts': 'export default {};\n',
    'packages/cli/package.json': JSON.stringify({
      name: '@app/cli',
      scripts: { test: 'node --test' },
    }),
    'packages/combined/package.json': JSON.stringify({
      name: '@app/combined',
      scripts: {
        test: "npm-run-all -cp 'test:*'",
        'test:unit': 'vitest run',
        'test:e2e': 'playwright test',
      },
    }),
    'packages/combined/playwright.config.ts': 'export default {};\n',
  });
  const memberRes = await memberRepo.init();
  assert.equal(memberRes.exit, EXIT.passed, JSON.stringify(memberRes.answer));
  const memberCmds = memberRepo.stack().commands!;
  assert.deepEqual(
    memberCmds.map((entry) => entry.name),
    [
      'vitest',
      'vitest-packages-api-client',
      'vitest-packages-combined',
      'playwright',
      'node-packages-cli',
    ],
  );
  assert.ok(memberCmds[4]!.args!.some((arg) => arg.startsWith('packages/cli/')));

  // 4. Harmless test:coverage passes when config has no thresholds, refuses when thresholds exist,
  // and dev-only test:updateSnapshot is covered by the strict full run.
  const noThreshold = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:coverage': 'vitest run --coverage',
        'test:updateSnapshot': 'vitest run --update=all',
        'test:all': 'pnpm test:typecheck && pnpm test:lint && pnpm test --watch=false',
        'test:typecheck': 'tsc',
        'test:lint': 'eslint .',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.mjs': 'export default { test: { coverage: { provider: "v8" } } };\n',
  });
  assert.equal((await noThreshold.init()).exit, EXIT.passed);

  const withThreshold = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:coverage': 'vitest run --coverage' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.mjs': 'export default { test: { coverage: { thresholds: { lines: 80 } } } };\n',
  });
  const thresholdRes = await withThreshold.init();
  assert.equal(thresholdRes.exit, EXIT.refused);
  assert.match(String(thresholdRes.answer.message), /test:coverage/u);
});

test('init accepts up to 32 expanded JavaScript commands and refuses 33 with the exact count', async (t) => {
  const makeWorkspace = (count: number): Files => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/*'],
        scripts: { test: 'pnpm --recursive test' },
        devDependencies: { vitest: '4.0.0' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    };
    for (let index = 1; index <= count; index += 1) {
      const id = String(index).padStart(2, '0');
      files[`packages/pkg-${id}/package.json`] = JSON.stringify({
        name: `@app/pkg-${id}`,
        scripts: { test: 'vitest run' },
      });
    }
    return files;
  };

  const atLimit = project(t, makeWorkspace(32));
  const atLimitRes = await atLimit.init();
  assert.equal(atLimitRes.exit, EXIT.passed, JSON.stringify(atLimitRes.answer));
  assert.equal(atLimit.stack().commands!.length, 32);

  const overLimit = project(t, makeWorkspace(33));
  const overLimitRes = await overLimit.init();
  assert.equal(overLimitRes.exit, EXIT.refused, JSON.stringify(overLimitRes.answer));
  assert.equal(overLimitRes.answer.refusal, 'stack_unsupported');
  assert.match(String(overLimitRes.answer.message), /Found 33.*at most 32/u);
  assert.ok(overLimit.untouched());
});
