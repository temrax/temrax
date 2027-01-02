// V1.482 (after the launch): missing Vitest hint in command-stack init (including chained scripts
// and workspace selectors before or after `run`), deliver --help value-only sentence,
// host-independent project-named .NET commands, and uppercase mvnw.CMD on Windows.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as dotnetCommands } from '../src/presets/dotnet.ts';
import { setupHint } from '../src/setup-hint.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import { commitAll } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('init warns when Vitest is not installed in a command-stack project and stays quiet once installed', async (t) => {
  const pkg = {
    name: 'demo',
    scripts: { test: 'vitest run' },
    devDependencies: { vitest: '4.1.10' },
  };
  const lock = {
    name: 'demo',
    lockfileVersion: 3,
    packages: {
      '': pkg,
      'node_modules/vitest': { version: '4.1.10', bin: { vitest: 'vitest.mjs' } },
    },
  };
  const baseFiles = {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify(pkg, null, 2) + '\n',
    'src/sum.test.js': 'import { test } from "vitest"; test("ok", () => {});\n',
  };

  const bin = join(makeHost(t).root, 'bin');
  mkdirSync(bin, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'npm.cmd'), '@echo off\r\n');
  } else {
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n');
    chmodSync(join(bin, 'npm'), 0o755);
  }
  const previousPath = process.env['PATH'];
  t.after(() => {
    if (previousPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = previousPath;
  });
  process.env['PATH'] = `${bin}${delimiter}${previousPath ?? ''}`;

  // Locked Vitest not installed -> cures.notInstalled(['vitest']).
  const locked = project(t, { ...baseFiles, 'package-lock.json': JSON.stringify(lock, null, 2) });
  const lockedRes = await locked.init();
  assert.equal(lockedRes.exit, EXIT.passed);
  assert.equal(lockedRes.answer.stack, 'command');
  assert.equal(lockedRes.answer.hint, cures.notInstalled(['vitest']));

  // Unlocked Vitest not installed -> cures.notFound(['vitest']).
  const unlocked = project(t, baseFiles);
  const unlockedRes = await unlocked.init();
  assert.equal(unlockedRes.exit, EXIT.passed);
  assert.equal(unlockedRes.answer.hint, cures.notFound(['vitest']));

  // Installed Vitest -> no missing-tool hint.
  mkdirSync(join(locked.folder, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(
    join(locked.folder, 'node_modules', 'vitest', 'package.json'),
    '{"name":"vitest"}\n',
  );
  const installedRes = await locked.init();
  assert.equal(installedRes.exit, EXIT.passed);
  assert.equal(installedRes.answer.hint, undefined);

  // Workspace member with Vitest and root lockfile (no root scripts, no node_modules anywhere).
  const rootPkg = {
    name: 'mono',
    private: true,
    workspaces: ['packages/*'],
  };
  const clientPkg = {
    name: '@mono/client',
    scripts: { test: 'vitest run' },
    devDependencies: { vitest: '4.1.10' },
  };
  const workspaceLock = {
    name: 'mono',
    lockfileVersion: 3,
    packages: {
      '': rootPkg,
      'packages/client': clientPkg,
      'node_modules/vitest': { version: '4.1.10', bin: { vitest: 'vitest.mjs' } },
    },
  };
  const workspaceFiles = {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify(rootPkg, null, 2) + '\n',
    'package-lock.json': JSON.stringify(workspaceLock, null, 2) + '\n',
    'packages/client/package.json': JSON.stringify(clientPkg, null, 2) + '\n',
    'packages/client/tax.test.js': 'import { test } from "vitest"; test("ok", () => {});\n',
  };
  const wsLocked = project(t, workspaceFiles);
  const wsRes = await wsLocked.init();
  assert.equal(wsRes.exit, EXIT.passed, JSON.stringify(wsRes.answer));
  assert.equal(wsRes.answer.stack, 'command');
  assert.equal(wsRes.answer.hint, cures.notInstalled(['vitest']));

  // Valid twin: hoisted Vitest in root node_modules satisfies the workspace member command.
  mkdirSync(join(wsLocked.folder, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(
    join(wsLocked.folder, 'node_modules', 'vitest', 'package.json'),
    '{"name":"vitest"}\n',
  );
  const wsInstalled = await wsLocked.init();
  assert.equal(wsInstalled.exit, EXIT.passed);
  assert.equal(wsInstalled.answer.hint, undefined);

  // Chained script (`npm run build && vitest run`) triggers the missing-Vitest warning too.
  const chainedPkg = {
    name: 'chained-demo',
    scripts: { build: 'tsc', test: 'npm run build && vitest run' },
    devDependencies: { vitest: '4.1.10' },
  };
  const chained = project(t, {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify(chainedPkg, null, 2) + '\n',
    'package-lock.json': JSON.stringify(lock, null, 2),
    'src/sum.test.js': 'import { test } from "vitest"; test("ok", () => {});\n',
  });
  const chainedRes = await chained.init();
  assert.equal(chainedRes.exit, EXIT.passed, JSON.stringify(chainedRes.answer));
  assert.equal(chainedRes.answer.hint, cures.notInstalled(['vitest']));
  mkdirSync(join(chained.folder, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(
    join(chained.folder, 'node_modules', 'vitest', 'package.json'),
    '{"name":"vitest"}\n',
  );
  const chainedInstalled = await chained.init();
  assert.equal(chainedInstalled.exit, EXIT.passed);
  assert.equal(chainedInstalled.answer.hint, undefined);

  // Workspace selector AFTER `run <script>` (`npm run test --workspace=packages/client -- ...`)
  // inspects the workspace member manifest even when the root manifest has no `test` script.
  const { root: wsAfterRoot, host: wsAfterHost } = makeHost(t);
  const afterFiles: Readonly<Record<string, string>> = {
    'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }),
    'package-lock.json': JSON.stringify(workspaceLock),
    'packages/client/package.json': JSON.stringify({
      name: 'client',
      scripts: { build: 'tsc', test: 'npm run build && vitest run' },
    }),
    'packages/client/tax.test.js': 'import { test } from "vitest"; test("ok", () => {});\n',
  };
  const afterProject = {
    paths: Object.keys(afterFiles).sort(),
    read: (path: string) => afterFiles[path] ?? null,
  };
  const afterCommands = [
    {
      name: 'client',
      tool: 'npm',
      args: ['run', 'test', '--workspace=packages/client', '--', '--reporter=junit'],
      format: 'junit-xml' as const,
      reports: [{ files: '{reports}/client.xml' }],
    },
  ];
  assert.equal(
    setupHint(
      { ...wsAfterHost, environment: { ...wsAfterHost.environment, PATH: bin } },
      wsAfterRoot,
      'command',
      afterCommands,
      [],
      afterProject,
    ),
    cures.notInstalled(['vitest']),
  );
  mkdirSync(join(wsAfterRoot, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(join(wsAfterRoot, 'node_modules', 'vitest', 'package.json'), '{"name":"vitest"}\n');
  assert.equal(
    setupHint(
      { ...wsAfterHost, environment: { ...wsAfterHost.environment, PATH: bin } },
      wsAfterRoot,
      'command',
      afterCommands,
      [],
      afterProject,
    ),
    null,
  );
});

test('deliver --help states that criteria take only the short value and not a sentence', async (t) => {
  const { host, lines } = makeHost(t);
  assert.equal(await run(['deliver', '--help'], host), EXIT.passed);
  assert.match(
    lines.at(-1)!,
    /Write the short value itself, not a sentence: Temrax compares it as text\./u,
  );
});

test('.NET preset names commands after each test project and disambiguates multi-target and duplicates', () => {
  const xunit = (tfms: string) =>
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>${tfms}</PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />
    <PackageReference Include="xunit" Version="2.9.0" />
  </ItemGroup>
</Project>`;
  const files: Readonly<Record<string, string>> = {
    'tests/Order.UnitTests/Order.UnitTests.csproj': xunit(
      '<TargetFramework>net8.0</TargetFramework>',
    ),
    'tests/Multi/Multi.csproj': xunit('<TargetFrameworks>net8.0;net9.0</TargetFrameworks>'),
    'tests/One/Shared.csproj': xunit('<TargetFramework>net8.0</TargetFramework>'),
    'tests/Two/Shared.csproj': xunit('<TargetFramework>net8.0</TargetFramework>'),
    'tests/Con/CON.csproj': xunit('<TargetFramework>net8.0</TargetFramework>'),
  };
  const answer = dotnetCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  assert.ok(typeof answer !== 'string', String(answer));
  assert.deepEqual(
    answer.commands.map((cmd) => cmd.name),
    ['dotnet-con', 'multi-net8-0', 'multi-net9-0', 'shared', 'order-unittests', 'shared-2'],
  );
  for (const cmd of answer.commands) {
    assert.match(
      cmd.name,
      /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)(?=.{1,32}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u,
    );
    assert.deepEqual(cmd.reports, [{ files: `{reports}/${cmd.name}.trx` }]);
  }

  // Multi-target naming is independent of the host OS: net8.0;net48 keeps `demo-net8-0` on Linux
  // as well as Windows even though net48 is skipped on Linux.
  const crossFiles: Readonly<Record<string, string>> = {
    'tests/Demo/Demo.csproj': xunit('<TargetFrameworks>net8.0;net48</TargetFrameworks>'),
  };
  const onLinux = dotnetCommands(
    { paths: Object.keys(crossFiles), read: (path) => crossFiles[path] ?? null },
    { platform: 'linux' },
  );
  const onWindows = dotnetCommands(
    { paths: Object.keys(crossFiles), read: (path) => crossFiles[path] ?? null },
    { platform: 'win32' },
  );
  assert.ok(typeof onLinux !== 'string' && typeof onWindows !== 'string');
  assert.deepEqual(
    onLinux.commands.map((cmd) => cmd.name),
    ['demo-net8-0'],
  );
  assert.deepEqual(
    onWindows.commands.map((cmd) => cmd.name),
    ['demo-net8-0', 'demo-net48'],
  );
});

test('uppercase mvnw.CMD works on Windows without falsely blocking', async (t) => {
  // Uppercase mvnw.CMD resolves on Windows when wrapper covers it, and missing twin still refuses.
  const { root, host } = makeHost(t);
  const repo = join(root, 'maven-cap');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'pom.xml': '<project/>',
    mvnw: '#!/bin/sh\n',
    'mvnw.CMD': '@echo off\r\n',
  });
  const base = git(repo, ['rev-parse', 'HEAD']);
  const winHost = { ...host, platform: 'win32' as const };
  const target = { repository: repo, git: gitPath() };
  const command = {
    name: 'maven',
    tool: './mvnw',
    wrapper: ['mvnw', 'mvnw.CMD'],
    args: ['verify'],
    format: 'junit-xml',
    reports: [{ files: '{module}/target/surefire-reports/TEST-*.xml' }],
  } as const;
  const resolved = resolveConfiguredCommand({
    host: winHost,
    candidate: target,
    command,
    head: base,
    tree: ['pom.xml', 'mvnw', 'mvnw.CMD'],
    environment: {},
    state: join(root, 'state'),
  });
  const runnable = JSON.parse(resolved.args[1]!) as { start: string };
  assert.equal(runnable.start, './mvnw.CMD');

  // Refusal twin: without any Windows twin, Windows still refuses with tool_missing.
  const posixRepo = join(root, 'maven-posix-only');
  mkdirSync(posixRepo);
  git(posixRepo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(posixRepo, { 'pom.xml': '<project/>', mvnw: '#!/bin/sh\n' });
  const posixBase = git(posixRepo, ['rev-parse', 'HEAD']);
  const posixCmd = { ...command, wrapper: ['mvnw'] };
  assert.throws(
    () =>
      resolveConfiguredCommand({
        host: winHost,
        candidate: { repository: posixRepo, git: gitPath() },
        command: posixCmd,
        head: posixBase,
        tree: ['pom.xml', 'mvnw'],
        environment: {},
        state: join(root, 'state'),
      }),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'stop' in error &&
      error.stop === 'tool_missing',
  );
});
