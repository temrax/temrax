import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reportPackageManagerChange } from '../src/changed-package-manager.ts';
import { run } from '../src/cli.ts';
import { project } from './support/init-project.ts';
import { gitPath, makeHost, makeWorld } from './support/world.ts';

const command = {
  name: 'billing',
  tool: 'npm',
  args: [
    '--workspace=modules/billing',
    'run',
    'test',
    '--',
    '--test-reporter=junit',
    '--test-reporter-destination={reports}/billing.xml',
  ],
  format: 'junit-xml',
  reports: [{ files: '{reports}/billing.xml' }],
} as const;

const config = {
  schemaVersion: 10,
  evidence: {
    verify: { effectLevel: 'required' },
    stack: { adapter: 'command', commands: [command] },
  },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

test('the package manager change is visible even when the old tool is gone', async (t) => {
  const { repository, base, host, output, lines } = makeWorld(t, {
    config,
    personal: null,
    candidateFiles: {
      'package.json': JSON.stringify({ packageManager: 'pnpm@11.9.0' }),
      'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
    },
  });
  const isolated = { ...host, environment: { ...host.environment, PATH: '' } };
  const plan = join(repository, 'temrax.config.json');
  const saved = readFileSync(plan);
  for (const operation of ['check', 'run']) {
    output.stderr = '';
    const exit = await run(
      [
        'verify',
        operation,
        '--repository',
        repository,
        '--git',
        gitPath(),
        ...(operation === 'run' ? ['--base', base] : []),
      ],
      isolated,
    );
    assert.notEqual(exit, 0);
    assert.match(lines.at(-1)!, /tool_missing/u);
    assert.match(output.stderr, /package manager.*npm.*pnpm/iu, lines.at(-1));
    assert.match(output.stderr, /temrax.*init --json.*default branch.*evidence\.stack\.commands/u);
    assert.deepEqual(readFileSync(plan), saved);
  }
});

test('npm, pnpm and Yarn need a matching declaration and lockfile in the command folder', (t) => {
  const { root, host, output } = makeHost(t, null);
  const managers = [
    ['npm', 'npm@11.9.0', 'package-lock.json'],
    ['pnpm', 'pnpm@11.9.0', 'pnpm-lock.yaml'],
    ['yarn', 'yarn@1.22.22', 'yarn.lock'],
  ] as const;
  for (const [current, packageManager, lock] of managers) {
    const dir = join(root, current);
    mkdirSync(dir);
    const notice = (tool: string) => {
      output.stderr = '';
      const cmd = { ...command, tool, cwd: current };
      reportPackageManagerChange(host, root, [cmd, { ...cmd, name: 'desk' }]);
      return output.stderr;
    };
    const file = join(dir, 'package.json');
    writeFileSync(file, JSON.stringify({ packageManager }));
    for (const [tool] of managers) assert.equal(notice(tool), '');
    writeFileSync(join(dir, lock), '');
    for (const [tool] of managers) {
      const text = notice(tool);
      if (tool === current) assert.equal(text, '');
      else {
        assert.ok(text.includes(`plan calls ${tool} and the project now uses ${current}`));
        assert.equal(text.split('init --json').length, 2);
      }
    }
    assert.equal(notice('node'), '');
    for (const invalid of ['{', '{}', '{"packageManager":"bun@1.3.3"}']) {
      writeFileSync(file, invalid);
      assert.equal(notice('npm'), '');
    }
  }
});

test('setup shows the new workspace invocation without replacing the saved one', async (t) => {
  const app = project(t, {
    'temrax.config.json': JSON.stringify(config),
    'package.json': JSON.stringify({ name: 'shop', private: true, packageManager: 'pnpm@11.9.0' }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'pnpm-workspace.yaml': "packages:\n  - 'modules/*'\n",
    'modules/billing/package.json': JSON.stringify({
      name: 'billing',
      scripts: { test: 'node --test' },
    }),
    'modules/billing/total.test.js': "require('node:test')('total', () => {});\n",
  });
  const { exit, answer } = await app.init('--json');
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.deepEqual(app.commands(), [command]);
  assert.match(answer.hint, /detectedCommands.*evidence\.stack\.commands/u);
  assert.equal(answer.commands[0].tool, 'npm');
  assert.equal(answer.detectedCommands?.[0]?.tool, 'pnpm', JSON.stringify(answer));
  assert.ok(answer.detectedCommands[0].args.includes('./modules/billing'));
  assert.ok(answer.detectedCommands[0].reports.length);
  assert.equal((await app.init()).answer.detectedCommands, undefined);
});
