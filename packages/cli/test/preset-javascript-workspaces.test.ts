import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands } from '../src/presets/javascript.ts';

const NPM_LOCK_V3 = JSON.stringify({ lockfileVersion: 3, packages: {} });
const PNPM_LOCK_V9 = "lockfileVersion: '9.0'\n";
const YARN_CLASSIC_LOCK = '# yarn lockfile v1\n';

function preset(files: Record<string, string>) {
  return commands({ paths: Object.keys(files).sort(), read: (path) => files[path] ?? null });
}

function planPure(files: Record<string, string>) {
  const result = preset(files);
  assert.ok(typeof result !== 'string', String(result));
  return result;
}

test('npm keeps Node arguments and member cwd', () => {
  const files = (args: string[]) => ({
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'npm test --workspaces' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: 'core',
      scripts: { test: ['node', ...args].join(' ') },
    }),
    'packages/core/test/suite.test.mjs': '',
  });
  for (const options of [['--test-name-pattern', 'unit'], ['--test-skip-pattern', '/slow/'], []]) {
    const args = ['--test', ...options, 'test/suite.test.mjs'];
    const result = planPure(files(args));
    assert.equal(result.commands.length, 1);
    const command = result.commands[0]!;
    assert.equal(command.tool, 'node');
    assert.deepEqual(command.args!.slice(2), args);
    assert.equal(command.cwd, 'packages/core');
  }
  assert.match(
    String(preset(files(['--test', '../../../outside.test.js']))),
    /unsupported path argument/u,
  );
});

test('Playwright aliases keep nested configs', () => {
  for (const key of ['e2e', 'playwright', 'test:e2e']) {
    // Solo Playwright alias (no unit suite) schedules nested configs as commands.
    const soloFiles = {
      'package.json': JSON.stringify({
        scripts: { [key]: 'playwright test --config browser/pw.ts' },
        devDependencies: { '@playwright/test': '1.50.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'browser/pw.ts': "export default { webServer: { command: 'npm run dev', port: 3000 } };",
      'browser/home.spec.ts': "import { test } from '@playwright/test';",
    };
    const solo = planPure(soloFiles);
    assert.equal(solo.commands.length, 1);
    assert.deepEqual(solo.commands[0]!.args!.slice(0, 4), ['--silent', 'run', key, '--']);
    assert.equal(solo.commands[0]!.reports, 'stdout');
    const soloBoth = planPure({
      ...soloFiles,
      'playwright.config.ts':
        "export default { webServer: { command: 'npm run dev', port: 3000 } };",
    });
    assert.deepEqual(
      soloBoth.commands.map((c) => c.tool),
      ['npx', 'npm'],
    );
    assert.ok(soloBoth.commands[1]!.args!.includes(key));

    // Beside Vitest unit tests, Playwright aliases go to notRun with the finished JSON entry.
    const mixedFiles = {
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', [key]: 'playwright test --config browser/pw.ts' },
        devDependencies: { vitest: '4.0.0', '@playwright/test': '1.50.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'browser/pw.ts': "export default { webServer: { command: 'npm run dev', port: 3000 } };",
      'browser/home.spec.ts': "import { test } from '@playwright/test';",
    };
    const mixed = planPure(mixedFiles);
    assert.equal(mixed.commands.length, 1);
    assert.ok(
      mixed.notRun?.some(
        (entry) =>
          entry.reason.includes(`"${key}"`) &&
          entry.reason.includes('"--silent","run"') &&
          entry.reason.includes('evidence.stack.commands'),
      ),
      JSON.stringify(mixed.notRun),
    );
  }
});

test('Jest projects omit scripted members', () => {
  const files = {
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      devDependencies: { jest: '30.0.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'packages/a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'jest' } }),
    'packages/b/package.json': JSON.stringify({ name: 'b', scripts: { test: 'jest --runInBand' } }),
  };
  const result = planPure(files);
  assert.deepEqual(
    result.commands.map((c) => c.args!.slice(0, 4)),
    [
      ['workspace', 'a', 'run', 'test'],
      ['workspace', 'b', 'run', 'test'],
    ],
  );
  const mixed = planPure({
    ...files,
    'packages/c/package.json': '{"name":"c"}',
    'packages/c/jest.config.js': 'module.exports = {};',
  });
  assert.equal(mixed.commands.length, 3);
  const projects = mixed.commands[0]!.args!;
  assert.deepEqual(projects.slice(projects.indexOf('--projects')), ['--projects', 'packages/c']);
});

test('pnpm inline lists match block lists', () => {
  const plan = (packages: string) =>
    planPure({
      'package.json': JSON.stringify({ scripts: { test: 'pnpm -r test' } }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
      'pnpm-workspace.yaml': `packages: ${packages}\n`,
      'packages/a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'node --test' } }),
      'packages/b/package.json': JSON.stringify({ name: 'b', scripts: { test: 'node --test' } }),
      'apps/web/package.json': JSON.stringify({ name: 'web', scripts: { test: 'node --test' } }),
    });
  const block = plan("\n  - 'packages/*'\n  - apps/*\n  - '!packages/b'");
  assert.equal(block.commands.length, 2);
  assert.deepEqual(plan(`['packages/*', "apps/*", '!packages/b'] # members`), block);
  assert.deepEqual(plan(`[packages/*, apps/*, '!packages/b',]`), block);
  const invalid = preset({
    'package.json': '{}',
    'pnpm-workspace.yaml': "packages: ['packages/*]",
  });
  assert.match(String(invalid), /pnpm-workspace.yaml.*each pattern on its own line/u);
});

test('Mocha discovers plain test files', () => {
  const plan = (file: string) =>
    planPure({
      'package.json': JSON.stringify({ devDependencies: { mocha: '11.0.0' } }),
      'package-lock.json': NPM_LOCK_V3,
      [file]: 'it("adds", () => {});',
    });
  const named = plan('test/add.test.js');
  assert.deepEqual(named.commands[0]!.args!.slice(0, 2), ['--no-install', 'mocha']);
  for (const ext of ['js', 'mjs', 'cjs']) {
    assert.deepEqual(plan(`test/add.${ext}`), named);
  }
  for (const path of ['test/add.ts', 'test/unit/add.js', 'src/test/add.js']) {
    const result = plan(path);
    assert.deepEqual(result.commands, []);
  }
  const member = planPure({
    'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
    'packages/a/package.json': JSON.stringify({ devDependencies: { mocha: '11.0.0' } }),
    'packages/a/test/add.js': '',
  });
  assert.equal(member.commands[0]!.cwd, 'packages/a');
});

test('Bun types alone imply no tests', () => {
  for (const dep of ['@types/bun', 'bun-types']) {
    const files = {
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'bun.lock': '',
      'packages/a/package.json': JSON.stringify({ name: 'a', devDependencies: { [dep]: '1.2.0' } }),
    };
    const empty = planPure(files);
    assert.deepEqual(empty.commands, []);
    assert.deepEqual(empty.withoutTests, ['packages/a']);
    const tested = planPure({ ...files, 'packages/a/add.test.ts': '' });
    assert.equal(tested.commands[0]!.tool, 'bun');
  }
});

test('Only a scheduled Playwright alias can replace the default browser run', () => {
  for (const hook of ['', 'pree2e', 'poste2e']) {
    const result = planPure({
      'package.json': JSON.stringify({
        scripts: {
          test: 'node --test tests/*.test.ts',
          e2e: 'playwright test',
          ...(hook ? { [hook]: 'npm run build' } : {}),
        },
        devDependencies: { '@playwright/test': '1.50.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'playwright.config.ts':
        "export default {testDir:'./e2e',webServer:{command:'npm run dev',port:3000}};",
      'tests/cart.test.ts': "test('cart', () => {});",
      'e2e/home.spec.ts': "import { test } from '@playwright/test';",
    });
    assert.equal(result.commands.filter((command) => command.tool === 'node').length, 1);
    assert.equal(result.commands.filter((command) => command.reports === 'stdout').length, 0);
    const pwEntry = result.notRun?.find((entry) =>
      entry.reason.includes('evidence.stack.commands'),
    );
    assert.ok(pwEntry, `${hook}: ${JSON.stringify(result.notRun)}`);
    assert.ok(
      pwEntry.reason.includes(hook ? '"tool":"npx"' : '"tool":"npm"'),
      `${hook}: ${pwEntry.reason}`,
    );
    assert.equal(pwEntry.reason.includes('"e2e"'), !hook, `${hook}: ${pwEntry.reason}`);
  }
});
