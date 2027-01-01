// `temrax init` for JavaScript and TypeScript (`docs/technologies/javascript.md`): package-manager
// run-script commands, config-only direct commands, early refusals, and byte-for-byte preservation
// of version 7 configs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { EXIT } from '../src/outcome.ts';
import {
  before,
  NODE_BEFORE,
  NPM_LOCK_V3,
  PNPM_LOCK_V9,
  project,
  PYTHON_BEFORE,
  YARN_BERRY_LOCK,
  YARN_CLASSIC_LOCK,
} from './support/preset-javascript.ts';
import { decideProject } from './support/setup-decision.ts';
import { command, runOnce, type Files, type ToolPlan } from './support/test-command.ts';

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
    assert.equal(answer.commands, undefined, label);
    assert.equal(world.read(), expectedConfig, label);
  }

  // N2: plain Vitest projects always write explicit test commands instead of keeping the old node adapter.
  for (const [label, files, expectedTool, expectedCount] of [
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
      'npm',
      1,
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
      'pnpm',
      1,
    ],
    [
      'npm with Vitest and Playwright',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'playwright.config.ts':
          'export default { webServer: { command: "npm run dev", port: 3000 } };\n',
      },
      'npm',
      1,
    ],
  ] as const) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    assert.equal(world.stack().commands!.length, expectedCount, label);
    assert.equal(world.stack().commands![0]!.tool, expectedTool, label);
  }
});

test('init runs Jest scripts via the package manager and keeps config-only Jest byte for byte', async (t) => {
  const jestReportFlags = [
    '--ci',
    '--no-cache',
    '--no-watchman',
    '--bail=0',
    '--json',
    '--outputFile={reports}/jest.json',
  ];

  // Script-bearing projects run through their package manager.
  for (const [label, files, expectedTool, expectedArgs] of [
    [
      'npm + Jest script',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'jest' },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'npm',
      ['run', 'test', '--', ...jestReportFlags],
    ],
    [
      'Yarn Classic + Jest workspace script with root config',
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
      'yarn',
      ['run', 'test', ...jestReportFlags],
    ],
    [
      'Yarn Berry node-modules + Jest script omits --silent',
      {
        'package.json': JSON.stringify({
          private: true,
          packageManager: 'yarn@4.19.0',
          scripts: { test: 'jest' },
          devDependencies: { jest: '30.5.2' },
        }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.yarnrc.yml': 'nodeLinker: node-modules\n',
      },
      'yarn',
      ['run', 'test', ...jestReportFlags],
    ],
    [
      'Yarn Berry node-modules config-only (no script) stays direct npx',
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
      'npx',
      ['--no-install', 'jest', ...jestReportFlags],
    ],
  ] as const) {
    const world = decideProject(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    assert.deepEqual(
      world.stack(),
      {
        adapter: 'command',
        commands: [
          {
            name: 'jest',
            tool: expectedTool,
            args: [...expectedArgs],
            format: 'jest-json',
            reports: [{ files: '{reports}/jest.json' }],
          },
        ],
      },
      label,
    );
  }

  // Config-only workspace without root jest.config keeps direct --projects byte for byte.
  const memberOnly = decideProject(t, {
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
    '--no-install',
    'jest',
    ...jestReportFlags,
    '--projects',
    'packages/billing',
    'packages/tax',
  ]);
});

test('init configures Yarn with Vitest, Jest alongside Playwright, and Yarn Classic member Playwright fallback', async (t) => {
  const yarnVitest = decideProject(t, {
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
        tool: 'yarn',
        args: ['run', 'test', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/vitest.xml' }],
      },
    ],
  });

  const jestAndPlaywright = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest', 'test:e2e': 'playwright test' },
      devDependencies: { jest: '30.5.2', '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'jest.config.cjs': 'module.exports = {};\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", port: 3000 } };\n',
  });
  const { exit, answer } = await jestAndPlaywright.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.deepEqual(jestAndPlaywright.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'jest',
        tool: 'yarn',
        args: [
          'run',
          'test',
          '--ci',
          '--no-cache',
          '--no-watchman',
          '--bail=0',
          '--json',
          '--outputFile={reports}/jest.json',
        ],
        format: 'jest-json',
        reports: [{ files: '{reports}/jest.json' }],
      },
    ],
  });
  assert.ok(
    answer.notRun?.some(
      (entry: { reason: string }) =>
        entry.reason.includes('"test:e2e"') &&
        entry.reason.includes('"tool":"yarn"') &&
        entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(answer.notRun),
  );

  // Config-only member Playwright alongside root Jest is not reached by a test script:
  // named under notRun rather than run unsolicited.
  const memberPw = decideProject(t, {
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
  const memberPwRes = await memberPw.init();
  assert.equal(memberPwRes.exit, EXIT.passed, JSON.stringify(memberPwRes.answer));
  assert.equal(memberPw.stack().commands!.length, 1);
  assert.equal(memberPw.stack().commands![0]!.name, 'jest');
  assert.equal(memberPwRes.answer.notRun?.length, 1, JSON.stringify(memberPwRes.answer.notRun));
  assert.equal(memberPwRes.answer.notRun[0].technology, 'JavaScript');
  assert.equal(memberPwRes.answer.notRun[0].folder, 'apps/web');
  assert.equal(memberPwRes.answer.notRun[0].file, 'apps/web/playwright.config.ts');
  assert.match(
    memberPwRes.answer.notRun[0].reason,
    /browser tests \(Playwright\).*evidence\.stack\.commands/u,
  );

  // Config-only member Playwright as the ONLY test of the workspace stays a command,
  // started in the folder of its config.
  const soloMemberPw = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*', 'packages/*'],
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'apps/web/package.json': '{"name":"@sample/web"}',
    'apps/web/playwright.config.ts': 'export default {};\n',
    'packages/tax/package.json': '{"name":"@sample/tax"}',
  });
  const soloMemberPwRes = await soloMemberPw.init();
  assert.equal(soloMemberPwRes.exit, EXIT.passed, JSON.stringify(soloMemberPwRes.answer));
  assert.equal(soloMemberPw.stack().commands!.length, 1);
  assert.equal(soloMemberPw.stack().commands![0]!.cwd, 'apps/web');
  assert.equal(soloMemberPw.stack().commands![0]!.tool, 'npx');
  assert.ok(soloMemberPw.stack().commands![0]!.args!.includes('--config=playwright.config.ts'));

  // Yarn Classic workspace member Playwright with a wrapper is refused because Yarn 1 workspace
  // output prints a banner to stdout and cannot be run directly without losing the wrapper.
  const wrappedYarn1Pw = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['apps/*'],
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'apps/web/package.json': JSON.stringify({
      name: '@sample/web',
      scripts: { test: 'TZ=UTC playwright test' },
    }),
    'apps/web/playwright.config.ts': 'export default {};\n',
  });
  const wrappedPwRes = await wrappedYarn1Pw.init();
  assert.equal(wrappedPwRes.exit, EXIT.refused);
  assert.match(String(wrappedPwRes.answer.message), /cannot forward report flags/u);
});

test('init configures Bun test scripts via bun run and config-only Bun via bun test', async (t) => {
  const bunScript = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'bun test' },
    }),
    'bun.lock': '{ "lockfileVersion": 2 }\n',
    'packages/tax/package.json': '{"name":"@sample/tax"}',
    'packages/tax/src/vat.test.ts': '',
  });
  assert.equal((await bunScript.init()).exit, EXIT.passed);
  assert.deepEqual(bunScript.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'bun',
        tool: 'bun',
        args: ['run', 'test', '--reporter=junit', '--reporter-outfile={reports}/bun.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/bun.xml' }],
      },
    ],
  });

  // Config-only Bun (no scripts.test) keeps direct bun test byte for byte.
  const bunImplicit = decideProject(t, {
    'package.json': JSON.stringify({ name: 'bun-app' }),
    'bun.lockb': 'binary-placeholder',
    'src/app.test.ts': '',
  });
  assert.equal((await bunImplicit.init()).exit, EXIT.passed);
  assert.deepEqual(bunImplicit.stack(), {
    adapter: 'command',
    commands: [
      {
        name: 'bun',
        tool: 'bun',
        args: ['test', '--reporter=junit', '--reporter-outfile={reports}/bun.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/bun.xml' }],
      },
    ],
  });

  // Bun as package manager running Jest runs via bun run test.
  const bunJest = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'bun.lock': '{ "lockfileVersion": 2 }\n',
  });
  assert.equal((await bunJest.init()).exit, EXIT.passed);
  assert.equal(bunJest.stack().commands![0]!.tool, 'bun');
  assert.equal(bunJest.stack().commands![0]!.format, 'jest-json');
});

test('init refuses unsupported Yarn linkers, conflicting files, bunfig junit, unhandled orchestrators and other runners early', async (t) => {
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
      'unsupported AVA runner',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'ava' },
          devDependencies: { ava: '6.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'stack_unsupported',
      /no preset for ava/u,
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
      /Task runner "turbo".*matched no member/u,
    ],
    [
      'unhandled nx orchestrator refused by name with copyable example',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'nx run-many -t test' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'packages/api/package.json': '{"name":"@app/api","scripts":{"test":"vitest run"}}',
      },
      'stack_unsupported',
      /"nx".*--test-command/u,
    ],
    [
      'unhandled yarn workspaces foreach refused by name with copyable example',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'yarn workspaces foreach -A run test' },
        }),
        'yarn.lock': YARN_CLASSIC_LOCK,
        'packages/api/package.json': '{"name":"@app/api","scripts":{"test":"vitest run"}}',
      },
      'stack_unsupported',
      /"yarn workspaces".*--test-command/u,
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
  const mixed = decideProject(t, {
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
      'nested non-workspace package with more test files than main part',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'frontend/src/a.test.ts': '',
        'frontend/e2e/package.json': JSON.stringify({
          name: 'e2e',
          devDependencies: { '@playwright/test': '1.66.1' },
        }),
        'frontend/e2e/one.spec.ts': '',
        'frontend/e2e/two.spec.ts': '',
      },
      /nested JavaScript project.*e2e.*--test-folder frontend\/e2e\.$/u,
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
      'nested deno.json with more test files than main part',
      {
        'frontend/package.json': JSON.stringify({
          scripts: { test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'frontend/tools/deno.json': '{ "tasks": { "test": "deno test" } }\n',
        'frontend/tools/a.test.ts': '',
      },
      /tools\/deno\.json/u,
    ],
  ] as const) {
    const blocked = project(t, {
      'backend/pyproject.toml': '[project]\nname = "api"\n',
      'backend/tests/test_api.py': '',
      'backend/tests/test_auth.py': '',
      'backend/tests/test_billing.py': '',
      'backend/tests/test_orders.py': '',
      ...frontendFiles,
    });
    const res = await blocked.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.deepEqual(
      blocked.stack().commands!.map(({ name, cwd }) => [name, cwd]),
      [['python', 'backend']],
      label,
    );
    assert.equal(res.answer.notRun?.length, 1, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.notRun[0].technology, 'JavaScript', label);
    assert.equal(res.answer.notRun[0].folder, 'frontend', label);
    assert.equal(res.answer.notRun[0].file, 'frontend/package.json', label);
    assert.match(String(res.answer.notRun[0].reason), pattern, label);

    // Without a larger covered backend, the same frontend refuses directly.
    const solo = decideProject(t, frontendFiles);
    const soloRes = await solo.init();
    assert.equal(soloRes.exit, EXIT.refused, `${label} solo: ${JSON.stringify(soloRes.answer)}`);
    assert.equal(soloRes.answer.refusal, 'stack_unsupported', label);
    assert.match(String(soloRes.answer.message), /JavaScript in "frontend"/u, label);
    assert.match(String(soloRes.answer.message), pattern, label);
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

test('init runs scripts with env prefixes, loaders, and options via PM and refuses contradicting flags or trailing commands', async (t) => {
  const validCases: readonly [string, Files, string, string, readonly string[]][] = [
    [
      'Yarn 4 TZ=UTC vitest run (outline shape)',
      {
        'package.json': JSON.stringify({
          packageManager: 'yarn@4.9.1',
          scripts: { test: 'TZ=UTC vitest run', 'test:watch': 'TZ=UTC vitest --watch' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'yarn.lock': YARN_BERRY_LOCK,
        '.yarnrc.yml': 'nodeLinker: node-modules\n',
      },
      'javascript',
      'yarn',
      ['run', 'test', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
    ],
    [
      'npm cross-env NODE_ENV=test jest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'cross-env NODE_ENV=test jest --config ci/jest.unit.js' },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'jest',
      'npm',
      [
        'run',
        'test',
        '--',
        '--ci',
        '--no-cache',
        '--no-watchman',
        '--bail=0',
        '--json',
        '--outputFile={reports}/jest.json',
      ],
    ],
    [
      'pnpm dotenv -e .env -- vitest run (prints external-prereq note)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'dotenv -e .env -- vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
      },
      'javascript',
      'pnpm',
      ['run', 'test', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
    ],
    [
      'pnpm NODE_OPTIONS + bare vitest adds --run',
      {
        'package.json': JSON.stringify({
          scripts: { test: "NODE_OPTIONS='--max-old-space-size=4096' vitest" },
          devDependencies: { vitest: '4.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
      },
      'javascript',
      'pnpm',
      ['run', 'test', '--run', '--reporter=junit', '--outputFile={reports}/vitest.xml'],
    ],
    [
      'npm bare TZ=UTC node --test runs via PM',
      {
        'package.json': JSON.stringify({ scripts: { test: 'TZ=UTC node --test' } }),
        'package-lock.json': NPM_LOCK_V3,
      },
      'javascript',
      'npm',
      [
        'run',
        'test',
        '--',
        '--test-reporter=junit',
        '--test-reporter-destination={reports}/node.xml',
      ],
    ],
    [
      'bun test with folder and timeout runs via bun run',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'bun test tests/unit --timeout 5000' },
        }),
        'bun.lock': '{ "lockfileVersion": 2 }\n',
      },
      'bun',
      'bun',
      ['run', 'test', '--reporter=junit', '--reporter-outfile={reports}/bun.xml'],
    ],
  ];

  for (const [label, files, expectedName, expectedTool, expectedArgs] of validCases) {
    const world = project(t, files);
    const { exit, answer } = await world.init();
    assert.equal(exit, EXIT.passed, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.stack, 'command', label);
    const [cmd] = world.stack().commands!;
    assert.equal(cmd!.name, expectedName, label);
    assert.equal(cmd!.tool, expectedTool, label);
    assert.deepEqual(cmd!.args, [...expectedArgs], label);
    if (label.includes('dotenv')) {
      assert.match(world.shown.join('\n'), /untracked \.env file or local database\/services/u);
    }
  }

  // Contradicting flags, trailing commands after a runner, and wrapped positional node --test refuse by name.
  for (const [label, script, pattern] of [
    ['jest --watch', 'jest --watch', /"--watch".*contradicts/u],
    ['vitest --ui', 'vitest run --ui', /"--ui".*contradicts/u],
    ['vitest watch subcommand', 'vitest watch', /"watch".*contradicts/u],
    ['jest --outputFile', 'jest --outputFile=out.json', /"--outputFile=out\.json".*contradicts/u],
    [
      'playwright --reporter=list',
      'playwright test --reporter=list',
      /"--reporter=list".*contradicts/u,
    ],
    ['playwright --update-snapshots=all', 'playwright test --update-snapshots=all', /contradicts/u],
    ['runner followed by another command', 'vitest run && echo done', /followed by "echo done"/u],
    [
      'wrapped positional node --test',
      'TZ=UTC node --test a.test.mjs',
      /cannot forward report flags/u,
    ],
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
    assert.match(String(answer.message), pattern, label);
    assert.ok(world.untouched(), label);
  }
});

test('init covers member Playwright and Vitest configs, unique long names, extra suites, and refuses silent gaps', async (t) => {
  // Root AND member Playwright both get commands with separate --output folders.
  const rootAndMemberPw = decideProject(t, {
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
  assert.equal(pwCommands[1]!.cwd, 'apps/web');
  assert.equal(pwCommands[1]!.tool, 'npx');
  assert.ok(pwCommands[1]!.args!.includes('--config=playwright.config.ts'));
  assert.notEqual(
    pwCommands[0]!.args!.find((arg) => arg.startsWith('--output=')),
    pwCommands[1]!.args!.find((arg) => arg.startsWith('--output=')),
  );

  // Bun runs in the member directory. Yarn selects it by workspace name.
  for (const [label, lock, expectedTool, expectedPrefix] of [
    ['Yarn', { 'yarn.lock': YARN_CLASSIC_LOCK }, 'yarn', ['workspace', '@sample/a', 'run', 'test']],
    ['Bun', { 'bun.lock': '{ "lockfileVersion": 2 }\n' }, 'bun', ['run', 'test']],
  ] as const) {
    const memberVitest = decideProject(t, {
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
    assert.equal(cmds[0]!.tool, expectedTool, label);
    if (label === 'Bun') {
      assert.deepEqual(
        cmds.map((cmd) => cmd.cwd),
        ['packages/a', 'packages/b'],
      );
    }
    assert.deepEqual(cmds[0]!.args!.slice(0, expectedPrefix.length), [...expectedPrefix], label);
  }

  // Config-only member Vitest (no scripts) stays direct npx --no-install vitest run --root ... --config ...
  const configOnlyVitest = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { vitest: '4.0.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'packages/a/package.json': '{"name":"@sample/a"}',
    'packages/a/vitest.config.ts': 'export default {};\n',
  });
  assert.equal((await configOnlyVitest.init()).exit, EXIT.passed);
  const [cfgVitest] = configOnlyVitest.stack().commands!;
  assert.equal(cfgVitest!.tool, 'npx');
  assert.ok(cfgVitest!.args!.includes('--root') && cfgVitest!.args!.includes('packages/a'));
  assert.ok(cfgVitest!.args!.includes('--config') && cfgVitest!.args!.includes('vitest.config.ts'));

  // Jest at root and in member passes when root declares projects, refuses when not.
  const jestRootNoProjects = decideProject(t, {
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
  assert.match(String(jestNoProjRes.answer.message), /packages\/a\/jest\.config\.cjs/u);

  const jestRootWithProjects = decideProject(t, {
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

  // Tests in workspace member with neither script nor runner while another member has Jest -> refused.
  const uncoveredMember = decideProject(t, {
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
  assert.match(String(uncoveredRes.answer.message), /packages\/b\/y\.test\.ts/u);

  // Uncovered runnable extra scripts (test:integration, test:e2e with separate configs) are emitted,
  // while watch scripts stay covered by the main run.
  const extraSuites = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:watch': 'vitest --watch',
        'test:integration': 'dotenv -e .env -- vitest run --config vitest.int.config.ts',
        'test:e2e': 'playwright test --config e2e/pw.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const extraRes = await extraSuites.init();
  assert.equal(extraRes.exit, EXIT.passed, JSON.stringify(extraRes.answer));
  assert.deepEqual(
    extraSuites.stack().commands!.map((c) => c.args![1]),
    ['test', 'test:integration'],
  );
  assert.ok(
    extraRes.answer.notRun?.some(
      (entry: { reason: string }) =>
        entry.reason.includes('"test:e2e"') &&
        entry.reason.includes('"tool":"pnpm"') &&
        entry.reason.includes('"--use-stderr","run","test:e2e"') &&
        entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(extraRes.answer.notRun),
  );

  // Duplicate basenames, >32-char package names, and examples/ workspace skip.
  const sameTailAndLong = decideProject(t, {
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

  // Excalidraw shape: single-hop pnpm test:app -> vitest with thresholded test:coverage,
  // test:coverage:watch, test:all, and workspace member test files covered by root vitest.
  const excalidrawShape = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['excalidraw-app'],
      scripts: {
        test: 'pnpm test:app',
        'test:app': 'vitest',
        'test:coverage': 'vitest run --coverage',
        'test:coverage:watch': 'vitest --coverage --watch',
        'test:typecheck': 'tsc',
        'test:all': 'pnpm test:typecheck && pnpm test:app --watch=false',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.mts': 'export default { test: { coverage: { thresholds: { lines: 80 } } } };\n',
    'excalidraw-app/package.json': '{"name":"excalidraw-app"}',
    'excalidraw-app/tests/App.test.tsx': 'export {};\n',
  });
  const exRes = await excalidrawShape.init();
  assert.equal(exRes.exit, EXIT.passed, JSON.stringify(exRes.answer));
  assert.equal(exRes.answer.stack, 'command');
  assert.deepEqual(excalidrawShape.stack().commands![0]!.args, [
    'run',
    'test:coverage',
    '--reporter=junit',
    '--outputFile={reports}/javascript-test-coverage.xml',
  ]);

  // Three-step script indirection refuses cleanly.
  const threeHop = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm test:a',
        'test:a': 'pnpm test:b',
        'test:b': 'pnpm test:c',
        'test:c': 'vitest',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.equal((await threeHop.init()).exit, EXIT.refused);

  // Root test files outside workspace members are refused when Jest emits --projects <members>.
  const jestRootTestBesideMembers = decideProject(t, {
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
  assert.equal(rootTestRes.exit, EXIT.refused);
  assert.match(String(rootTestRes.answer.message), /test\/x\.test\.ts/u);

  // Nested project below tests/ with more test files than main refuses; fixture package without one passes.
  const nestedUnderTests = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/e2e/package.json': JSON.stringify({
      name: 'e2e',
      scripts: { test: 'playwright test' },
    }),
    'tests/e2e/flow.spec.ts': '',
  });
  assert.equal((await nestedUnderTests.init()).exit, EXIT.refused);

  const fixtureUnderTests = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/helper/package.json': JSON.stringify({ name: 'helper-fixture' }),
  });
  assert.equal((await fixtureUnderTests.init()).exit, EXIT.passed);
});

test('init expands turbo, lage, pnpm -r and npm-run-all into per-member PM commands', async (t) => {
  // 1. Turborepo (formbricks shape): root //#test:root, member dotenv + prep-before-runner integration,
  // positional node --test fallback, and :local Playwright variant skipped.
  const turboRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: {
        test: 'turbo run test test:root --filter=!@app/docs -- --bail 1',
        'test:root': 'vitest run --config vitest.root.config.mts',
        'test:e2e:local': 'dotenv -e .env -- playwright test',
      },
      devDependencies: { turbo: '2.5.0', vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'turbo.json': JSON.stringify({ tasks: { '//#test:root': { cache: false }, test: {} } }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'vitest.root.config.mts': 'export default {};\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", port: 3000 } };\n',
    'packages/api/package.json': JSON.stringify({
      name: '@app/api',
      scripts: {
        test: 'dotenv -e ../../.env -- vitest run',
        'test:integration':
          'pnpm setup:int && dotenv -e ../../.env -- vitest run --config vitest.int.config.mts',
      },
    }),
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
  assert.equal(turboCmds.length, 4);
  assert.ok(
    turboRes.answer.notRun?.some(
      (entry: { file: string; reason: string }) =>
        entry.reason.includes('browser tests (Playwright)') &&
        entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(turboRes.answer.notRun),
  );
  assert.ok(turboCmds.every((entry) => entry.tool !== 'turbo' && !entry.args!.includes('turbo')));
  assert.ok(
    turboCmds.some(
      (entry) =>
        entry.tool === 'pnpm' &&
        entry.args!.includes('--filter') &&
        entry.args!.includes('./packages/api') &&
        entry.args!.includes('test') &&
        entry.args!.includes('--bail'),
    ),
  );
  assert.ok(
    turboCmds.some(
      (entry) =>
        entry.tool === 'pnpm' &&
        entry.args!.includes('./packages/api') &&
        entry.args!.includes('test:integration'),
    ),
  );
  assert.ok(
    turboCmds.some(
      (entry) => entry.tool === 'node' && entry.args!.includes('packages/lint/rules/*.test.mjs'),
    ),
  );
  assert.match(turboRepo.shown.join('\n'), /untracked \.env file or local database\/services/u);

  // 2. Lage + npm-run-all (actual shape, Yarn 4 node-modules).
  const lageRepo = project(t, {
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'yarn@4.9.1',
      workspaces: { packages: ['packages/*'] },
      scripts: { test: 'lage test --continue' },
      devDependencies: { lage: '2.14.0', vitest: '4.0.0', jest: '30.5.2' },
    }),
    'yarn.lock': YARN_BERRY_LOCK,
    '.yarnrc.yml': 'nodeLinker: node-modules\n',
    'packages/core/package.json': JSON.stringify({
      name: '@app/core',
      scripts: {
        test: "npm-run-all -cp 'test:*'",
        'test:node': 'ENV=node vitest --run',
        'test:web': 'ENV=web vitest --run',
      },
    }),
    'packages/web/package.json': JSON.stringify({
      name: '@app/web',
      scripts: { test: 'NODE_OPTIONS=--experimental-vm-modules jest --config jest.web.cjs' },
    }),
  });
  const lageRes = await lageRepo.init();
  assert.equal(lageRes.exit, EXIT.passed, JSON.stringify(lageRes.answer));
  const lageCmds = lageRepo.stack().commands!;
  assert.equal(lageCmds.length, 3);
  assert.deepEqual(
    lageCmds.map((entry) => entry.args!.slice(0, 4)),
    [
      ['workspace', '@app/core', 'run', 'test:node'],
      ['workspace', '@app/core', 'run', 'test:web'],
      ['workspace', '@app/web', 'run', 'test'],
    ],
  );

  // 3. pnpm --recursive test and pnpm-workspace.yaml precedence over stale package.json#workspaces.
  const pnpmPrecedence = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'pnpm --recursive test' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/**/*"\n  - "internal-packages/*"\n',
    'packages/api/package.json': JSON.stringify({
      name: '@app/api',
      scripts: { test: 'vitest run' },
    }),
    'packages/nested/db/package.json': JSON.stringify({
      name: '@app/db',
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
    pnpmPrecedence
      .stack()
      .commands!.map((entry) => entry.args!.find((arg) => arg.startsWith('./'))),
    ['./internal-packages/auth', './packages/api', './packages/nested/db'],
  );

  // 4. pnpm without pnpm-workspace.yaml uses --dir instead of --filter to avoid pnpm warnings.
  const pnpmNoYaml = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'pnpm -r test' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/api/package.json': JSON.stringify({
      name: '@app/api',
      scripts: { test: 'vitest run' },
    }),
  });
  assert.equal((await pnpmNoYaml.init()).exit, EXIT.passed);
  assert.deepEqual(pnpmNoYaml.stack().commands![0]!.args!.slice(0, 4), [
    '--dir',
    'packages/api',
    'run',
    'test',
  ]);

  // 5. Dynamic task-runner filters (--affected, Git ranges) are refused cleanly.
  for (const [label, rootScript] of [
    ['turbo --affected', 'turbo run test --affected'],
    ['turbo git-range filter', 'turbo run test --filter=...[origin/main]'],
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

test('init splits && chains of known runners and names non-test build/check links', async (t) => {
  // 1. && chain with node --run one-step indirection + playwright test -> two commands.
  const chainRepo = decideProject(t, {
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
  assert.equal(chainCmds.length, 1);
  assert.deepEqual(
    chainCmds.map((entry) => [entry.name, entry.tool]),
    [['javascript-test-backend', 'node']],
  );
  assert.ok(
    chainRes.answer.notRun?.some(
      (entry: { reason: string }) =>
        entry.reason.includes('browser tests (Playwright)') &&
        entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(chainRes.answer.notRun),
  );
  assert.ok(chainCmds[0]!.args!.includes('test/backend/*.test.mjs'));

  // 2. && chain with build/check step AFTER a runner or before Playwright still refuses by name.
  for (const [label, scripts, expectedStep] of [
    ['vitest followed by tsc', { test: 'vitest run && tsc --noEmit' }, /tsc --noEmit/u],
    [
      'build before playwright stdout stream',
      { test: 'vite build && playwright test' },
      /vite build/u,
    ],
    ['checks only without any runner', { test: 'tsc --noEmit && eslint .' }, /tsc --noEmit/u],
  ] as const) {
    const repo = decideProject(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), expectedStep, label);
  }

  // 3. Direct chain links that would drop env values/loaders or member cwd refuse with the way out.
  for (const [label, files, expectedLink] of [
    [
      'root TZ=UTC jest && vitest run',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'TZ=UTC jest && vitest run' },
          devDependencies: { jest: '30.5.2', vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      /TZ=UTC jest/u,
    ],
    [
      'root cross-env jest && cross-env jest',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'cross-env ENV=web jest -c a.config.js && cross-env ENV=node jest -c b.config.js',
          },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      /cross-env ENV=web jest/u,
    ],
    [
      'member jest && vitest run',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'pnpm -r test' },
          devDependencies: { jest: '30.5.2', vitest: '4.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'packages/a/package.json': JSON.stringify({
          name: '@app/a',
          scripts: { test: 'jest && vitest run' },
        }),
      },
      /packages\/a/u,
    ],
    [
      'member node --test && jest',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'pnpm -r test' },
          devDependencies: { jest: '30.5.2' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'packages/a/package.json': JSON.stringify({
          name: '@app/a',
          scripts: { test: 'node --test && jest' },
        }),
      },
      /packages\/a/u,
    ],
  ] as const) {
    const repo = decideProject(t, files);
    const res = await repo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported', label);
    assert.match(String(res.answer.message), expectedLink, label);
    assert.match(String(res.answer.message), /npm run test:unit && npm run test:web/u, label);
  }

  // Valid counterpart: calling named scripts keeps each link's env values and folder via PM run.
  const namedChain = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:unit && npm run test:web',
        'test:unit': 'TZ=UTC jest',
        'test:web': 'vitest run',
      },
      devDependencies: { jest: '30.5.2', vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const namedRes = await namedChain.init();
  assert.equal(namedRes.exit, EXIT.passed, JSON.stringify(namedRes.answer));
  assert.deepEqual(
    namedChain.stack().commands!.map((entry) => [entry.tool, entry.args?.slice(0, 2)]),
    [
      ['npm', ['run', 'test:unit']],
      ['npm', ['run', 'test:web']],
    ],
  );
});

test('init accepts up to 64 expanded JavaScript commands and refuses 65 with the exact count', async (t) => {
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

  const atLimit = project(t, makeWorkspace(64));
  const atLimitRes = await atLimit.init();
  assert.equal(atLimitRes.exit, EXIT.passed, JSON.stringify(atLimitRes.answer));
  assert.equal(atLimit.stack().commands!.length, 64);

  const overLimit = project(t, makeWorkspace(65));
  const overLimitRes = await overLimit.init();
  assert.equal(overLimitRes.exit, EXIT.refused, JSON.stringify(overLimitRes.answer));
  assert.equal(overLimitRes.answer.refusal, 'stack_unsupported');
  assert.match(String(overLimitRes.answer.message), /Found 65.*at most 64/u);
  assert.ok(overLimit.untouched());
});

test('filterMembers matches scoped package names and globs before folders, and refusal advice matches the repository runner', async (t) => {
  // Real-world reduxjs/redux-toolkit shape: pnpm --recursive with multiple scoped package globs.
  const rtk = project(t, {
    'package.json': JSON.stringify({
      name: 'rtk-monorepo',
      private: true,
      packageManager: 'pnpm@11.23.0',
      scripts: {
        test: 'pnpm test:packages',
        'test:packages': 'pnpm --recursive --filter "@reduxjs/*" --filter "@rtk-query/*" run test',
      },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'docs'\n",
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'docs/package.json': JSON.stringify({ name: 'rtk-docs', private: true }),
    'packages/toolkit/package.json': JSON.stringify({
      name: '@reduxjs/toolkit',
      scripts: { test: 'vitest --typecheck --run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/rtk-codemods/package.json': JSON.stringify({
      name: '@reduxjs/rtk-codemods',
      scripts: { test: 'vitest --run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/rtk-query-codegen-openapi/package.json': JSON.stringify({
      name: '@rtk-query/codegen-openapi',
      scripts: { test: 'vitest --run --typecheck' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/rtk-query-graphql-request-base-query/package.json': JSON.stringify({
      name: '@rtk-query/graphql-request-base-query',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
  });
  const rtkRes = await rtk.init();
  assert.equal(rtkRes.exit, EXIT.passed, JSON.stringify(rtkRes.answer));
  assert.equal(rtk.stack().commands!.length, 4);
  assert.deepEqual(
    rtk.stack().commands!.map((cmd) => cmd.args?.slice(0, 6)),
    [
      [
        '--config.manage-package-manager-versions=false',
        '--config.verify-deps-before-run=false',
        '--filter',
        './packages/rtk-codemods',
        'run',
        'test',
      ],
      [
        '--config.manage-package-manager-versions=false',
        '--config.verify-deps-before-run=false',
        '--filter',
        './packages/rtk-query-codegen-openapi',
        'run',
        'test',
      ],
      [
        '--config.manage-package-manager-versions=false',
        '--config.verify-deps-before-run=false',
        '--filter',
        './packages/rtk-query-graphql-request-base-query',
        'run',
        'test',
      ],
      [
        '--config.manage-package-manager-versions=false',
        '--config.verify-deps-before-run=false',
        '--filter',
        './packages/toolkit',
        'run',
        'test',
      ],
    ],
  );

  // Exact scoped package name (@changesets/e2e) matches member.name, and a filter without `./`
  // checks member names before folders while `./apps/web` selects the folder.
  const precedence = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: {
        test: 'pnpm --filter @changesets/e2e run unit && pnpm --filter web run unit',
      },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'apps/*'\n",
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/e2e/package.json': JSON.stringify({
      name: '@changesets/e2e',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/frontend/package.json': JSON.stringify({
      name: 'web',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'apps/web/package.json': JSON.stringify({
      name: '@acme/marketing-site',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
  });
  const precRes = await precedence.init();
  assert.equal(precRes.exit, EXIT.passed, JSON.stringify(precRes.answer));
  assert.deepEqual(
    precRes.answer.commands.map((cmd: { args: string[] }) => cmd.args[1]),
    ['./packages/e2e', './packages/frontend'],
  );

  const byDotSlash = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'pnpm --filter ./apps/web run unit' },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'apps/*'\n",
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/frontend/package.json': JSON.stringify({
      name: 'web',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'apps/web/package.json': JSON.stringify({
      name: '@acme/marketing-site',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
  });
  const dotSlashRes = await byDotSlash.init();
  assert.equal(dotSlashRes.exit, EXIT.passed, JSON.stringify(dotSlashRes.answer));
  assert.deepEqual(
    dotSlashRes.answer.commands.map((cmd: { args: string[] }) => cmd.args[1]),
    ['./apps/web'],
  );

  // pnpm wildcard package name filters like `*-utils` also match scoped names such as `@x/b-utils`.
  const suffixGlob = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'pnpm --filter *-utils run unit' },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/b-utils/package.json': JSON.stringify({
      name: '@x/b-utils',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/core/package.json': JSON.stringify({
      name: '@x/core',
      scripts: { unit: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
  });
  const suffixRes = await suffixGlob.init();
  assert.equal(suffixRes.exit, EXIT.passed, JSON.stringify(suffixRes.answer));
  assert.deepEqual(
    suffixRes.answer.commands.map((cmd: { args: string[] }) => cmd.args[1]),
    ['./packages/b-utils'],
  );

  // Refusal advice matches the repository's runner: a Vitest repo never gets a Jest example.
  const vitestNx = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'nx run-many --targets=test:lib' },
      devDependencies: { nx: '19.3.2', vitest: '1.6.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const vitestRes = await vitestNx.init();
  assert.equal(vitestRes.exit, EXIT.refused);
  assert.match(String(vitestRes.answer.message), /vitest run --reporter=junit/u);
  assert.doesNotMatch(String(vitestRes.answer.message), /jest\.json/u);

  const bunRefusal = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'bun test --watch' },
    }),
    'bun.lock': '{ "lockfileVersion": 2 }\n',
  });
  const bunRes = await bunRefusal.init();
  assert.equal(bunRes.exit, EXIT.refused);
  assert.match(String(bunRes.answer.message), /bun test --reporter=junit/u);
  assert.doesNotMatch(String(bunRes.answer.message), /jest\.json/u);
});

test('V1.98: root node --test covers matched workspace members and refuses unreached ones', async (t) => {
  // 1. Glob root node --test reaching every member keeps the version 7 node adapter.
  const globRepo = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'proof-upgrade-monorepo',
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test packages/*/test/*.test.mjs' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/math/package.json': '{"name":"@upgrade/math","type":"module"}',
    'packages/math/test/math.test.mjs': 'export {};\n',
    'packages/shop/package.json': '{"name":"@upgrade/shop","type":"module"}',
    'packages/shop/test/discount.test.mjs': 'export {};\n',
  });
  const globRes = await globRepo.init();
  assert.equal(globRes.exit, EXIT.passed, JSON.stringify(globRes.answer));
  assert.equal(globRes.answer.stack, 'node');

  // 2. Bare root node --test (no path arguments) covers all workspace members.
  const bareRepo = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/math/package.json': '{"name":"@upgrade/math","type":"module"}',
    'packages/math/test/math.test.mjs': 'export {};\n',
    'packages/shop/package.json': '{"name":"@upgrade/shop","type":"module"}',
    'packages/shop/test/discount.test.mjs': 'export {};\n',
  });
  const bareRes = await bareRepo.init();
  assert.equal(bareRes.exit, EXIT.passed, JSON.stringify(bareRes.answer));
  assert.equal(bareRes.answer.stack, 'node');

  // 3. Root node --test targeting only one member still refuses the unreached member.
  const partialMember = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test packages/math/test/*.test.mjs' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/math/package.json': '{"name":"@upgrade/math","type":"module"}',
    'packages/math/test/math.test.mjs': 'export {};\n',
    'packages/shop/package.json': '{"name":"@upgrade/shop","type":"module"}',
    'packages/shop/test/discount.test.mjs': 'export {};\n',
  });
  const partialMemberRes = await partialMember.init();
  assert.equal(partialMemberRes.exit, EXIT.refused);
  assert.equal(partialMemberRes.answer.refusal, 'stack_unsupported');
  assert.match(
    String(partialMemberRes.answer.message),
    /packages\/shop.*packages\/shop\/test\/discount\.test\.mjs/u,
  );

  // 4. Root node --test naming one file in a member still refuses another uncovered file in that member.
  const partialFile = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      workspaces: ['packages/*'],
      scripts: { test: 'node --test packages/math/test/a.test.mjs' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/math/package.json': '{"name":"@upgrade/math","type":"module"}',
    'packages/math/test/a.test.mjs': 'export {};\n',
    'packages/math/test/b.test.mjs': 'export {};\n',
  });
  const partialFileRes = await partialFile.init();
  assert.equal(partialFileRes.exit, EXIT.refused);
  assert.match(String(partialFileRes.answer.message), /packages\/math\/test\/b\.test\.mjs/u);
});

test('V1.98: member Playwright runs only when reached by test or alone, else named under notRun', async (t) => {
  // 1. floating-ui shape: turbo test runs Vitest, separate playwright script leaves Playwright in notRun.
  const floatingShape = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'turbo test', playwright: 'turbo playwright' },
      devDependencies: { turbo: '2.5.0', vitest: '3.2.4', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'turbo.json': JSON.stringify({ tasks: { test: {}, playwright: {} } }),
    'packages/core/package.json': JSON.stringify({
      name: '@floating-ui/core',
      scripts: { test: 'vitest run' },
    }),
    'packages/dom/package.json': JSON.stringify({
      name: '@floating-ui/dom',
      scripts: { test: 'vitest run', playwright: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'packages/dom/playwright.config.ts': 'export default {};\n',
  });
  const floatRes = await floatingShape.init();
  assert.equal(floatRes.exit, EXIT.passed, JSON.stringify(floatRes.answer));
  const floatCmds = floatingShape.stack().commands!;
  assert.equal(floatCmds.length, 2);
  assert.ok(floatCmds.every((cmd) => !cmd.name.includes('playwright')));
  assert.equal(floatRes.answer.notRun?.length, 2, JSON.stringify(floatRes.answer.notRun));
  assert.deepEqual(floatRes.answer.notRun[1], {
    technology: 'JavaScript',
    folder: '.',
    file: 'package.json',
    reason:
      'has a separate "playwright" script without a configured command. What a configured command already calls is not missing',
  });
  assert.equal(floatRes.answer.notRun[0].technology, 'JavaScript');
  assert.equal(floatRes.answer.notRun[0].folder, 'packages/dom');
  assert.equal(floatRes.answer.notRun[0].file, 'packages/dom/package.json');
  assert.match(floatRes.answer.notRun[0].reason, /"playwright".*evidence\.stack\.commands/u);

  // 2. Dedicated E2E member with test:e2e (including shell syntax) and spec files stays in notRun.
  const e2eMember = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*', 'apps/*'],
      scripts: { test: 'pnpm -r test' },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "apps/*"\n',
    'packages/core/package.json': JSON.stringify({
      name: '@app/core',
      scripts: { test: 'vitest run' },
    }),
    'apps/e2e/package.json': JSON.stringify({
      name: '@app/e2e',
      scripts: { 'test:e2e': 'pnpm dev & playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'apps/e2e/playwright.config.ts': 'export default {};\n',
    'apps/e2e/tests/login.spec.ts': 'export {};\n',
  });
  const e2eRes = await e2eMember.init();
  assert.equal(e2eRes.exit, EXIT.passed, JSON.stringify(e2eRes.answer));
  assert.equal(e2eMember.stack().commands!.length, 1);
  assert.deepEqual(e2eRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: 'apps/e2e',
      file: 'apps/e2e/package.json',
      reason: 'runs Playwright in its separate "test:e2e" script, not in "test"',
    },
  ]);

  // 3. Even when the project test script reaches member Playwright beside unit tests,
  //    Playwright goes to notRun with the finished include command.
  const reachedPw = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'turbo test' },
      devDependencies: { turbo: '2.5.0', vitest: '3.2.4', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'turbo.json': JSON.stringify({ tasks: { test: {} } }),
    'packages/core/package.json': JSON.stringify({
      name: '@app/core',
      scripts: { test: 'vitest run' },
    }),
    'packages/e2e/package.json': JSON.stringify({
      name: '@app/e2e',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'packages/e2e/playwright.config.ts': 'export default {};\n',
  });
  const reachedRes = await reachedPw.init();
  assert.equal(reachedRes.exit, EXIT.passed, JSON.stringify(reachedRes.answer));
  assert.equal(reachedPw.stack().commands!.length, 1);
  assert.ok(reachedPw.stack().commands!.every((cmd) => !cmd.name.includes('playwright')));
  assert.ok(
    reachedRes.answer.notRun?.some(
      (entry: { folder: string; reason: string }) =>
        entry.folder === 'packages/e2e' &&
        entry.reason.includes('browser tests (Playwright)') &&
        entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(reachedRes.answer.notRun),
  );

  // 4. Root separate test:e2e script with shell syntax does not block when member Playwright is skipped.
  const rootSeparateE2e = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*', 'apps/*'],
      scripts: {
        test: 'pnpm --filter @app/core test',
        'test:e2e': 'pnpm dev & playwright test --config=apps/e2e/playwright.config.ts',
      },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "apps/*"\n',
    'packages/core/package.json': JSON.stringify({
      name: '@app/core',
      scripts: { test: 'vitest run' },
    }),
    'apps/e2e/package.json': JSON.stringify({
      name: '@app/e2e',
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'apps/e2e/playwright.config.ts': 'export default {};\n',
  });
  const rootSepRes = await rootSeparateE2e.init();
  assert.equal(rootSepRes.exit, EXIT.passed, JSON.stringify(rootSepRes.answer));
  assert.equal(rootSeparateE2e.stack().commands!.length, 1);
  assert.deepEqual(rootSepRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: 'apps/e2e',
      file: 'package.json',
      reason: 'runs Playwright in its separate "test:e2e" script, not in "test"',
    },
  ]);
});

test('V1.101: mixed-project extra scripts (pnpm run --ui, vitest-preview, playwright install, build&&playwright, cypress)', async (t) => {
  // 1. Mealie / Authelia / HertzBeat shape: pnpm run vitest --ui --coverage, vitest-preview,
  //    and playwright install chromium are skipped when unit test runs Vitest.
  const devAndSetupExtras = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:ui': 'pnpm run vitest --api.host=0.0.0.0 --ui --coverage',
        'test:preview': 'vitest-preview',
        'test:browser:install': 'playwright install chromium',
      },
      devDependencies: { vitest: '4.0.0', 'vitest-preview': '0.0.6' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const devRes = await devAndSetupExtras.init();
  assert.equal(devRes.exit, EXIT.passed, JSON.stringify(devRes.answer));
  assert.equal(devAndSetupExtras.stack().adapter, 'command');

  // Refusal twin: vitest-preview or playwright install as the main "test" script still refuses.
  for (const bad of ['vitest-preview', 'playwright install chromium']) {
    const mainSetup = decideProject(t, {
      'package.json': JSON.stringify({
        scripts: { test: bad },
        devDependencies: { vitest: '4.0.0' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    const badRes = await mainSetup.init();
    assert.equal(badRes.exit, EXIT.refused, bad);
    assert.equal(badRes.answer.refusal, 'stack_unsupported', bad);
  }

  // 2. Memos shape: separate build && playwright test script is named under notRun alongside Vitest.
  const memosShape = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:offline': 'vite build && playwright test --config playwright.offline.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const memosRes = await memosShape.init();
  assert.equal(memosRes.exit, EXIT.passed, JSON.stringify(memosRes.answer));
  assert.deepEqual(memosRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason: 'runs Playwright in its separate "test:offline" script, not in "test"',
    },
  ]);

  // 3. JHipster shape: cypress in devDependencies (and separate test:cypress script) does not block
  //    a supported Vitest test script, and is named under notRun.
  const jhipsterShape = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run vitest-run --',
        'test:watch': 'npm run vitest --',
        vitest: 'vitest',
        'vitest-run': 'vitest run --coverage',
        'e2e:cypress': 'cypress open',
      },
      devDependencies: { vitest: '4.0.0', cypress: '15.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'cypress.config.ts': 'export default {};\n',
  });
  const jhRes = await jhipsterShape.init();
  assert.equal(jhRes.exit, EXIT.passed, JSON.stringify(jhRes.answer));
  assert.equal(jhipsterShape.stack().commands!.length, 1);
  assert.equal(jhipsterShape.stack().commands![0]!.args![1], 'vitest-run');
  assert.deepEqual(jhRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'cypress.config.ts',
      reason: 'declares cypress for separate browser tests, which Temrax does not run',
    },
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason:
        'runs interactive or debug mode in its separate "e2e:cypress" script, not in automated tests',
    },
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason:
        'runs interactive or debug mode in its separate "test:watch" script, not in automated tests',
    },
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason:
        'has a separate "vitest" script without a configured command. What a configured command already calls is not missing',
    },
  ]);

  // Separate test:cypress script alongside Vitest also moves to notRun without duplicate entries.
  const separateCypressScript = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:cypress': 'vite build && cypress run',
      },
      devDependencies: { vitest: '4.0.0', cypress: '15.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const sepCyRes = await separateCypressScript.init();
  assert.equal(sepCyRes.exit, EXIT.passed, JSON.stringify(sepCyRes.answer));
  assert.deepEqual(sepCyRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason: 'runs cypress in its separate "test:cypress" script, not in "test"',
    },
  ]);

  // Refusal twin: cypress as the main test script or without any supported unit runner still refuses.
  for (const [label, files] of [
    [
      'cypress as main test script',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'cypress run' },
          devDependencies: { vitest: '4.0.0', cypress: '15.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
    [
      'cypress-only project without unit runner',
      {
        'package.json': JSON.stringify({
          scripts: { 'e2e:cypress': 'cypress run' },
          devDependencies: { cypress: '15.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
  ] as const) {
    const cyOnly = decideProject(t, files);
    const cyRes = await cyOnly.init();
    assert.equal(cyRes.exit, EXIT.refused, label);
    assert.match(String(cyRes.answer.message), /no preset for cypress/u, label);
  }
});

test('V1.293: refused hopped scripts name the caller chain (marked shape) while direct and clean hops stay unchanged', async (t) => {
  // 1. markedjs/marked shape: "test" chains "npm run build:reset && ..." where "build:reset" runs rimraf.
  const markedShape = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run build:reset && npm run build:docs && npm run test:unit',
        'build:reset': 'rimraf ./lib ./public',
        'build:docs': 'node bin/build.js',
        'test:unit': 'node --test test/unit/*.test.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/unit/sum.test.js': "import 'node:test';\n",
  });
  const markedRes = await markedShape.init();
  assert.equal(markedRes.exit, EXIT.refused, JSON.stringify(markedRes.answer));
  assert.equal(markedRes.answer.refusal, 'stack_unsupported');
  assert.ok(
    String(markedRes.answer.message).includes(
      'Script "test" in package.json calls "build:reset", which includes build or check step "rimraf ./lib ./public".',
    ),
    String(markedRes.answer.message),
  );

  // 2. Multi-hop chain: "test" -> "test:ci" -> "build:reset".
  const multiHop = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:ci',
        'test:ci': 'npm run build:reset',
        'build:reset': 'rimraf ./lib',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const multiRes = await multiHop.init();
  assert.equal(multiRes.exit, EXIT.refused, JSON.stringify(multiRes.answer));
  assert.equal(multiRes.answer.refusal, 'stack_unsupported');
  assert.ok(
    String(multiRes.answer.message).includes(
      'Script "test" in package.json calls "test:ci" -> "build:reset", which includes build or check step "rimraf ./lib".',
    ),
    String(multiRes.answer.message),
  );

  // 3. Direct unhopped refusal keeps exact wording without "calls".
  const direct = decideProject(t, {
    'package.json': JSON.stringify({ scripts: { test: 'rimraf ./lib' } }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const directRes = await direct.init();
  assert.equal(directRes.exit, EXIT.refused, JSON.stringify(directRes.answer));
  assert.ok(
    String(directRes.answer.message).includes(
      'Script "test" in package.json includes build or check step "rimraf ./lib".',
    ),
    String(directRes.answer.message),
  );
  assert.doesNotMatch(String(directRes.answer.message), /calls /u);

  // 4. Hopped unsupported runner ("test" -> "test:unit" -> "ava") names caller and called script,
  //    while direct unhopped "ava" keeps its exact wording.
  const hoppedAva = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'npm run test:unit', 'test:unit': 'ava' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const hoppedAvaRes = await hoppedAva.init();
  assert.equal(hoppedAvaRes.exit, EXIT.refused, JSON.stringify(hoppedAvaRes.answer));
  assert.ok(
    String(hoppedAvaRes.answer.message).includes(
      'Script "test" in package.json calls "test:unit", which runs ava; Temrax has no preset for ava yet.',
    ),
    String(hoppedAvaRes.answer.message),
  );

  const directAva = decideProject(t, {
    'package.json': JSON.stringify({ scripts: { test: 'ava' } }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const directAvaRes = await directAva.init();
  assert.equal(directAvaRes.exit, EXIT.refused, JSON.stringify(directAvaRes.answer));
  assert.ok(
    String(directAvaRes.answer.message).includes(
      'Found JavaScript in the repository root. Temrax has no preset for ava yet.',
    ),
    String(directAvaRes.answer.message),
  );
  assert.doesNotMatch(String(directAvaRes.answer.message), /calls /u);

  // 5. Hopped lifecycle hook refusal ("test" -> "test:unit" with disallowed "pretest:unit") names
  //    the caller chain, while an unhopped lifecycle hook refusal keeps its exact wording.
  const hoppedHook = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:unit',
        'pretest:unit': 'node scripts/seed-db.js',
        'test:unit': 'node --test test/sum.test.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/sum.test.js': "import 'node:test';\n",
  });
  const hoppedHookRes = await hoppedHook.init();
  assert.equal(hoppedHookRes.exit, EXIT.refused, JSON.stringify(hoppedHookRes.answer));
  assert.ok(
    String(hoppedHookRes.answer.message).includes(
      'Script "test" in package.json calls "test:unit", which has lifecycle hook "pretest:unit" ("node scripts/seed-db.js")',
    ),
    String(hoppedHookRes.answer.message),
  );

  const directHook = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        pretest: 'node scripts/seed-db.js',
        test: 'node --test test/sum.test.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/sum.test.js': "import 'node:test';\n",
  });
  const directHookRes = await directHook.init();
  assert.equal(directHookRes.exit, EXIT.refused, JSON.stringify(directHookRes.answer));
  assert.ok(
    String(directHookRes.answer.message).includes(
      'Script "test" in package.json has lifecycle hook "pretest" ("node scripts/seed-db.js")',
    ),
    String(directHookRes.answer.message),
  );
  assert.doesNotMatch(String(directHookRes.answer.message), /calls /u);

  // 6. run-all ("run-s") and pnpm script regex expansion preserve caller chains on refusal
  //    (including unsupported runner), while cross-manifest prefix hops reset callers cleanly.
  const runAllRefusal = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'run-s test:ava', 'test:ava': 'ava' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const runAllRes = await runAllRefusal.init();
  assert.equal(runAllRes.exit, EXIT.refused, JSON.stringify(runAllRes.answer));
  assert.ok(
    String(runAllRes.answer.message).includes(
      'Script "test" in package.json calls "test:ava", which runs ava; Temrax has no preset for ava yet.',
    ),
    String(runAllRes.answer.message),
  );

  const pnpmRegexRefusal = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'pnpm run "/^test:.*/"', 'test:reset': 'rimraf ./dist' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  });
  const pnpmRegexRes = await pnpmRegexRefusal.init();
  assert.equal(pnpmRegexRes.exit, EXIT.refused, JSON.stringify(pnpmRegexRes.answer));
  assert.ok(
    String(pnpmRegexRes.answer.message).includes(
      'Script "test" in package.json calls "test:reset", which includes build or check step "rimraf ./dist".',
    ),
    String(pnpmRegexRes.answer.message),
  );

  const crossManifest = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'npm --prefix packages/app run test:reset' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/app/package.json': JSON.stringify({
      name: 'app',
      scripts: { 'test:reset': 'rimraf ./lib' },
    }),
  });
  const crossRes = await crossManifest.init();
  assert.equal(crossRes.exit, EXIT.refused, JSON.stringify(crossRes.answer));
  assert.ok(
    String(crossRes.answer.message).includes(
      'Script "test:reset" in packages/app/package.json includes build or check step "rimraf ./lib".',
    ),
    String(crossRes.answer.message),
  );
  assert.doesNotMatch(String(crossRes.answer.message), /calls /u);

  // Same-member task-runner hop ("packages/app": test -> test:ci -> pnpm --filter app run test:reset)
  // preserves the same-manifest caller chain instead of resetting callers.
  const sameMemberTask = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'ws-root',
      scripts: { test: 'pnpm -r test' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'packages/app/package.json': JSON.stringify({
      name: 'app',
      scripts: {
        test: 'pnpm run test:ci',
        'test:ci': 'pnpm --filter app run test:reset',
        'test:reset': 'rimraf ./lib',
      },
    }),
  });
  const sameMemberRes = await sameMemberTask.init();
  assert.equal(sameMemberRes.exit, EXIT.refused, JSON.stringify(sameMemberRes.answer));
  assert.ok(
    String(sameMemberRes.answer.message).includes(
      'Script "test" in packages/app/package.json calls "test:ci" -> "test:reset", which includes build or check step "rimraf ./lib".',
    ),
    String(sameMemberRes.answer.message),
  );

  // 7. Valid counterpart: clean hop "test" -> "test:unit" succeeds.
  const validHop = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:unit',
        'test:unit': 'node --test "test/**/*.test.js"',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/sum.test.js': "import 'node:test';\n",
  });
  const validRes = await validHop.init();
  assert.equal(validRes.exit, EXIT.passed, JSON.stringify(validRes.answer));
});

test('init keeps the command stack when a root node --test script uses options runner-node refuses', async (t) => {
  // hyper-express shape: node --test with --test-concurrency=1 cannot be read by @temrax/runner-node,
  // so init must emit the working command stack instead of falling back to built-in stack: "node".
  const hyperExpress = project(t, {
    'package.json': JSON.stringify({
      name: 'hyper-express',
      scripts: {
        test: 'node --test --test-concurrency=1 tests/index.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/index.js': "import 'node:test';\n",
  });
  const hyperRes = await hyperExpress.init();
  assert.equal(hyperRes.exit, EXIT.passed, JSON.stringify(hyperRes.answer));
  assert.equal(hyperRes.answer.stack, 'command', JSON.stringify(hyperRes.answer));
  assert.equal(hyperRes.answer.hint, undefined, JSON.stringify(hyperRes.answer));
  const cmds = hyperExpress.stack().commands!;
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0]!.tool, 'node');
  assert.deepEqual(cmds[0]!.args, [
    '--test-reporter=junit',
    '--test-reporter-destination={reports}/node.xml',
    '--test',
    '--test-concurrency=1',
    'tests/index.js',
  ]);

  // Valid twin: a plain pattern script readable by @temrax/runner-node stays on built-in stack: "node".
  const plainNode = project(t, {
    'package.json': JSON.stringify({
      name: 'plain-node',
      scripts: {
        test: 'node --test test/*.test.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/sum.test.js': "import 'node:test';\n",
  });
  const plainRes = await plainNode.init();
  assert.equal(plainRes.exit, EXIT.passed, JSON.stringify(plainRes.answer));
  assert.equal(plainRes.answer.stack, 'node', JSON.stringify(plainRes.answer));
});
