import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { projectFiles, recognizedCommands } from '../src/commands/setup.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, dotnetSetupNotes } from '../src/presets/dotnet.ts';
import { findProjects } from '../src/presets/index.ts';
import { makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const project = (kind: string) =>
  readFileSync(new URL(`./fixtures/reports/dotnet/${kind}.csproj`, import.meta.url), 'utf8');
const library = '<Project Sdk="Microsoft.NET.Sdk"/>';
const native = '{"test":{"runner":"Microsoft.Testing.Platform"}}';
const setup = (files: Files) =>
  commands({ paths: Object.keys(files).sort(), read: (file) => files[file] ?? null });
function configured(files: Files) {
  const answer = setup(files);
  if (typeof answer === 'string') assert.fail(answer);
  return answer;
}

test('the SDK templates use VSTest by default, including the MSTest package', async (t) => {
  for (const kind of ['xunit', 'nunit', 'mstest']) {
    const { commands } = JSON.parse(await initialize(t, { 'Demo.csproj': project(kind) })).evidence
      .stack;
    assert.deepEqual(commands, [
      {
        name: 'dotnet-1',
        tool: 'dotnet',
        format: 'trx',
        args: [
          'test',
          './Demo.csproj',
          '-f',
          'net10.0',
          '--no-restore',
          '--disable-build-servers',
          '--results-directory',
          '{reports}',
          '--logger',
          'trx;LogFileName=dotnet-1.trx',
        ],
        reports: [{ files: '{reports}/dotnet-1.trx' }],
      },
    ]);
  }
});

test('a C# pass cannot stand in for F# or Visual Basic tests in the same solution', async (t) => {
  const files = {
    'App.sln': '',
    'tests/A/A.csproj': project('xunit'),
    'tests/B/B.fsproj': project('xunit'),
    'tests/C/C.vbproj': project('xunit'),
    'src/Library.fsproj': library,
  };
  const { commands } = JSON.parse(await initialize(t, files)).evidence.stack;
  assert.equal(commands.length, 3);
  for (const [index, path] of ['A/A.csproj', 'B/B.fsproj', 'C/C.vbproj'].entries()) {
    assert.equal(commands[index].args[1], './tests/' + path);
    assert.deepEqual(commands[index].reports, [{ files: `{reports}/dotnet-${index + 1}.trx` }]);
  }
  const unsupported = setup({ ...files, 'tests/B/B.fsproj': project('native') });
  assert.ok(typeof unsupported === 'string' && unsupported.includes('tests/B/B.fsproj'));
});

test('a second test project gets a command or a named refusal before setup writes files', async (t) => {
  const files = { 'App.sln': '', 'tests/A/A.csproj': project('xunit') };
  const settings = await initialize(t, { ...files, 'tests/B/B.fsproj': project('xunit') });
  const { commands } = JSON.parse(settings).evidence.stack;
  assert.equal(commands.length, 2);
  assert.equal(commands[0].args[1], './tests/A/A.csproj');
  assert.equal(commands[1].args[1], './tests/B/B.fsproj');

  const { root, host, lines } = makeHost(t);
  const folder = makeRepository(root, {
    ...files,
    'tests/B/B.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="TUnit" /></ItemGroup></Project>',
  });
  assert.equal(await run(['init', '--repository', folder], host), EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.ok(answer.message.includes('tests/B/B.csproj'));
  assert.match(answer.message, /TUnit/u);
  assert.ok(!existsSync(join(folder, 'temrax.config.json')));
  assert.ok(!existsSync(join(folder, 'AGENTS.md')));
});

test('split framework packages cannot disappear beside a passing project', () => {
  const sdk = (...packages: string[]) =>
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup><ItemGroup>' +
    packages.map((name) => `<PackageReference Include="${name}"/>`).join('') +
    '</ItemGroup></Project>';
  const first = { 'tests/A.csproj': project('xunit') };
  for (const references of [
    ['TUnit.Engine', 'TUnit.Assertions'],
    ['TUnit.Engine'],
    ['tunit.core'],
    ['TUnit.Assertions'],
  ]) {
    const result = setup({ ...first, 'tests/B.csproj': sdk(...references) });
    assert.ok(typeof result === 'string' && /B\.csproj.*TUnit/u.test(result));
  }
  for (const name of [
    'xunit',
    'NUnit',
    'MSTest.TestFramework',
    'xunit.v3.mtp-v1',
    'xunit.v3.mtp-v2',
  ]) {
    const projects = { ...first, 'tests/B.csproj': sdk(name) };
    assert.equal(configured(projects).commands.length, 2);
  }
  for (const name of ['xunit.v3.mtp-v1', 'xunit.v3.mtp-v2']) {
    const result = setup({ 'global.json': native, 'tests/B.csproj': sdk(name) });
    assert.ok(typeof result === 'string' && /B\.csproj.*TrxReport/u.test(result));
    const accepted = configured({
      'global.json': native,
      'tests/B.csproj': sdk(name, 'Microsoft.Testing.Extensions.TrxReport'),
    });
    assert.equal(accepted.commands.length, 1);
    assert.ok(accepted.commands[0]!.args?.includes('--report-trx'));
  }
});

test('SDK fixtures in another stack do not introduce a .NET project', async (t) => {
  const fixtures = Object.fromEntries(
    ['testdata', 'third_party', 'docs', '__tests__', 'test', 'tests'].map((folder) => [
      `pkg/nuget/${folder}/Demo.csproj`,
      project('xunit'),
    ]),
  );
  assert.deepEqual(
    findProjects(['go.mod', ...Object.keys(fixtures)]).map(({ preset }) => preset.title),
    ['Go'],
  );
  const node = { 'package.json': '{}' };
  assert.equal(await initialize(t, { ...node, ...fixtures }), await initialize(t, node));
});

test('without a solution a test folder still contributes its own SDK project', async (t) => {
  const files = {
    'src/A.Tests/A.csproj': project('xunit'),
    'tests/B.Tests/B.fsproj': project('nunit'),
  };
  const settings = JSON.parse(await initialize(t, files));
  assert.equal(settings.schemaVersion, 10);
  const { commands } = settings.evidence.stack;
  assert.equal(commands.length, 2);
  assert.equal(commands[0].cwd, 'src/A.Tests');
  assert.equal(commands[0].args[1], './A.csproj');
  assert.equal(commands[1].cwd, 'tests/B.Tests');
  assert.equal(commands[1].args[1], './B.fsproj');
});

test('SDK discovery skips the documented copies with and without a solution', async (t) => {
  const folders = [
    'bin',
    'obj',
    'node_modules',
    'vendor',
    'fixtures',
    'example',
    'examples',
    'sample',
    'samples',
    'third_party',
    'testdata',
    '__tests__',
    'docs',
  ];
  const files = {
    ...Object.fromEntries(folders.map((folder) => [folder + '/Copy.fsproj', project('nunit')])),
    'src/A.csproj': project('xunit'),
  };
  for (const tree of [files, { ...files, 'App.sln': '' }]) {
    const { commands } = JSON.parse(await initialize(t, tree)).evidence.stack;
    assert.equal(commands.length, 1);
    assert.match(commands[0].args[1], /\/A\.csproj$/u);
  }
});

test('a shared test package reference counts beside directly declared SDK projects', () => {
  const { commands } = configured({
    'App.sln': '',
    'src/App.csproj': library,
    'tests/A.csproj': project('xunit'),
    'tests/B/B.fsproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
    'tests/B/Directory.Build.props':
      '<Project><ItemGroup><PackageReference Include="NUnit3TestAdapter"/></ItemGroup></Project>',
    'tests/C.vbproj': project('mstest'),
  });
  assert.deepEqual(
    commands.map((command) => command.args?.[1]),
    ['./tests/A.csproj', './tests/B/B.fsproj', './tests/C.vbproj'],
  );
  for (const [index, command] of commands.entries()) {
    assert.equal(command.tool, 'dotnet');
    assert.equal(command.format, 'trx');
    assert.equal(command.wrapper, undefined);
    assert.deepEqual(command.reports, [{ files: `{reports}/dotnet-${index + 1}.trx` }]);
  }
});

test('each target needs a separate report, including targets from shared properties', async (t) => {
  const multi = project('xunit').replace(
    '<TargetFramework>net10.0</TargetFramework>',
    '<TargetFrameworks>net8.0;net9.0</TargetFrameworks>',
  );
  const pair = JSON.parse(await initialize(t, { 'Demo.csproj': multi })).evidence.stack.commands;
  assert.deepEqual([pair[0].args[3], pair[1].args[3]], ['net8.0', 'net9.0']);
  assert.equal(pair.length, 2);
  assert.notDeepEqual(pair[0].reports, pair[1].reports);
  const { commands } = configured({
    'Directory.Build.props':
      '<Project><PropertyGroup><TargetFrameworks>net8.0;net10.0</TargetFrameworks></PropertyGroup></Project>',
    'Example.csproj': project('xunit').replace('<TargetFramework>net10.0</TargetFramework>', ''),
  });
  assert.deepEqual(
    commands.map((entry) => entry.args?.[3]),
    ['net8.0', 'net10.0'],
  );
  assert.notDeepEqual(commands[0]!.reports, commands[1]!.reports);
});

test('only explicit native platform selection with a TRX extension gets platform arguments', async (t) => {
  const files = { 'global.json': native, 'Demo.csproj': project('native') };
  const args = [
    'test',
    '--project',
    './Demo.csproj',
    '-f',
    'net10.0',
    '--no-restore',
    '-p:UseSharedCompilation=false',
    '--results-directory',
    '{reports}',
    '--report-trx',
    '--report-trx-filename',
    'dotnet-1.trx',
  ];
  const [command] = JSON.parse(await initialize(t, files)).evidence.stack.commands;
  assert.deepEqual(command.args, args);
  assert.deepEqual(command.reports, [{ files: '{reports}/dotnet-1.trx' }]);
  const addReference = project('mstest').replace(
    '</ItemGroup>',
    '<PackageReference Include="Microsoft.Testing.Extensions.TrxReport"/></ItemGroup>',
  );
  assert.deepEqual(configured({ ...files, 'Demo.csproj': addReference }).commands[0]!.args, args);
  for (const [change, reason] of [
    [{ 'Demo.csproj': project('nunit') }, 'TrxReport'],
    [{ 'global.json': '{"test":{"runner":"other"}}' }, 'test.runner'],
    [
      { 'global.json': '{"test":{"runner":"VSTest","runner":"Microsoft.Testing.Platform"}}' },
      'test.runner',
    ],
    [{ 'global.json': '{}' }, 'MSTest.Sdk'],
    [
      {
        'Demo.csproj': project('native').replace(
          '</PropertyGroup>',
          '<TestingExtensionsProfile>None</TestingExtensionsProfile></PropertyGroup>',
        ),
      },
      'TrxReport',
    ],
    [{ 'Demo.csproj': project('native').replace('net10.0', '$(Framework)') }, 'TargetFramework'],
    [
      {
        'Directory.Build.props':
          '<Project><PropertyGroup><UseVSTest>true</UseVSTest></PropertyGroup></Project>',
      },
      'UseVSTest',
    ],
  ] as const) {
    const result = setup({ ...files, ...change });
    assert.ok(
      typeof result === 'string' && result.includes('Demo.csproj') && result.includes(reason),
      String(result),
    );
  }
});

test('a library and an unrelated solution contribute no test commands', () => {
  const examples: Files[] = [
    { 'Library.csproj': library },
    {
      'Helper.csproj':
        '<Project Sdk="MSTest.Sdk"><PropertyGroup><IsTestApplication>false</IsTestApplication></PropertyGroup></Project>',
    },
    { 'Native.sln': 'Native.vcxproj' },
    {
      'Sample.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><!-- <IsTestProject>true</IsTestProject> --></Project>',
    },
  ];
  for (const files of examples) assert.deepEqual(configured(files).commands, []);
});

async function initialize(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, files);
  writeFileSync(join(repository, 'Untracked.csproj'), project('xunit'));
  const trap = join(root, process.platform === 'win32' ? 'dotnet.cmd' : 'dotnet');
  writeFileSync(
    trap,
    process.platform === 'win32'
      ? '@echo started > "%~f0.started"'
      : '#!/bin/sh\ntouch "$0.started"\n',
  );
  chmodSync(trap, 0o755);
  const exit = await run(['init', '--repository', repository], {
    ...host,
    environment: {
      ...host.environment,
      PATH: [root, host.environment.PATH].join(delimiter),
      NUGET_PACKAGES: join(root, 'cache'),
      NuGetPackageSourceCredentials_Feed: 'canary',
      VSS_NUGET_EXTERNAL_FEED_ENDPOINTS: 'canary',
    },
  });
  assert.equal(exit, EXIT.passed, lines.at(-1));
  assert.ok(!existsSync(trap + '.started'));
  assert.ok(!existsSync(join(repository, 'started')));
  assert.ok(!existsSync(join(repository, 'tests', 'started')));
  const settings = readFileSync(join(repository, 'temrax.config.json'), 'utf8');
  assert.doesNotMatch(
    settings + lines.at(-1),
    /canary|NuGetPackageSourceCredentials_|VSS_NUGET_EXTERNAL_FEED_ENDPOINTS/iu,
  );
  if (!JSON.parse(settings).evidence.stack?.commands)
    assert.equal(JSON.parse(lines.at(-1)!).notCovered, undefined);
  return settings;
}

test('an unsupported runner names the project and setting before setup writes files', async (t) => {
  const demo = project('xunit');
  const bridge = (value: string) =>
    demo.replace(
      '</PropertyGroup>',
      `<TestingPlatformDotnetTestSupport>${value}</TestingPlatformDotnetTestSupport></PropertyGroup>`,
    );
  for (const [files, reason] of [
    [{ 'global.json': '{' }, 'test.runner'],
    [{ 'global.json': '{"test":{"runner":"other"}}' }, 'test.runner'],
    [{ 'global.json': '{"test":{"runner":1}}' }, 'test.runner'],
    [{ 'global.json': native }, 'TrxReport'],
    [{ 'Demo.csproj': bridge('true') }, 'TestingPlatformDotnetTestSupport'],
    [{ 'Demo.csproj': bridge('$(UseBridge)') }, 'TestingPlatformDotnetTestSupport'],
  ] as const) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, { 'Demo.csproj': demo, ...files });
    assert.equal(await run(['init', '--repository', folder], host), EXIT.refused);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.refusal, 'stack_unsupported');
    assert.match(answer.message, /Demo\.csproj/u);
    assert.ok(answer.message.includes(reason), answer.message);
    assert.ok(!existsSync(join(folder, 'temrax.config.json')));
    assert.ok(!existsSync(join(folder, 'AGENTS.md')));
  }
});

test('a solution or library alone refuses setup without changing the checkout', async (t) => {
  const examples: Files[] = [{ 'App.sln': '' }, { 'Library.csproj': library }];
  for (const files of examples) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, files);
    assert.equal(await run(['init', '--repository', folder], host), EXIT.refused);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.refusal, 'stack_unknown');
    assert.match(answer.message, /\.NET.*no test/u);
    assert.ok(!existsSync(join(folder, 'temrax.config.json')));
  }
});

test('setup without Git sees a root SDK project', async (t) => {
  const { root, host } = makeHost(t);
  writeFileSync(join(root, 'Demo.csproj'), project('xunit'));
  const files = await projectFiles(host, root);
  assert.equal(files.committed, false);
  assert.deepEqual(
    recognizedCommands(root, files.paths, null).setup?.commands,
    configured({ 'Demo.csproj': project('xunit') }).commands,
  );
});

test('a mixed checkout keeps the Node test and the service-relative C# project', async (t) => {
  const settings = await initialize(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'service/Demo.csproj': project('xunit'),
    'service/nuget.config':
      '<configuration><packageSourceCredentials><Feed><add key="ClearTextPassword" value="canary" /></Feed></packageSourceCredentials></configuration>',
  });
  const stack = JSON.parse(settings).evidence.stack;
  assert.ok(
    stack.environment.includes('NUGET_PACKAGES') &&
      stack.environment.includes('DOTNET_ROOT') &&
      stack.environment.includes('MSBUILDDISABLENODEREUSE') &&
      stack.environment.includes('DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER'),
  );
  assert.equal(stack.commands.length, 2);
  assert.deepEqual(
    stack.commands.find((entry: { tool: string }) => entry.tool === 'node'),
    {
      name: 'javascript',
      tool: 'node',
      args: [
        '--test-reporter=junit',
        '--test-reporter-destination={reports}/node.xml',
        '--test',
        'test/**/*.test.js',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/node.xml' }],
    },
  );
  assert.deepEqual(
    stack.commands.find((entry: { tool: string }) => entry.tool === 'dotnet'),
    { ...configured({ 'Demo.csproj': project('xunit') }).commands[0], cwd: 'service' },
  );
});

test('init configures both tracked test projects without starting the SDK or evaluating a build target', async (t) => {
  const settings = await initialize(t, {
    'Shop.slnx':
      '<Solution><Project Path="Shop.csproj"/><Project Path="tests/Order Tests.csproj"/><Project Path="tests/Tax.csproj"/></Solution>',
    'Shop.csproj': library,
    'tests/Order Tests.csproj': project('xunit'),
    'tests/Tax.csproj': project('nunit'),
    'global.json': '{"sdk":{"version":"10.0.100"}}',
    'Directory.Build.props':
      '<Project><Target Name="Probe" BeforeTargets="Build"><Exec Command="echo started &gt; started" /></Target></Project>',
  });
  const expected = configured({
    'tests/Order Tests.csproj': project('xunit'),
    'tests/Tax.csproj': project('nunit'),
  });
  assert.equal(expected.commands.length, 2);
  assert.deepEqual(JSON.parse(settings).evidence.stack, { adapter: 'command', ...expected });
  assert.match(settings, /\.\/tests\/Order Tests\.csproj/u);
  assert.match(settings, /\.\/tests\/Tax\.csproj/u);
});

test('Framework targets require Windows and get separate VSTest reports beside a modern target', () => {
  for (const target of ['net462', 'net47', 'net471', 'net472', 'net48', 'net481']) {
    const files = {
      'Sale.csproj': project('xunit').replace(
        '<TargetFramework>net10.0</TargetFramework>',
        '<TargetFrameworks>' + target + ';net8.0</TargetFrameworks>',
      ),
    };
    if (process.platform !== 'win32') {
      const answer = configured(files);
      assert.equal(answer.commands.length, 1);
      assert.equal(answer.commands[0]!.args?.[3], 'net8.0');
      assert.deepEqual(answer.notRun, [
        {
          folder: '.',
          file: 'Sale.csproj',
          reason: `leaves out target framework "${target}" (requires Windows and VSTest; this setup was made on ${process.platform === 'darwin' ? 'macOS' : 'Linux'})`,
        },
      ]);
      continue;
    }
    const { commands } = configured(files);
    assert.equal(commands.length, 2);
    const expected = [target, 'net8.0'];
    for (const [index, command] of commands.entries()) {
      assert.equal(command.tool, 'dotnet');
      assert.equal(command.format, 'trx');
      assert.deepEqual(command.args, [
        'test',
        './Sale.csproj',
        '-f',
        expected[index],
        '--no-restore',
        '--disable-build-servers',
        '--results-directory',
        '{reports}',
        '--logger',
        'trx;LogFileName=' + command.name + '.trx',
      ]);
      assert.deepEqual(command.reports, [{ files: '{reports}/' + command.name + '.trx' }]);
    }
    assert.notEqual(commands[0]!.name, commands[1]!.name);
  }
});

test('Framework setup only selects supported VSTest targets', () => {
  for (const target of ['net40', 'net461', 'net480', 'net489', 'net48-windows']) {
    const refusal = setup({ 'Old.csproj': project('xunit').replace('net10.0', target) });
    assert.ok(typeof refusal === 'string' && refusal.includes('Old.csproj'));
  }
  const nativeProject = project('xunit')
    .replace('net10.0', 'net48')
    .replace(
      '</ItemGroup>',
      '<PackageReference Include="Microsoft.Testing.Extensions.TrxReport" /></ItemGroup>',
    );
  const refused = setup({ 'global.json': native, 'Native.csproj': nativeProject });
  assert.ok(
    typeof refused === 'string' && refused.includes('Native.csproj') && refused.includes('VSTest'),
  );
  if (process.platform === 'win32') {
    const files = { 'Tax.csproj': project('mstest').replace('net10.0', 'net48') };
    assert.equal(configured(files).commands[0]!.args?.[3], 'net48');
  }
});

test('classic test assemblies and packages are named beside a working project', () => {
  const classic = (items: string) =>
    '<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">' +
    '<PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup>' +
    '<ItemGroup>' +
    items +
    '</ItemGroup></Project>';
  const files = {
    'App.csproj': project('xunit'),
    'Old/Library.csproj': classic('<Reference Include="System" />'),
  };
  assert.equal(configured(files).commands.length, 1);
  for (const include of [
    'nunit.framework, Version=3.4.1.0',
    'xunit.core',
    'Microsoft.VisualStudio.QualityTools.UnitTestFramework',
    'Microsoft.VisualStudio.TestPlatform.TestFramework',
  ]) {
    const refusal = setup({
      ...files,
      'Tests/Old.csproj': classic('<Reference Include="' + include + '" />'),
    });
    assert.ok(
      typeof refusal === 'string' &&
        refusal.includes('Tests/Old.csproj') &&
        refusal.includes('./test-framework.cmd'),
    );
  }
  for (const id of ['NUnit', 'MSTest.TestFramework', 'xunit']) {
    const refusal = setup({
      ...files,
      'Tests/Old.csproj': classic(''),
      'Tests/packages.config': '<packages><package id="' + id + '" version="1.0" /></packages>',
    });
    assert.ok(typeof refusal === 'string' && refusal.includes('Tests/Old.csproj'));
  }
});

test('classic refusal beside Node gives a working explicit setup line for a tracked wrapper', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = makeRepository(root, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'test/sum.test.js': '',
    'old/Legacy.csproj': '<Project><ItemGroup><Reference Include="xunit" /></ItemGroup></Project>',
    'old/LegacyTest.cs': '',
    'old/MoreTest.cs': '',
    'test-framework.cmd': '@exit /b 1',
  });
  assert.equal(await run(['init', '--repository', folder], host), EXIT.refused);
  const refusal = JSON.parse(lines.at(-1)!);
  assert.equal(refusal.refusal, 'stack_unsupported');
  assert.match(refusal.message, /Legacy\.csproj/u);
  const command = './test-framework.cmd {reports}';
  const reports = '{reports}/tests.trx';
  assert.ok(
    refusal.message.includes(
      'temrax init --test-command "' +
        command +
        '" --test-format trx --test-reports "' +
        reports +
        '"',
    ),
  );
  assert.equal(existsSync(join(folder, 'temrax.config.json')), false);
  assert.equal(
    await run(
      [
        'init',
        '--repository',
        folder,
        '--test-command',
        command,
        '--test-format',
        'trx',
        '--test-reports',
        reports,
      ],
      host,
    ),
    0,
  );
  const entry = JSON.parse(readFileSync(join(folder, 'temrax.config.json'), 'utf8')).evidence.stack
    .commands[0];
  assert.equal(entry.tool, './test-framework.cmd');
  assert.deepEqual(entry.wrapper, ['test-framework.cmd']);
  assert.deepEqual(entry.args, ['{reports}']);
  assert.deepEqual(entry.reports, [{ files: reports }]);
});

test('project targets override shared defaults even when the same value appears twice', () => {
  for (const target of ['net8.0', 'net10.0']) {
    const files = {
      'tests/Directory.Build.props':
        '<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
      'tests/Shop/Shop.csproj': project('xunit').replace('net10.0', target),
    };
    assert.equal(configured(files).commands[0]!.args?.[3], target);
  }
});

test('uncertain test metadata names the decision before asking for a TRX report', () => {
  const csproj = (spec: string) =>
    setup({
      'Demo.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>${spec}</Project>`,
    });
  const sdk = '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk"/></ItemGroup>';
  const conditional = csproj(
    sdk.replace('<PackageReference', '<PackageReference Condition="check"'),
  );
  assert.ok(typeof conditional === 'string');
  assert.match(
    conditional,
    /conditional PackageReference.*target framework.*configuration.*property.*TRX/u,
  );
  const platform = csproj(
    sdk.replace('<ItemGroup>', `<ItemGroup Condition="$([MSBuild]::IsOSPlatform('Windows'))">`),
  );
  assert.ok(typeof platform === 'string');
  assert.match(platform, /operating system.*--test-format trx/u);
  const unknown = csproj(
    '<PropertyGroup><IsTestProject>$(TestFlag)</IsTestProject></PropertyGroup>' + sdk,
  );
  assert.ok(typeof unknown === 'string');
  assert.match(unknown, /IsTestProject.*true.*false.*--test-format trx/u);
  const known = csproj('<PropertyGroup><IsTestProject>true</IsTestProject></PropertyGroup>' + sdk);
  assert.ok(typeof known !== 'string');
  assert.equal(known.commands.length, 1);
});

test('a conditional test flag in shared props names its source and the affected test project', () => {
  const files = {
    'Directory.Build.props':
      '<Project><PropertyGroup><IsTestProject Condition="check">true</IsTestProject></PropertyGroup></Project>',
    'AppHost/AppHost.csproj': library,
  };
  assert.equal(configured(files).commands.length, 0);
  const refusal = setup({ ...files, 'test/Shop.Test.csproj': project('xunit') });
  assert.ok(typeof refusal === 'string');
  assert.match(refusal, /Shop\.Test\.csproj.*Directory\.Build\.props.*IsTestProject/u);
  assert.doesNotMatch(refusal, /AppHost/u);
  const override = project('xunit').replace(
    '<PropertyGroup>',
    '<PropertyGroup><IsTestProject>true</IsTestProject>',
  );
  assert.equal(configured({ ...files, 'test/Shop.Test.csproj': override }).commands.length, 1);
});

test('a literal parent import supplies a target to tests but a packable NUnit helper is a library', () => {
  const sdk = (extra: string) =>
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="NUnit"/></ItemGroup>' +
    extra +
    '</Project>';
  const pack = '<PropertyGroup><IsPackable>true</IsPackable></PropertyGroup>';
  const testSdk = '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup>';
  const files = {
    'Directory.Build.props':
      '<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>',
    'tests/Common/Common.csproj': sdk(pack),
    'tests/Suite/Suite.csproj': sdk(pack + testSdk),
  };
  for (const args of [
    'Directory.Build.props, $(MSBuildThisFileDirectory)..',
    "'Directory.Build.props', '$(MSBuildThisFileDirectory)../'",
  ]) {
    const properties =
      '<Project><Import Project="$([MSBuild]::GetPathOfFileAbove(' +
      args +
      '))"/><PropertyGroup><IsPackable>false</IsPackable></PropertyGroup></Project>';
    const answer = configured({ ...files, 'tests/Directory.Build.props': properties });
    assert.equal(answer.commands.length, 1);
    assert.deepEqual(answer.commands[0]!.args?.slice(1, 4), [
      './tests/Suite/Suite.csproj',
      '-f',
      'net11.0',
    ]);
  }
  const refusal = setup({
    ...files,
    'tests/Directory.Build.props': '<Project><Import Project="$(Unknown)" /></Project>',
  });
  assert.ok(typeof refusal === 'string' && refusal.includes('Suite.csproj'));
});

test('untracked tests and a stray solution leave standard setup byte-identical', async (t) => {
  for (const [files, python] of [
    [{ 'package.json': '{}' }, false],
    [{ 'package.json': '{}', 'Native.sln': '', 'Library.csproj': library }, false],
    [{ 'pyproject.toml': '' }, true],
  ] as const) {
    const expected = {
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        ...(python ? { stack: { adapter: 'python' } } : {}),
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    };
    assert.equal(await initialize(t, files), JSON.stringify(expected, null, 2) + '\n');
  }
});

test('large .NET repositories index paths and parse shared props once', () => {
  const files: Record<string, string> = {
    'Shop.sln': '',
    'Directory.Build.props':
      '<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
    'tests/Core/Core.csproj': project('xunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '',
    ),
  };
  for (let i = 0; i < 1500; i++) {
    files[`src/Lib${i}/Lib${i}.csproj`] = library;
    for (let j = 0; j < 10; j++) files[`src/Lib${i}/File${j}.cs`] = '';
  }
  const paths = Object.keys(files).sort();
  let propsReads = 0;
  const started = performance.now();
  const answer = commands({
    paths,
    read: (file) => {
      if (file === 'Directory.Build.props') propsReads++;
      return files[file] ?? null;
    },
  });
  const elapsedMs = performance.now() - started;
  if (typeof answer === 'string') assert.fail(answer);
  assert.equal(answer.commands.length, 1);
  assert.equal(answer.commands[0]!.args?.[1], './tests/Core/Core.csproj');
  assert.equal(propsReads, 1);
  assert.ok(
    elapsedMs < 2000,
    `expected indexed scan under 2000 ms, got ${elapsedMs.toFixed(1)} ms`,
  );
});

test('MTP refusal without TrxReport gives the exact dotnet add command only for plain paths', () => {
  // Real-world khellang/Scrutor v7.0.0 shape: MTP v2 runner without TrxReport extension.
  const scrutor =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
    '<ItemGroup><PackageReference Include="xunit.v3.mtp-v2" /></ItemGroup></Project>';
  const refusal = setup({
    'global.json': native,
    'test/Scrutor.Tests/Scrutor.Tests.csproj': scrutor,
  });
  assert.equal(typeof refusal, 'string');
  assert.match(String(refusal), /commit.*temrax init again/iu);
  assert.match(
    refusal as string,
    /`dotnet add test\/Scrutor\.Tests\/Scrutor\.Tests\.csproj package Microsoft\.Testing\.Extensions\.TrxReport`/u,
  );
  const withReport = scrutor.replace(
    '</ItemGroup>',
    '<PackageReference Include="Microsoft.Testing.Extensions.TrxReport" /></ItemGroup>',
  );
  assert.equal(
    configured({ 'global.json': native, 'test/Scrutor.Tests/Scrutor.Tests.csproj': withReport })
      .commands.length,
    1,
  );

  // A path with spaces or shell characters names the project instead of printing a shell line.
  for (const tricky of ['test/Order Tests/Order Tests.csproj', 'test/$(id)/Bad.csproj']) {
    const special = setup({ 'global.json': native, [tricky]: scrutor });
    assert.equal(typeof special, 'string');
    assert.ok((special as string).includes(tricky), String(special));
    assert.doesNotMatch(special as string, /dotnet add/u);
  }
});

test('self-closing MSBuild tags with spaces or attributes do not corrupt target resolution', () => {
  const withSelfClosing =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ApplicationIcon /><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
    '<ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>';
  assert.deepEqual(
    configured({ 'Demo.csproj': withSelfClosing }).commands.map((c) => c.args?.[3]),
    ['net10.0'],
  );

  // Props net8.0;net9.0 + project <NoWarn /><TargetFrameworks>$(TargetFrameworks);net10.0</TargetFrameworks>.
  const appendWithBlank = configured({
    'Directory.Build.props':
      '<Project><PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks></PropertyGroup></Project>',
    'Demo.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><NoWarn /><TargetFrameworks>$(TargetFrameworks);net10.0</TargetFrameworks></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>',
  });
  assert.deepEqual(
    appendWithBlank.commands.map((c) => c.args?.[3]),
    ['net8.0', 'net9.0', 'net10.0'],
  );

  // Props net8.0 + project <RootNamespace /><TargetFramework>net10.0</TargetFramework> overrides to net10.0.
  const overrideWithBlank = configured({
    'Directory.Build.props':
      '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
    'Demo.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><RootNamespace /><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>',
  });
  assert.deepEqual(
    overrideWithBlank.commands.map((c) => c.args?.[3]),
    ['net10.0'],
  );
});

test('unread imports invalidate earlier referenced properties and end-of-file parent imports evaluate in order', () => {
  // Props sets Tfms then imports an unread file -> referenced $(Tfms) stays unclear and refuses.
  const unreadRefusal = setup({
    'Directory.Build.props':
      '<Project><PropertyGroup><Tfms>net8.0</Tfms></PropertyGroup><Import Project="eng/Versions.props" /></Project>',
    'Demo.csproj': project('xunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '<TargetFrameworks>$(Tfms);net10.0</TargetFrameworks>',
    ),
  });
  assert.ok(
    typeof unreadRefusal === 'string' && unreadRefusal.includes('TargetFramework'),
    String(unreadRefusal),
  );

  // Valid counterpart: property set unconditionally after the unread import resolves cleanly,
  // and literal TargetFramework values keep working alongside extra imports.
  const afterImport = configured({
    'Directory.Build.props':
      '<Project><Import Project="eng/Versions.props" /><PropertyGroup><Tfms>net8.0</Tfms></PropertyGroup></Project>',
    'Demo.csproj': project('xunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '<TargetFrameworks>$(Tfms);net10.0</TargetFrameworks>',
    ),
  });
  assert.deepEqual(
    afterImport.commands.map((c) => c.args?.[3]),
    ['net8.0', 'net10.0'],
  );
  const literalWithImport = configured({
    'Demo.csproj': project('xunit').replace(
      '</Project>',
      '<Import Project="eng/Style.targets" /></Project>',
    ),
  });
  assert.deepEqual(
    literalWithImport.commands.map((c) => c.args?.[3]),
    ['net10.0'],
  );

  // Parent Directory.Build.props import at the end of a nested props file evaluates after earlier properties.
  const parentAtEnd = configured({
    'Directory.Build.props':
      '<Project><PropertyGroup><Tfms>net8.0;net9.0</Tfms></PropertyGroup></Project>',
    'tests/Directory.Build.props':
      '<Project><PropertyGroup><Tfms>net10.0</Tfms></PropertyGroup>' +
      "<Import Project=\"$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)..'))\" /></Project>",
    'tests/Core/Core.csproj': project('xunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '<TargetFrameworks>$(Tfms);net10.0</TargetFrameworks>',
    ),
  });
  assert.deepEqual(
    parentAtEnd.commands.map((c) => c.args?.[3]),
    ['net8.0', 'net9.0', 'net10.0'],
  );
});

test('TargetFrameworks concatenating project-declared MSBuild properties resolves every target and refuses unknown or conditional parts', () => {
  // Real-world AngleSharp / Serilog / Polly / MediatR shape: $(TargetFrameworks);net10.0.
  const baseProps =
    '<Project><PropertyGroup><TargetFrameworks>net8.0</TargetFrameworks><ExtraTargets>net9.0</ExtraTargets></PropertyGroup></Project>';
  const testProj = project('xunit').replace(
    '<TargetFramework>net10.0</TargetFramework>',
    '<TargetFrameworks>$(TargetFrameworks);$(ExtraTargets);net10.0</TargetFrameworks>',
  );
  const answer = configured({
    'Directory.Build.props': baseProps,
    'tests/Core.Tests/Core.Tests.csproj': testProj,
  });
  assert.deepEqual(
    answer.commands.map((entry) => entry.args?.[3]),
    ['net8.0', 'net9.0', 'net10.0'],
  );

  // Unknown, conditional, or MSBuild function parts still refuse by name.
  for (const [label, files] of [
    [
      'unknown property',
      {
        'Directory.Build.props': baseProps,
        'tests/Core.Tests/Core.Tests.csproj': project('xunit').replace(
          '<TargetFramework>net10.0</TargetFramework>',
          '<TargetFrameworks>$(MissingTfms);net10.0</TargetFrameworks>',
        ),
      },
    ],
    [
      'conditional property',
      {
        'Directory.Build.props':
          '<Project><PropertyGroup Condition="$(OS) == Windows_NT"><TargetFrameworks>net8.0</TargetFrameworks></PropertyGroup></Project>',
        'tests/Core.Tests/Core.Tests.csproj': project('xunit').replace(
          '<TargetFramework>net10.0</TargetFramework>',
          '<TargetFrameworks>$(TargetFrameworks);net10.0</TargetFrameworks>',
        ),
      },
    ],
    [
      'MSBuild function call',
      {
        'tests/Core.Tests/Core.Tests.csproj': project('xunit').replace(
          '<TargetFramework>net10.0</TargetFramework>',
          '<TargetFrameworks>$([MSBuild]::GetTargetFrameworkIdentifier(net8.0))</TargetFrameworks>',
        ),
      },
    ],
  ] as const) {
    const refusal = setup(files);
    assert.ok(
      typeof refusal === 'string' && refusal.includes('TargetFramework'),
      `${label}: ${String(refusal)}`,
    );
  }
});

test('a test project outside the one solution file is named with notRun instead of run', async (t) => {
  // Real-world ardalis/CleanArchitecture v11.1.1 shape: AspireTests.csproj outside Clean.Architecture.slnx.
  const files: Files = {
    'Clean.Architecture.slnx':
      '<Solution><Folder Name="/src/"><Project Path="src/App/App.csproj" /></Folder>' +
      '<Folder Name="/tests/"><Project Path="tests/UnitTests/UnitTests.csproj" /></Folder></Solution>',
    'src/App/App.csproj': library,
    'src/OrphanLib/OrphanLib.csproj': library,
    'tests/UnitTests/UnitTests.csproj': project('xunit'),
    'tests/AspireTests/AspireTests.csproj': project('xunit').replace('net10.0', '$(Unknown)'),
  };
  const answer = configured(files);
  assert.deepEqual(
    answer.commands.map((entry) => entry.args?.[1]),
    ['./tests/UnitTests/UnitTests.csproj'],
  );
  assert.deepEqual(answer.notRun, [
    {
      folder: 'tests/AspireTests',
      file: 'Clean.Architecture.slnx',
      reason: 'does not include "tests/AspireTests/AspireTests.csproj"',
    },
  ]);

  // Same behavior for a single classic .sln file.
  const slnFiles: Files = {
    'Shop.sln': [
      'Microsoft Visual Studio Solution File, Format Version 12.00',
      'Project("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "tests", "tests", "{11111111-1111-1111-1111-111111111111}"',
      'EndProject',
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "UnitTests", "tests\\UnitTests\\UnitTests.csproj", "{22222222-2222-2222-2222-222222222222}"',
      'EndProject',
    ].join('\n'),
    'tests/UnitTests/UnitTests.csproj': project('xunit'),
    'tests/ExtraTests/ExtraTests.csproj': project('nunit'),
  };
  const slnAnswer = configured(slnFiles);
  assert.deepEqual(
    slnAnswer.commands.map((entry) => entry.args?.[1]),
    ['./tests/UnitTests/UnitTests.csproj'],
  );
  assert.deepEqual(slnAnswer.notRun, [
    {
      folder: 'tests/ExtraTests',
      file: 'Shop.sln',
      reason: 'does not include "tests/ExtraTests/ExtraTests.csproj"',
    },
  ]);

  // With two solution files, neither is "the one solution file", so all test projects still run.
  const twoSolutions = configured({
    ...slnFiles,
    'Shop.All.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "ExtraTests", "tests\\ExtraTests\\ExtraTests.csproj", "{33333333-3333-3333-3333-333333333333}"\nEndProject\n',
  });
  assert.equal(twoSolutions.commands.length, 2);
  assert.equal(twoSolutions.notRun, undefined);

  // Full `temrax init` surfaces notRun cleanly in JSON output.
  const { root, host, lines } = makeHost(t);
  const repo = makeRepository(root, files);
  assert.equal(await run(['init', '--repository', repo], host), EXIT.passed, lines.at(-1));
  const initAnswer = JSON.parse(lines.at(-1)!);
  assert.deepEqual(initAnswer.notRun, [
    {
      technology: '.NET',
      folder: 'tests/AspireTests',
      file: 'Clean.Architecture.slnx',
      reason: 'does not include "tests/AspireTests/AspireTests.csproj"',
    },
  ]);

  // Unclear test projects outside the root solution (own conditional IsTestProject, unreadable XML)
  // are named under notRun instead of vanishing silently, while unrelated plain libraries stay silent.
  const unclearOutside = configured({
    ...files,
    'tests/ConditionalTests/ConditionalTests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup Condition="$(CI) == true"><IsTestProject>true</IsTestProject></PropertyGroup></Project>',
    'tests/BrokenTests/BrokenTests.csproj': '<Project><broken',
    'Directory.Build.props':
      '<Project><PropertyGroup Condition="$(CI) == true"><IsTestProject>true</IsTestProject></PropertyGroup></Project>',
    'tests/UnitTests/UnitTests.csproj': project('xunit').replace(
      '<PropertyGroup>',
      '<PropertyGroup><IsTestProject>true</IsTestProject>',
    ),
  });
  assert.deepEqual(
    unclearOutside.notRun?.map((entry) => entry.folder),
    ['tests/AspireTests', 'tests/BrokenTests', 'tests/ConditionalTests'],
  );

  // A root solution with no test projects does not drop tests outside it, and a nested solution
  // (tools/Gen/Gen.sln) never decides for the whole repository.
  const appOnlySln = configured({
    'Shop.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
    'src/App/App.csproj': library,
    'tests/UnitTests/UnitTests.csproj': project('xunit'),
  });
  assert.deepEqual(
    appOnlySln.commands.map((c) => c.args?.[1]),
    ['./tests/UnitTests/UnitTests.csproj'],
  );
  assert.equal(appOnlySln.notRun, undefined);

  const nestedSln = configured({
    'tools/Gen/Gen.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "GenTests", "Gen.Tests\\Gen.Tests.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
    'tools/Gen/Gen.Tests/Gen.Tests.csproj': project('xunit'),
    'tests/UnitTests/UnitTests.csproj': project('nunit'),
  });
  assert.deepEqual(
    nestedSln.commands.map((c) => c.args?.[1]),
    ['./tests/UnitTests/UnitTests.csproj', './tools/Gen/Gen.Tests/Gen.Tests.csproj'],
  );
  assert.equal(nestedSln.notRun, undefined);
});

test('templates/ projects are skipped unless listed in a solution, and .github/ is ignored', async (t) => {
  const brokenTemplate =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
    '<ItemGroup Condition="$(UseXunit) == true"><PackageReference Include="xunit" /></ItemGroup></Project>';

  // Template skeletons alone do not introduce a .NET project.
  assert.deepEqual(
    findProjects([
      'templates/AppTemplate/AppTemplate.csproj',
      'src/Templates/templates/Demo/Demo.csproj',
      '.github/scripts/Helper.csproj',
    ]),
    [],
  );

  // Unlisted templates/ (like fluentui-blazor / jhipster-dotnetcore) and .github/ are ignored
  // beside real projects without refusing or polluting notRun.
  const unlisted = configured({
    'App.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "UnitTests", "tests\\UnitTests\\UnitTests.csproj", "{22222222-2222-2222-2222-222222222222}"\nEndProject\n',
    'tests/UnitTests/UnitTests.csproj': project('xunit'),
    'src/Templates/templates/Demo/Demo.csproj': brokenTemplate,
    'generators/server/templates/Test/Fake.csproj': project('nunit'),
    '.github/tools/Check.csproj': project('xunit'),
  });
  assert.deepEqual(
    unlisted.commands.map((entry) => entry.args?.[1]),
    ['./tests/UnitTests/UnitTests.csproj'],
  );
  assert.equal(unlisted.notRun, undefined);

  // Valid counterpart: a templates/ test project explicitly listed in a .sln or .slnx runs.
  const listedSln = configured({
    'App.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "TemplateTests", "templates\\MyTemplate.Tests\\MyTemplate.Tests.csproj", "{33333333-3333-3333-3333-333333333333}"\nEndProject\n',
    'templates/MyTemplate.Tests/MyTemplate.Tests.csproj': project('xunit'),
    'templates/Unlisted/Unlisted.csproj': brokenTemplate,
  });
  assert.deepEqual(
    listedSln.commands.map((entry) => entry.args?.[1]),
    ['./templates/MyTemplate.Tests/MyTemplate.Tests.csproj'],
  );
  assert.equal(listedSln.notRun, undefined);

  const listedSlnx = await initialize(t, {
    'App.slnx':
      '<Solution><Project Path="templates/MyTemplate.Tests/MyTemplate.Tests.csproj" /></Solution>',
    'templates/MyTemplate.Tests/MyTemplate.Tests.csproj': project('xunit'),
    'templates/Unlisted/Unlisted.csproj': brokenTemplate,
  });
  const slnxCommands = JSON.parse(listedSlnx).evidence.stack.commands;
  assert.deepEqual(
    slnxCommands.map((entry: { args: string[] }) => entry.args[1]),
    ['./templates/MyTemplate.Tests/MyTemplate.Tests.csproj'],
  );
});

test('V1.114 C7: literal tracked MSBuild imports, TUnit under MTP, non-literal own IsTestProject, and Rule 1', () => {
  // PowerShell shape: relative literal `<Import Project="../Test.Common.props" />` supplies TargetFramework.
  const powerShell = configured({
    'test/Test.Common.props':
      '<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>',
    'test/xUnit/xUnit.tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><Import Project="../Test.Common.props" />' +
      '<ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>',
  });
  assert.deepEqual(powerShell.commands[0]!.args?.slice(1, 4), [
    './test/xUnit/xUnit.tests.csproj',
    '-f',
    'net11.0',
  ]);

  // Avalonia shape: literal `$(MSBuildThisFileDirectory)/build/TargetFrameworks.props`, literal
  // parent Directory.Build.props import, and literal `..\..\build\XUnit.props` with MTP + TrxReport.
  const avalonia = configured({
    'global.json': native,
    'Directory.Build.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)/build/TargetFrameworks.props"/></Project>',
    'build/TargetFrameworks.props':
      '<Project><PropertyGroup><AvsCurrentTargetFramework>net10.0</AvsCurrentTargetFramework></PropertyGroup></Project>',
    'build/XUnit.props':
      '<Project><ItemGroup><PackageReference Include="xunit.v3.mtp-v2" /></ItemGroup></Project>',
    'tests/Directory.Build.props':
      '<Project><Import Project="..\\Directory.Build.props" />' +
      '<ItemGroup><PackageReference Include="Microsoft.Testing.Extensions.TrxReport" /></ItemGroup></Project>',
    'tests/Analyzers/Analyzers.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk">' +
      '<PropertyGroup><TargetFramework>$(AvsCurrentTargetFramework)</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>' +
      '<Import Project="..\\..\\build\\XUnit.props" /></Project>',
  });
  assert.equal(avalonia.commands.length, 1);
  assert.deepEqual(avalonia.commands[0]!.args?.slice(1, 5), [
    '--project',
    './tests/Analyzers/Analyzers.Tests.csproj',
    '-f',
    'net10.0',
  ]);
  assert.ok(avalonia.commands[0]!.args?.includes('--report-trx'));

  // Cyclic literal imports never loop infinitely and still resolve defined properties.
  const cyclic = configured({
    'a.props':
      '<Project><Import Project="b.props" /><PropertyGroup><Tf>net10.0</Tf></PropertyGroup></Project>',
    'b.props': '<Project><Import Project="a.props" /></Project>',
    'Demo.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><Import Project="a.props" />' +
      '<PropertyGroup><TargetFramework>$(Tf)</TargetFramework></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="xunit" /></ItemGroup></Project>',
  });
  assert.equal(cyclic.commands[0]!.args?.[3], 'net10.0');

  // 2dust/v2rayN shape: TUnit metapackage accepted under global.json Microsoft.Testing.Platform
  // (bundles Microsoft.Testing.Extensions.TrxReport), while TUnit.Engine alone still requires TrxReport,
  // and TUnit without global.json MTP still refuses.
  const tunitCsproj =
    '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="TUnit" /></ItemGroup></Project>';
  const v2rayN = configured({
    'global.json': native,
    'v2rayN/Directory.Build.props':
      '<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
    'v2rayN/ServiceLib.Tests/ServiceLib.Tests.csproj': tunitCsproj,
  });
  assert.equal(v2rayN.commands.length, 1);
  assert.ok(v2rayN.commands[0]!.args?.includes('--project'));
  assert.ok(v2rayN.commands[0]!.args?.includes('--report-trx'));

  const tunitNoMtp = setup({
    'v2rayN/Directory.Build.props':
      '<Project><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>',
    'v2rayN/ServiceLib.Tests/ServiceLib.Tests.csproj': tunitCsproj,
  });
  assert.ok(typeof tunitNoMtp === 'string' && tunitNoMtp.includes('TUnit'));

  const tunitEngineOnly = setup({
    'global.json': native,
    'Demo.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="TUnit.Engine" /></ItemGroup></Project>',
  });
  assert.ok(typeof tunitEngineOnly === 'string' && tunitEngineOnly.includes('TrxReport'));

  // dotnet/aspnetcore shape: build helper with non-literal own IsTestProject is named in notRun
  // instead of refusing real test projects.
  const aspnetcore = configured({
    'src/BuildAfterTargetingPack/BuildAfterTargetingPack.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><IsTestProject>$(IsUnitTestProject)</IsTestProject></PropertyGroup></Project>',
    'tests/Core.Tests/Core.Tests.csproj': project('xunit'),
  });
  assert.deepEqual(
    aspnetcore.commands.map((c) => c.args?.[1]),
    ['./tests/Core.Tests/Core.Tests.csproj'],
  );
  assert.deepEqual(aspnetcore.notRun, [
    {
      folder: 'src/BuildAfterTargetingPack',
      file: 'src/BuildAfterTargetingPack/BuildAfterTargetingPack.csproj',
      reason: 'sets a non-literal IsTestProject that setup cannot evaluate',
    },
  ]);

  // Rule 1 across .NET test projects: when clear test projects hold >= test files than an unclear
  // side project, configure the clear ones and name the unclear project under notRun; when unclear
  // holds more test files, refuse naming the larger unclear project first.
  const rule1Pass = configured({
    'tests/Main/Main.csproj': project('xunit'),
    'tests/Main/A.cs': '',
    'tests/Main/B.cs': '',
    'tests/Side/Side.csproj': project('xunit').replace('net10.0', '$(Unknown)'),
    'tests/Side/SideTest.cs': '',
  });
  assert.deepEqual(
    rule1Pass.commands.map((c) => c.args?.[1]),
    ['./tests/Main/Main.csproj'],
  );
  assert.equal(rule1Pass.notRun?.length, 1);
  assert.equal(rule1Pass.notRun![0]!.file, 'tests/Side/Side.csproj');

  const rule1Refuse = setup({
    'tests/SmallClear/SmallClear.csproj': project('xunit'),
    'tests/SmallClear/One.cs': '',
    'tests/SmallUnclear/SmallUnclear.csproj': project('xunit').replace('net10.0', '$(BadSmall)'),
    'tests/SmallUnclear/A.cs': '',
    'tests/MainUnclear/MainUnclear.csproj': project('xunit').replace('net10.0', '$(BadMain)'),
    'tests/MainUnclear/One.cs': '',
    'tests/MainUnclear/Two.cs': '',
    'tests/MainUnclear/Three.cs': '',
  });
  assert.ok(
    typeof rule1Refuse === 'string' && rule1Refuse.includes('tests/MainUnclear/MainUnclear.csproj'),
    String(rule1Refuse),
  );

  // READING-593 F8: an unlisted templates/ test project that actually holds test source files is
  // named under notRun rather than dropped silently.
  const templatesWithTests = configured({
    'tests/Core/Core.csproj': project('xunit'),
    'tests/Core/CoreTests.cs': '',
    'tests/Templates/Templates.Tests.csproj': project('xunit'),
    'tests/Templates/TemplateTests.cs': '',
  });
  assert.deepEqual(
    templatesWithTests.commands.map((c) => c.args?.[1]),
    ['./tests/Core/Core.csproj'],
  );
  assert.deepEqual(templatesWithTests.notRun, [
    {
      folder: 'tests/Templates',
      file: 'tests/Templates/Templates.Tests.csproj',
      reason: 'lies under templates/ and is not listed in a solution file',
    },
  ]);

  // V1.114 N8 (CommunityToolkit/Maui.Markup shape): EnableNUnitRunner / EnableMSTestRunner /
  // UseMicrosoftTestingPlatformRunner in Directory.Build.props or .csproj without global.json MTP
  // refuses instead of emitting a broken VSTest `--logger trx` command.
  for (const prop of [
    'EnableNUnitRunner',
    'EnableMSTestRunner',
    'UseMicrosoftTestingPlatformRunner',
  ]) {
    const mauiShape = setup({
      'Directory.Build.props': `<Project><PropertyGroup><${prop}>true</${prop}></PropertyGroup></Project>`,
      'tests/UnitTests/UnitTests.csproj': project('nunit'),
    });
    assert.ok(
      typeof mauiShape === 'string' && mauiShape.includes('Microsoft.Testing.Platform runner'),
      `${prop}: ${String(mauiShape)}`,
    );
  }
  const mauiWithGlobalJson = configured({
    'global.json': '{"test":{"runner":"Microsoft.Testing.Platform"}}',
    'Directory.Build.props':
      '<Project><PropertyGroup><EnableNUnitRunner>true</EnableNUnitRunner></PropertyGroup></Project>',
    'tests/UnitTests/UnitTests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="NUnit" /><PackageReference Include="Microsoft.Testing.Extensions.TrxReport" /></ItemGroup></Project>',
  });
  assert.equal(mauiWithGlobalJson.commands[0]!.args?.[1], '--project');

  // READING-597 S8: `init` prints a note naming MSBUILDDISABLENODEREUSE=1 for MTP projects and
  // leaves that warning out for VSTest projects.
  const mtpNotes = dotnetSetupNotes(mauiWithGlobalJson.commands);
  assert.equal(mtpNotes.length, 2);
  assert.match(mtpNotes[0]!, /MSBUILDDISABLENODEREUSE=1/u);
  const vstest = configured({ 'Demo.csproj': project('xunit') });
  assert.deepEqual(dotnetSetupNotes(vstest.commands), [
    'In each new worktree and after package changes, run `dotnet restore ./Demo.csproj` before testing.',
  ]);
});

test('a new worktree needs a restore for each test project, even without a solution', () => {
  const vstest = configured({ 'App.Tests/App.Tests.csproj': project('xunit') }).commands[0]!;
  const mtp = configured({ 'global.json': native, 'Checks.csproj': project('native') })
    .commands[0]!;
  const restore = (commands: Parameters<typeof dotnetSetupNotes>[0]) =>
    dotnetSetupNotes(commands).filter((line) => line.includes('restore'));
  const suite = { ...vstest, cwd: 'Web Shop' };
  const notes = restore([suite, suite, mtp]);
  assert.equal(notes.length, 2);
  assert.match(
    notes[0]!,
    /worktree.*dotnet restore "\.\/Web Shop\/App\.Tests\/App\.Tests\.csproj"/u,
  );
  assert.match(notes[1]!, /dotnet restore \.\/Checks\.csproj/u);
  const [nameOnly] = restore([{ ...suite, cwd: 'Price$label' }]);
  assert.match(nameOnly!, /Price\$label\/App\.Tests\/App\.Tests\.csproj/u);
  assert.doesNotMatch(nameOnly!, /dotnet restore/u);
  assert.deepEqual(
    restore([
      { ...vstest, args: ['test', './App.csproj'] },
      { ...vstest, tool: 'other' },
    ]),
    [],
  );
});

test('V1.125 S7: dotnetSetupNotes names -windows target frameworks requiring Windows', () => {
  const multiWin = configured({
    'Controls.Tests/Controls.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net8.0-windows7.0;net10.0-windows7.0</TargetFrameworks></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>',
    'Controls.Tests/ButtonTests.cs': 'class ButtonTests {}',
  });
  assert.equal(multiWin.commands.length, 2);
  assert.deepEqual(dotnetSetupNotes(multiWin.commands), [
    'Configured .NET target frameworks (net10.0-windows7.0, net8.0-windows7.0) require Windows to run tests.',
    'In each new worktree and after package changes, run `dotnet restore ./Controls.Tests/Controls.Tests.csproj` before testing.',
  ]);

  const singleWin = configured({
    'Wpf.Tests/Wpf.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0-windows</TargetFramework></PropertyGroup>' +
      '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="NUnit" /></ItemGroup></Project>',
    'Wpf.Tests/ViewTests.cs': 'class ViewTests {}',
  });
  assert.deepEqual(dotnetSetupNotes(singleWin.commands), [
    'Configured .NET target framework "net8.0-windows" requires Windows to run tests.',
    'In each new worktree and after package changes, run `dotnet restore ./Wpf.Tests/Wpf.Tests.csproj` before testing.',
  ]);

  // Combined MTP + -windows returns both notes.
  const mtpWin = configured({
    'global.json': '{"test":{"runner":"Microsoft.Testing.Platform"}}',
    'App.Tests/App.Tests.csproj':
      '<Project Sdk="MSTest.Sdk"><PropertyGroup><TargetFramework>net10.0-windows10.0.19041.0</TargetFramework></PropertyGroup></Project>',
    'App.Tests/AppTests.cs': 'class AppTests {}',
  });
  const combined = dotnetSetupNotes(mtpWin.commands);
  assert.equal(combined.length, 3);
  assert.match(combined[0]!, /MSBUILDDISABLENODEREUSE=1/u);
  assert.match(combined[1]!, /net10\.0-windows10\.0\.19041\.0.*requires Windows/u);
});

test('V1.148: .NET follows explicit CI workflow project selection and names omitted or commented-out projects in notRun', () => {
  const mkProj = (name: string) =>
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>` +
    `<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>`;
  const baseFiles = {
    'src/Tests/Runtime.Tests/Runtime.Tests.csproj': mkProj('Runtime.Tests'),
    'src/Tests/Diagnostic.Tests/Diagnostic.Tests.csproj': mkProj('Diagnostic.Tests'),
    'src/Tests/Script.Tests/Script.Tests.csproj': mkProj('Script.Tests'),
    'src/Tests/App.Tests/App.Tests.csproj': mkProj('App.Tests'),
  };

  // peachpie shape: workflow runs only Runtime.Tests and Diagnostic.Tests; Script.Tests is commented out.
  const narrowed = configured({
    ...baseFiles,
    '.github/workflows/dotnet.yml': [
      'jobs:',
      '  build:',
      '    steps:',
      '      - run: dotnet restore',
      '      - run: dotnet test ./src/Tests/Runtime.Tests --verbosity normal',
      '      - run: dotnet test ./src/Tests/Diagnostic.Tests --verbosity normal',
      '#     - run: dotnet test ./src/Tests/Script.Tests --verbosity normal',
    ].join('\n'),
  });
  assert.deepEqual(
    narrowed.commands.map((c) => c.args?.[1]),
    [
      './src/Tests/Diagnostic.Tests/Diagnostic.Tests.csproj',
      './src/Tests/Runtime.Tests/Runtime.Tests.csproj',
    ],
  );
  assert.deepEqual(narrowed.notRun, [
    {
      folder: 'src/Tests/App.Tests',
      file: '.github/workflows/dotnet.yml',
      reason: 'does not run "src/Tests/App.Tests/App.Tests.csproj"',
    },
    {
      folder: 'src/Tests/Script.Tests',
      file: '.github/workflows/dotnet.yml',
      reason: 'does not run "src/Tests/Script.Tests/Script.Tests.csproj"',
    },
  ]);

  // Codex 2 finding 1: chained `dotnet test A && dotnet test B` keeps BOTH projects, and a YAML
  // `name: dotnet test ...` with `run: echo hello` is ignored rather than dropping other suites.
  const chained = configured({
    ...baseFiles,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: dotnet test ./src/Tests/Runtime.Tests && dotnet test ./src/Tests/Diagnostic.Tests',
    ].join('\n'),
  });
  assert.deepEqual(
    chained.commands.map((c) => c.args?.[1]),
    [
      './src/Tests/Diagnostic.Tests/Diagnostic.Tests.csproj',
      './src/Tests/Runtime.Tests/Runtime.Tests.csproj',
    ],
  );
  assert.equal(chained.notRun?.length, 2);

  const stepNameOnly = configured({
    ...baseFiles,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: dotnet test ./src/Tests/Runtime.Tests',
      '        run: echo hello',
    ].join('\n'),
  });
  assert.equal(stepNameOnly.commands.length, 4);
  assert.equal(stepNameOnly.notRun, undefined);

  // Codex 2 follow-up: command-local env assignments (`CI=true dotnet test B`) keep B alongside A,
  // while wrapped or conditional `dotnet test` invocations fail closed and keep all projects.
  const envAssigned = configured({
    ...baseFiles,
    '.github/workflows/ci.yml': [
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: dotnet test ./src/Tests/Runtime.Tests',
      '      - run: CI=true DOTNET_NOLOGO=1 dotnet test ./src/Tests/Diagnostic.Tests',
    ].join('\n'),
  });
  assert.deepEqual(
    envAssigned.commands.map((c) => c.args?.[1]),
    [
      './src/Tests/Diagnostic.Tests/Diagnostic.Tests.csproj',
      './src/Tests/Runtime.Tests/Runtime.Tests.csproj',
    ],
  );
  assert.equal(envAssigned.notRun?.length, 2);

  // Counterparts: solution-wide, bare, dynamic, conditional/wrapped, or custom working-directory
  // workflows keep all 4 projects instead of dropping a suite on an incomplete read.
  for (const [label, wf] of [
    ['solution', '      - run: dotnet test App.slnx\n'],
    [
      'bare alongside explicit project',
      '      - run: dotnet test ./src/Tests/Runtime.Tests\n      - run: dotnet test --no-restore\n',
    ],
    ['dynamic', '      - run: dotnet test $_.FullName\n'],
    [
      'working-directory alongside matched project',
      '      - working-directory: tools\n        run: dotnet test ./src/Tests/Runtime.Tests\n',
    ],
    [
      'shell conditional second invocation',
      '      - run: dotnet test ./src/Tests/Runtime.Tests\n' +
        '      - run: if [ -d src/Tests/Diagnostic.Tests ]; then dotnet test ./src/Tests/Diagnostic.Tests; fi\n',
    ],
    [
      'subshell or wrapper around second invocation',
      '      - run: dotnet test ./src/Tests/Runtime.Tests\n' +
        '      - run: timeout 60 dotnet test ./src/Tests/Diagnostic.Tests\n',
    ],
    [
      'shell cd inside workflow',
      '      - run: cd tools && dotnet test ./src/Tests/Runtime.Tests\n',
    ],
  ] as const) {
    const all = configured({
      ...baseFiles,
      '.github/workflows/ci.yml': `jobs:\n  test:\n    steps:\n${wf}`,
    });
    assert.equal(all.commands.length, 4, label);
    assert.equal(all.notRun, undefined, label);
  }
});

test('V1.143: OS-conditional TargetFrameworks evaluates plain Windows_NT conditions for the host OS and refuses every other condition', () => {
  const setupOn = (files: Files, platform: NodeJS.Platform) =>
    commands(
      { paths: Object.keys(files).sort(), read: (file) => files[file] ?? null },
      { platform },
    );
  const targetsOf = (files: Files, platform: NodeJS.Platform): readonly string[] => {
    const answer = setupOn(files, platform);
    assert.ok(
      typeof answer !== 'string',
      `expected commands on ${platform}, got: ${String(answer)}`,
    );
    return answer.commands.map((cmd) => cmd.args![cmd.args!.indexOf('-f') + 1]!);
  };

  // bchavez/Bogus shape: PropertyGroup Condition="'$(OS)' == 'Windows_NT'" and != 'Windows_NT'.
  const bogus: Files = {
    'Source/Bogus.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Bogus.Tests", "Bogus.Tests\\Bogus.Tests.csproj", "{1}"\nEndProject\n',
    'Source/Directory.Build.props':
      '<Project><PropertyGroup><LangVersion>14.0</LangVersion></PropertyGroup></Project>',
    'Source/Bogus.Tests/Bogus.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup Condition="'$(OS)' == 'Windows_NT'">`,
      '    <TargetFrameworks>net472;net6.0;net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      `  <PropertyGroup Condition="'$(OS)' != 'Windows_NT'">`,
      '    <TargetFrameworks>net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      '  <ItemGroup>',
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.8.0" />',
      '    <PackageReference Include="xunit" Version="2.6.3" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  assert.deepEqual(targetsOf(bogus, 'linux'), ['net9.0']);
  assert.deepEqual(targetsOf(bogus, 'darwin'), ['net9.0']);
  assert.deepEqual(targetsOf(bogus, 'win32'), ['net472', 'net6.0', 'net9.0']);

  // Additive TargetFrameworks, reversed operand order, double quotes, and property-level Condition.
  const additive: Files = {
    'Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>',
      `    <TargetFrameworks Condition="'Windows_NT' == '$(OS)'">$(TargetFrameworks);net48</TargetFrameworks>`,
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  assert.deepEqual(targetsOf(additive, 'linux'), ['net8.0', 'net9.0']);
  assert.deepEqual(targetsOf(additive, 'win32'), ['net8.0', 'net9.0', 'net48']);

  // Switching singular TargetFramework on non-Windows vs plural TargetFrameworks on Windows,
  // using double quotes inside single-quoted XML attributes.
  const singularVsPlural: Files = {
    'Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup Condition='"$(OS)" == "Windows_NT"'>`,
      '    <TargetFrameworks>net472;net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      `  <PropertyGroup Condition='"Windows_NT" != "$(OS)"'>`,
      '    <TargetFramework>net9.0</TargetFramework>',
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  assert.deepEqual(targetsOf(singularVsPlural, 'linux'), ['net9.0']);
  assert.deepEqual(targetsOf(singularVsPlural, 'win32'), ['net472', 'net9.0']);

  // Windows-only OS block with no non-Windows branch refuses on Linux and works on Windows.
  const windowsOnlyBranch: Files = {
    'Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup Condition="'$(OS)' == 'Windows_NT'">`,
      '    <TargetFrameworks>net472;net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  const winOnlyOnLinux = setupOn(windowsOnlyBranch, 'linux');
  assert.ok(typeof winOnlyOnLinux === 'string' && winOnlyOnLinux.includes('TargetFramework'));
  assert.deepEqual(targetsOf(windowsOnlyBranch, 'win32'), ['net472', 'net9.0']);

  // READING-635 Point 2: OS-conditional frameworks skipped for the other system are reported under notRun.
  const winAndLinuxPair: Files = {
    'Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup Condition="'$(OS)' == 'Windows_NT'">`,
      '    <TargetFrameworks>net48;net8.0</TargetFrameworks>',
      '  </PropertyGroup>',
      `  <PropertyGroup Condition="'$(OS)' != 'Windows_NT'">`,
      '    <TargetFrameworks>net8.0;net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  const onLinux = setupOn(winAndLinuxPair, 'linux');
  assert.ok(typeof onLinux !== 'string');
  assert.deepEqual(
    onLinux.commands.map((c) => c.args?.[3]),
    ['net8.0', 'net9.0'],
  );
  assert.deepEqual(onLinux.notRun, [
    {
      folder: '.',
      file: 'Tests.csproj',
      reason:
        'leaves out target framework "net48" (for Windows only; this setup was made on Linux)',
    },
  ]);

  const onWindows = setupOn(winAndLinuxPair, 'win32');
  assert.ok(typeof onWindows !== 'string');
  assert.deepEqual(
    onWindows.commands.map((c) => c.args?.[3]),
    ['net48', 'net8.0'],
  );
  assert.deepEqual(onWindows.notRun, [
    {
      folder: '.',
      file: 'Tests.csproj',
      reason:
        'leaves out target framework "net9.0" (for non-Windows only; this setup was made on Windows)',
    },
  ]);

  // Bogus and additive shapes name skipped Windows-only frameworks in notRun on Linux.
  const bogusOnLinux = setupOn(bogus, 'linux');
  assert.ok(typeof bogusOnLinux !== 'string');
  assert.ok(
    bogusOnLinux.notRun?.some(
      (entry) =>
        entry.file === 'Source/Bogus.Tests/Bogus.Tests.csproj' &&
        entry.reason.includes('"net472"') &&
        entry.reason.includes('Windows') &&
        entry.reason.includes('Linux'),
    ),
    JSON.stringify(bogusOnLinux.notRun),
  );
  assert.ok(
    bogusOnLinux.notRun?.some(
      (entry) =>
        entry.file === 'Source/Bogus.Tests/Bogus.Tests.csproj' && entry.reason.includes('"net6.0"'),
    ),
    JSON.stringify(bogusOnLinux.notRun),
  );
  const additiveOnLinux = setupOn(additive, 'linux');
  assert.ok(typeof additiveOnLinux !== 'string');
  assert.ok(
    additiveOnLinux.notRun?.some((entry) => entry.reason.includes('"net48"')),
    JSON.stringify(additiveOnLinux.notRun),
  );
  const additiveOnWin = setupOn(additive, 'win32');
  assert.ok(typeof additiveOnWin !== 'string');
  assert.equal(additiveOnWin.notRun, undefined);

  // Refusal twins: every other condition MUST still be refused with its reason on both OSes.
  const refusedConditions = [
    `Condition="'$(Configuration)' == 'Release'"`,
    `Condition="'$(OS)' == 'Unix'"`,
    `Condition="'$(OS)' == 'Windows_NT' AND '$(CI)' == 'true'"`,
    `Condition="'$(OS)' == 'Windows_NT' OR '$(CI)' == 'true'"`,
    `Condition="$([MSBuild]::IsOSPlatform('iOS'))"`,
    `Condition="$([MSBuild]::IsOSPlatform('Windows')) == 'true'"`,
    `Condition="$([MSBuild]::IsOSPlatform('Windows')) AND '$(CI)' == 'true'"`,
    `Condition="!!$([MSBuild]::IsOSPlatform('Windows'))"`,
    `Condition="'$(OS)' == '$(OS)'"`,
    `Condition="$(OS) == Windows_NT"`,
    `Condition=""`,
  ];
  for (const cond of refusedConditions) {
    const twin: Files = {
      'Tests.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        `  <PropertyGroup ${cond}>`,
        '    <TargetFrameworks>net9.0</TargetFrameworks>',
        '  </PropertyGroup>',
        '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
        '</Project>',
      ].join('\n'),
    };
    for (const platform of ['linux', 'win32'] as const) {
      const refusal = setupOn(twin, platform);
      assert.ok(
        typeof refusal === 'string' && refusal.includes('TargetFramework or TargetFrameworks'),
        `${cond} on ${platform}: ${String(refusal)}`,
      );
    }
  }

  // <Choose><When> stays refused even with a Windows_NT condition (with or without <Otherwise>).
  for (const chooseTwin of [
    {
      'Tests.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <Choose>',
        `    <When Condition="'$(OS)' == 'Windows_NT'">`,
        '      <PropertyGroup><TargetFrameworks>net472;net9.0</TargetFrameworks></PropertyGroup>',
        '    </When>',
        '    <Otherwise>',
        '      <PropertyGroup><TargetFrameworks>net9.0</TargetFrameworks></PropertyGroup>',
        '    </Otherwise>',
        '  </Choose>',
        '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
        '</Project>',
      ].join('\n'),
    },
    {
      'Tests.csproj': [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>',
        '  <Choose>',
        `    <When Condition="'$(OS)' == 'Windows_NT'">`,
        '      <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
        '    </When>',
        '  </Choose>',
        '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
        '</Project>',
      ].join('\n'),
    },
  ] satisfies readonly Files[]) {
    for (const platform of ['linux', 'win32'] as const) {
      const refusal = setupOn(chooseTwin, platform);
      assert.ok(
        typeof refusal === 'string' && refusal.includes('TargetFramework or TargetFrameworks'),
        `Choose on ${platform}: ${String(refusal)}`,
      );
    }
  }

  // Overriding <OS> earlier in the project makes subsequent OS conditions unreadable and refused.
  const overriddenOs: Files = {
    'Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><OS>Unix</OS></PropertyGroup>',
      `  <PropertyGroup Condition="'$(OS)' != 'Windows_NT'">`,
      '    <TargetFrameworks>net9.0</TargetFrameworks>',
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  for (const platform of ['linux', 'win32'] as const) {
    const refusal = setupOn(overriddenOs, platform);
    assert.ok(
      typeof refusal === 'string' && refusal.includes('TargetFramework or TargetFrameworks'),
      `overridden OS on ${platform}: ${String(refusal)}`,
    );
    assert.match(refusal, /MSBuild.*--framework.*TRX/u);
  }
});

test('V1.159: unconditional multi-TFM sets up runnable host targets, names skipped Windows-only targets in notRun, and still refuses Framework-only projects', () => {
  const setupOn = (files: Files, platform: NodeJS.Platform) =>
    commands(
      { paths: Object.keys(files).sort(), read: (path) => files[path] ?? null },
      { platform },
    );
  // nodatime/nodatime shape: unconditional <TargetFrameworks>net10.0;net48</TargetFrameworks>.
  const nodatimeLike: Files = {
    'src/NodaTime.Test/NodaTime.Test.csproj': project('nunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '<TargetFrameworks>net10.0;net48</TargetFrameworks>',
    ),
    'src/NodaTime.Test/InstantTest.cs': 'class InstantTest {}',
  };
  const onLinux = setupOn(nodatimeLike, 'linux');
  assert.ok(typeof onLinux !== 'string', String(onLinux));
  assert.equal(onLinux.commands.length, 1);
  assert.equal(onLinux.commands[0]!.args?.[3], 'net10.0');
  assert.deepEqual(onLinux.notRun, [
    {
      folder: 'src/NodaTime.Test',
      file: 'src/NodaTime.Test/NodaTime.Test.csproj',
      reason:
        'leaves out target framework "net48" (requires Windows and VSTest; this setup was made on Linux)',
    },
  ]);

  const onWindows = setupOn(nodatimeLike, 'win32');
  assert.ok(typeof onWindows !== 'string', String(onWindows));
  assert.deepEqual(
    onWindows.commands.map((command) => command.args?.[3]),
    ['net10.0', 'net48'],
  );
  assert.equal(onWindows.notRun, undefined);

  // Modern cross-platform target beside a -windows TFM also runs the cross-platform TFM on Linux.
  const crossAndWin: Files = {
    'App.Tests/App.Tests.csproj': project('xunit').replace(
      '<TargetFramework>net10.0</TargetFramework>',
      '<TargetFrameworks>net8.0;net8.0-windows</TargetFrameworks>',
    ),
  };
  const crossOnLinux = setupOn(crossAndWin, 'linux');
  assert.ok(typeof crossOnLinux !== 'string', String(crossOnLinux));
  assert.deepEqual(
    crossOnLinux.commands.map((command) => command.args?.[3]),
    ['net8.0'],
  );
  assert.deepEqual(crossOnLinux.notRun, [
    {
      folder: 'App.Tests',
      file: 'App.Tests/App.Tests.csproj',
      reason:
        'leaves out target framework "net8.0-windows" (requires Windows; this setup was made on Linux)',
    },
  ]);

  // Refusal twins: projects with ONLY .NET Framework targets still refuse on non-Windows hosts
  // (and on Windows when global.json selects Microsoft.Testing.Platform).
  for (const tfmXml of [
    '<TargetFramework>net48</TargetFramework>',
    '<TargetFrameworks>net472;net48</TargetFrameworks>',
  ]) {
    const frameworkOnly: Files = {
      'Legacy.Tests/Legacy.Tests.csproj': project('xunit').replace(
        '<TargetFramework>net10.0</TargetFramework>',
        tfmXml,
      ),
    };
    const refusedLinux = setupOn(frameworkOnly, 'linux');
    assert.ok(
      typeof refusedLinux === 'string' &&
        refusedLinux.includes('Legacy.Tests.csproj') &&
        refusedLinux.includes('requires Windows and VSTest'),
      String(refusedLinux),
    );
  }
});

test('V1.164: MSBuild IsOSPlatform and its negation resolve YamlDotNet and cross-OS conditions while refusing other forms', () => {
  const setupOn = (files: Files, platform: NodeJS.Platform) =>
    commands(
      { paths: Object.keys(files).sort(), read: (file) => files[file] ?? null },
      { platform },
    );
  const targetsOf = (files: Files, platform: NodeJS.Platform): readonly string[] => {
    const answer = setupOn(files, platform);
    assert.ok(
      typeof answer !== 'string',
      `expected commands on ${platform}, got: ${String(answer)}`,
    );
    return answer.commands.map((cmd) => cmd.args![cmd.args!.indexOf('-f') + 1]!);
  };

  // Exact YamlDotNet/YamlDotNet shape: positive and negated IsOSPlatform('Windows') with dotted net4.7.
  const yamlDotNet: Files = {
    'YamlDotNet.sln': [
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "YamlDotNet.Test", "YamlDotNet.Test\\YamlDotNet.Test.csproj", "{1}"',
      'EndProject',
      'Project("{6EC3EE1D-3C4E-46DD-8F32-0CC8E7565705}") = "YamlDotNet.Fsharp.Test", "YamlDotNet.Fsharp.Test\\YamlDotNet.Fsharp.Test.fsproj", "{2}"',
      'EndProject',
    ].join('\n'),
    'YamlDotNet.Test/YamlDotNet.Test.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      `    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('Windows'))">net10.0;net8.0;net4.7</TargetFrameworks>`,
      `    <TargetFrameworks Condition="!$([MSBuild]::IsOSPlatform('Windows'))">net10.0;net8.0</TargetFrameworks>`,
      '  </PropertyGroup>',
      '  <ItemGroup>',
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" />',
      '    <PackageReference Include="xunit" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
    'YamlDotNet.Fsharp.Test/YamlDotNet.Fsharp.Test.fsproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      `    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('Windows'))">net10.0;net8.0;net4.7</TargetFrameworks>`,
      `    <TargetFrameworks Condition="!$([MSBuild]::IsOSPlatform('Windows'))">net10.0;net8.0</TargetFrameworks>`,
      '  </PropertyGroup>',
      '  <ItemGroup>',
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" />',
      '    <PackageReference Include="xunit" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
  };

  const linuxAnswer = setupOn(yamlDotNet, 'linux');
  assert.ok(typeof linuxAnswer !== 'string', String(linuxAnswer));
  assert.deepEqual(
    linuxAnswer.commands.map((c) => [c.args?.[1], c.args?.[3]]),
    [
      ['./YamlDotNet.Fsharp.Test/YamlDotNet.Fsharp.Test.fsproj', 'net10.0'],
      ['./YamlDotNet.Fsharp.Test/YamlDotNet.Fsharp.Test.fsproj', 'net8.0'],
      ['./YamlDotNet.Test/YamlDotNet.Test.csproj', 'net10.0'],
      ['./YamlDotNet.Test/YamlDotNet.Test.csproj', 'net8.0'],
    ],
  );
  assert.deepEqual(linuxAnswer.notRun, [
    {
      folder: 'YamlDotNet.Fsharp.Test',
      file: 'YamlDotNet.Fsharp.Test/YamlDotNet.Fsharp.Test.fsproj',
      reason:
        'leaves out target framework "net4.7" (for Windows only; this setup was made on Linux)',
    },
    {
      folder: 'YamlDotNet.Test',
      file: 'YamlDotNet.Test/YamlDotNet.Test.csproj',
      reason:
        'leaves out target framework "net4.7" (for Windows only; this setup was made on Linux)',
    },
  ]);

  assert.deepEqual(targetsOf(yamlDotNet, 'darwin'), ['net10.0', 'net8.0', 'net10.0', 'net8.0']);
  assert.deepEqual(targetsOf(yamlDotNet, 'win32'), [
    'net10.0',
    'net8.0',
    'net4.7',
    'net10.0',
    'net8.0',
    'net4.7',
  ]);
  const winAnswer = setupOn(yamlDotNet, 'win32');
  assert.ok(typeof winAnswer !== 'string');
  assert.equal(winAnswer.notRun, undefined);

  // Linux, OSX, and FreeBSD positive + negated forms, case-insensitive and double quotes,
  // unaffected by an earlier <OS> property override (IsOSPlatform does not read $(OS)).
  const multiOs: Files = {
    'Cross.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <OS>Custom</OS>',
      `    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('LINUX'))">net8.0;net9.0</TargetFrameworks>`,
      `    <TargetFrameworks Condition='$([MSBuild]::IsOSPlatform("OSX"))'>net9.0;net9.0-macos</TargetFrameworks>`,
      `    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('FreeBSD'))">net8.0</TargetFrameworks>`,
      `    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('Windows'))">net9.0;net9.0-windows</TargetFrameworks>`,
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  assert.deepEqual(targetsOf(multiOs, 'linux'), ['net8.0', 'net9.0']);
  assert.deepEqual(targetsOf(multiOs, 'darwin'), ['net9.0', 'net9.0-macos']);
  assert.deepEqual(targetsOf(multiOs, 'freebsd'), ['net8.0']);
  assert.deepEqual(targetsOf(multiOs, 'win32'), ['net9.0', 'net9.0-windows']);
  const multiOnLinux = setupOn(multiOs, 'linux');
  assert.ok(typeof multiOnLinux !== 'string');
  assert.ok(
    multiOnLinux.notRun?.some(
      (entry) => entry.reason.includes('"net9.0-macos"') && entry.reason.includes('macOS only'),
    ),
    JSON.stringify(multiOnLinux.notRun),
  );
  assert.ok(
    multiOnLinux.notRun?.some(
      (entry) => entry.reason.includes('"net9.0-windows"') && entry.reason.includes('Windows only'),
    ),
    JSON.stringify(multiOnLinux.notRun),
  );

  // Negation of Linux runs on macOS and Windows, skipped on Linux.
  const notLinux: Files = {
    'App.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup>',
      '    <TargetFrameworks>net9.0</TargetFrameworks>',
      `    <TargetFrameworks Condition="! $([MSBuild]::IsOSPlatform('Linux'))">$(TargetFrameworks);net8.0</TargetFrameworks>`,
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  };
  assert.deepEqual(targetsOf(notLinux, 'linux'), ['net9.0']);
  assert.deepEqual(targetsOf(notLinux, 'darwin'), ['net9.0', 'net8.0']);
  assert.deepEqual(targetsOf(notLinux, 'win32'), ['net9.0', 'net8.0']);

  // Unsupported IsOSPlatform forms stay refused on every host OS.
  for (const badCond of [
    `Condition="$([MSBuild]::IsOSPlatform('macOS'))"`,
    `Condition="$([MSBuild]::IsOSPlatform('Unix'))"`,
    `Condition="$([MSBuild]::IsOSPlatform($(MyOs)))"`,
    `Condition="!$([MSBuild]::IsOSPlatform('Windows')) AND '$(Configuration)' == 'Release'"`,
    `Condition="$([MSBuild]::IsOSPlatform('Windows')) != 'true'"`,
    `Condition="'$([MSBuild]::IsOSPlatform('Windows'))' == 'true'"`,
  ]) {
    const refused = setupOn(
      {
        'Bad.Tests.csproj': [
          '<Project Sdk="Microsoft.NET.Sdk">',
          `  <PropertyGroup ${badCond}><TargetFramework>net9.0</TargetFramework></PropertyGroup>`,
          '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
          '</Project>',
        ].join('\n'),
      },
      'linux',
    );
    assert.ok(
      typeof refused === 'string' && refused.includes('TargetFramework'),
      `${badCond}: ${String(refused)}`,
    );
  }
});

test('nested unknown condition inside an inactive IsOSPlatform branch is ignored, while active refuses', () => {
  const setupOn = (files: Files, platform: NodeJS.Platform) =>
    commands(
      { paths: Object.keys(files).sort(), read: (file) => files[file] ?? null },
      { platform },
    );
  const files: Files = {
    'App.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFrameworks>net8.0</TargetFrameworks></PropertyGroup>',
      '  <PropertyGroup Condition="$([MSBuild]::IsOSPlatform(\'Windows\'))">',
      "    <TargetFrameworks Condition=\"'$(Configuration)' == 'Release'\">net8.0;net4.7</TargetFrameworks>",
      '  </PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
    'AppTests.cs': 'public class AppTests {}',
  };

  const linux = setupOn(files, 'linux');
  assert.ok(typeof linux !== 'string', String(linux));
  assert.deepEqual(
    linux.commands.map((c) => c.args),
    [
      [
        'test',
        './App.Tests.csproj',
        '-f',
        'net8.0',
        '--no-restore',
        '--disable-build-servers',
        '--results-directory',
        '{reports}',
        '--logger',
        'trx;LogFileName=dotnet-1.trx',
      ],
    ],
  );

  const win = setupOn(files, 'win32');
  assert.ok(typeof win === 'string' && win.includes('TargetFrameworks'), String(win));
});

test('V1.175: .NET refusals name the MSBuild condition, TRX shape, global.json MTP setting, and sibling TrxReport projects', () => {
  // 1. Conditional test PackageReference prints the actual MSBuild Condition and VSTest TRX shape.
  const condRefusal = setup({
    'tests/Transports.AspNetCore.Tests/Transports.AspNetCore.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
      "  <ItemGroup Condition=\"'$(TargetFramework)' == 'net8.0'\">",
      '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(typeof condRefusal, 'string');
  assert.match(String(condRefusal), /under Condition="'\$\(TargetFramework\)' == 'net8\.0'"/u);
  assert.match(
    String(condRefusal),
    /dotnet test \.\/tests\/Transports\.AspNetCore\.Tests\/Transports\.AspNetCore\.Tests\.csproj --no-restore --disable-build-servers --results-directory \{reports\} --logger "trx;LogFileName=dotnet\.trx"/u,
  );
  assert.match(
    String(condRefusal),
    /--test-format trx and --test-reports "\{reports\}\/dotnet\.trx"/u,
  );

  // Shell-safety (V1.189 shared shellWord): spaces and apostrophes are double-quoted cleanly,
  // while `$`, `%`, `!`, backticks, and leading `-` fall back to prose (no single quotes).
  for (const [quotedPath, expectedWord] of [
    ['tests/Order Tests/Order Tests.csproj', '"./tests/Order Tests/Order Tests.csproj"'],
    ["tests/owner's.csproj", '"./tests/owner\'s.csproj"'],
  ] as const) {
    const quotedRefusal = setup({
      [quotedPath]: [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
        "  <ItemGroup Condition=\"'$(Configuration)' == 'Release'\">",
        '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />',
        '  </ItemGroup>',
        '</Project>',
      ].join('\n'),
    });
    assert.equal(typeof quotedRefusal, 'string', quotedPath);
    assert.ok(String(quotedRefusal).includes(`dotnet test ${expectedWord}`), String(quotedRefusal));
  }

  for (const unsafePath of [
    'tests/Price$label.csproj',
    'tests/100%real.csproj',
    'tests/bang!test.csproj',
  ]) {
    const unsafeRefusal = setup({
      [unsafePath]: [
        '<Project Sdk="Microsoft.NET.Sdk">',
        '  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
        "  <ItemGroup Condition=\"'$(Configuration)' == 'Release'\">",
        '    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" />',
        '  </ItemGroup>',
        '</Project>',
      ].join('\n'),
    });
    assert.equal(typeof unsafeRefusal, 'string', unsafePath);
    assert.doesNotMatch(String(unsafeRefusal), /dotnet test/u, unsafePath);
    assert.match(
      String(unsafeRefusal),
      /--test-command, --test-format trx and --test-reports\./u,
      unsafePath,
    );
  }

  const dashTrxRefusal = setup({
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    '-dash/Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="xunit.v3" Version="2.0.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(typeof dashTrxRefusal, 'string');
  assert.doesNotMatch(String(dashTrxRefusal), /dotnet add -dash/u);
  assert.match(
    String(dashTrxRefusal),
    /Add the Microsoft\.Testing\.Extensions\.TrxReport package to "-dash\/Tests\.csproj"/u,
  );

  const chooseRefusal = setup({
    'Choose.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
      '  <Choose><When Condition="true"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></When></Choose>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(typeof chooseRefusal, 'string');
  assert.match(String(chooseRefusal), /under Condition="true"/u);

  // Valid counterpart: unconditional PackageReference configures automatically.
  const uncondOk = configured({
    'tests/Transports.AspNetCore.Tests/Transports.AspNetCore.Tests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(uncondOk.commands.length, 1);

  // 2. Conditional IsTestProject prints the VSTest TRX shape for the fallback branch.
  const isTestRefusal = setup({
    'src/BuildToolsUnitTests/BuildToolsUnitTests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>$(RunBuildTools)</IsTestProject></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(typeof isTestRefusal, 'string');
  assert.match(
    String(isTestRefusal),
    /dotnet test \.\/src\/BuildToolsUnitTests\/BuildToolsUnitTests\.csproj.*trx;LogFileName=dotnet\.trx/u,
  );

  // 3. MTP runner property without global.json test.runner explains the exact global.json setting.
  const mtpNoGlobal = setup({
    'Maui.Markup.UnitTests.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><EnableNUnitRunner>true</EnableNUnitRunner></PropertyGroup>',
      '  <ItemGroup><PackageReference Include="NUnit" Version="4.2.0" /></ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  assert.equal(typeof mtpNoGlobal, 'string');
  assert.match(
    String(mtpNoGlobal),
    /"test": \{ "runner": "Microsoft\.Testing\.Platform" \} to global\.json/u,
  );

  // 4. Multi-project missing Microsoft.Testing.Extensions.TrxReport lists sibling projects.
  const mtpCsproj = [
    '<Project Sdk="Microsoft.NET.Sdk">',
    '  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>',
    '  <ItemGroup><PackageReference Include="xunit.v3" Version="2.0.0" /></ItemGroup>',
    '</Project>',
  ].join('\n');
  const multiMissing = setup({
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    'A.Tests/A.Tests.csproj': mtpCsproj,
    'A.Tests/A1.cs': 'class A1 {}',
    'A.Tests/A2.cs': 'class A2 {}',
    'B.Tests/B.Tests.csproj': mtpCsproj,
    'B.Tests/B1.cs': 'class B1 {}',
    'C.Tests/C.Tests.csproj': mtpCsproj,
    'C.Tests/C1.cs': 'class C1 {}',
  });
  assert.equal(typeof multiMissing, 'string');
  assert.match(
    String(multiMissing),
    /dotnet add A\.Tests\/A\.Tests\.csproj package Microsoft\.Testing\.Extensions\.TrxReport/u,
  );
  assert.match(
    String(multiMissing),
    /Also missing Microsoft\.Testing\.Extensions\.TrxReport: B\.Tests\/B\.Tests\.csproj, C\.Tests\/C\.Tests\.csproj\./u,
  );

  // Single-project missing TrxReport stays clean without the sibling suffix.
  const singleMissing = setup({
    'global.json': JSON.stringify({ test: { runner: 'Microsoft.Testing.Platform' } }),
    'A.Tests/A.Tests.csproj': mtpCsproj,
  });
  assert.equal(typeof singleMissing, 'string');
  assert.doesNotMatch(
    String(singleMissing),
    /Also missing Microsoft\.Testing\.Extensions\.TrxReport/u,
  );
});

test('V1.363: .NET names VSTestTestCaseFilter and referenced .runsettings TestCaseFilter in notRun', async (t) => {
  const proj = (extra = '') =>
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><IsTestProject>true</IsTestProject>${extra}</PropertyGroup>` +
    '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.0"/><PackageReference Include="xunit" Version="2.9.0"/></ItemGroup></Project>';
  const cs = {
    'Shop.Tests/Cart.cs': 'using Xunit; public class Cart { [Fact] public void Fast() {} }',
  };
  const runSettings = (body: string) =>
    `<?xml version="1.0"?><RunSettings><RunConfiguration>${body}</RunConfiguration></RunSettings>`;

  // Named in .csproj (with XML entity decoding).
  const inCsproj = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(
      '<VSTestTestCaseFilter>Category!=Slow&amp;Priority=1</VSTestTestCaseFilter>',
    ),
  });
  assert.deepEqual(inCsproj.notRun, [
    {
      folder: 'Shop.Tests',
      file: 'Shop.Tests/Shop.Tests.csproj',
      reason: 'filters tests through VSTestTestCaseFilter (Category!=Slow&Priority=1)',
    },
  ]);

  // Named in Directory.Build.props and Directory.Build.targets.
  const inProps = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(),
    'Directory.Build.props':
      '<Project><PropertyGroup><VSTestTestCaseFilter>Category!=Slow</VSTestTestCaseFilter></PropertyGroup></Project>',
  });
  assert.deepEqual(inProps.notRun, [
    {
      folder: '.',
      file: 'Directory.Build.props',
      reason: 'filters tests through VSTestTestCaseFilter (Category!=Slow)',
    },
  ]);
  const inTargets = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(),
    'Directory.Build.targets':
      '<Project><PropertyGroup><VSTestTestCaseFilter>Category=Unit</VSTestTestCaseFilter></PropertyGroup></Project>',
  });
  assert.deepEqual(inTargets.notRun, [
    {
      folder: '.',
      file: 'Directory.Build.targets',
      reason: 'filters tests through VSTestTestCaseFilter (Category=Unit)',
    },
  ]);

  // Named in tracked .runsettings referenced by RunSettingsFilePath (both slash and $(MSBuildThisFileDirectory) forms).
  for (const ref of [
    '$(MSBuildProjectDirectory)/test.runsettings',
    '$(MSBuildThisFileDirectory)test.runsettings',
    '..\\Shop.Tests\\test.runsettings',
  ]) {
    const inRunsettings = configured({
      ...cs,
      'Shop.Tests/Shop.Tests.csproj': proj(`<RunSettingsFilePath>${ref}</RunSettingsFilePath>`),
      'Shop.Tests/test.runsettings': runSettings('<TestCaseFilter>Category!=Slow</TestCaseFilter>'),
    });
    assert.deepEqual(
      inRunsettings.notRun,
      [
        {
          folder: 'Shop.Tests',
          file: 'Shop.Tests/test.runsettings',
          reason: 'filters tests through TestCaseFilter (Category!=Slow)',
        },
      ],
      ref,
    );
  }

  // Subfolder .NET project with root Directory.Build.targets or sibling config/*.runsettings
  // preserves the subfolder command and still names the repository-level filter in notRun.
  const runSubInit = async (files: Files) => {
    const { root, host, lines } = makeHost(t);
    const repo = makeRepository(root, files);
    const exit = await run(['init', '--repository', repo], host);
    assert.equal(exit, EXIT.passed, lines.at(-1));
    const answer = JSON.parse(lines.at(-1)!) as { notRun?: unknown[] };
    const cfg = JSON.parse(readFileSync(join(repo, 'temrax.config.json'), 'utf8')) as {
      evidence: { stack: { commands: { cwd?: string; args?: string[] }[] } };
    };
    return { answer, commands: cfg.evidence.stack.commands };
  };

  const subTargets = await runSubInit({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(),
    'Directory.Build.targets':
      '<Project><PropertyGroup><VSTestTestCaseFilter>Level!=Remote</VSTestTestCaseFilter></PropertyGroup></Project>',
  });
  assert.equal(subTargets.commands[0]?.cwd, 'Shop.Tests');
  assert.equal(subTargets.commands[0]?.args?.[1], './Shop.Tests.csproj');
  assert.deepEqual(subTargets.answer.notRun, [
    {
      technology: '.NET',
      folder: '.',
      file: 'Directory.Build.targets',
      reason: 'filters tests through VSTestTestCaseFilter (Level!=Remote)',
    },
  ]);

  const subRunsettings = await runSubInit({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(
      '<RunSettingsFilePath>$(MSBuildProjectDirectory)\\..\\config\\lab.runsettings</RunSettingsFilePath>',
    ),
    'config/lab.runsettings': runSettings('<TestCaseFilter>Kind=Unit</TestCaseFilter>'),
  });
  assert.equal(subRunsettings.commands[0]?.cwd, 'Shop.Tests');
  assert.equal(subRunsettings.commands[0]?.args?.[1], './Shop.Tests.csproj');
  assert.deepEqual(subRunsettings.answer.notRun, [
    {
      technology: '.NET',
      folder: 'config',
      file: 'config/lab.runsettings',
      reason: 'filters tests through TestCaseFilter (Kind=Unit)',
    },
  ]);

  // Suffix comparison + nearest-to-project selection for unexpanded MSBuild variables:
  // $(CustomRoot)/config/unit.runsettings picks the nearest matching suffix and ignores unrelated files.
  const suffixNearest = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(
      '<RunSettingsFilePath>$(CustomRoot)/config/unit.runsettings</RunSettingsFilePath>',
    ),
    'Shop.Tests/config/unit.runsettings': runSettings(
      '<TestCaseFilter>Category=Nearest</TestCaseFilter>',
    ),
    'Other/config/unit.runsettings': runSettings('<TestCaseFilter>Category=Far</TestCaseFilter>'),
    'Other/unit.runsettings': runSettings('<TestCaseFilter>Category=WrongDir</TestCaseFilter>'),
  });
  assert.deepEqual(suffixNearest.notRun, [
    {
      folder: 'Shop.Tests/config',
      file: 'Shop.Tests/config/unit.runsettings',
      reason: 'filters tests through TestCaseFilter (Category=Nearest)',
    },
  ]);

  // Root Directory.Build.props with $(MSBuildProjectDirectory) resolves against project directories only,
  // never the unrelated root directory.
  const sharedPropsProjectDir = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(),
    'Directory.Build.props':
      '<Project><PropertyGroup><RunSettingsFilePath>$(MSBuildProjectDirectory)/config/unit.runsettings</RunSettingsFilePath></PropertyGroup></Project>',
    'Shop.Tests/config/unit.runsettings': runSettings('<TestCaseFilter>Kind=Near</TestCaseFilter>'),
    'config/unit.runsettings': runSettings('<TestCaseFilter>Kind=Unrelated</TestCaseFilter>'),
  });
  assert.deepEqual(sharedPropsProjectDir.notRun, [
    {
      folder: 'Shop.Tests/config',
      file: 'Shop.Tests/config/unit.runsettings',
      reason: 'filters tests through TestCaseFilter (Kind=Near)',
    },
  ]);
  const sharedPropsUnfiltered = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(),
    'Directory.Build.props':
      '<Project><PropertyGroup><RunSettingsFilePath>$(MSBuildProjectDirectory)/config/unit.runsettings</RunSettingsFilePath></PropertyGroup></Project>',
    'Shop.Tests/config/unit.runsettings': runSettings('<MaxCpuCount>2</MaxCpuCount>'),
    'config/unit.runsettings': runSettings('<TestCaseFilter>Kind=Unrelated</TestCaseFilter>'),
  });
  assert.equal(sharedPropsUnfiltered.notRun, undefined);

  // Nested SolutionDir, property-prefixed suffix ($(CustomRoot)config/unit.runsettings),
  // and Directory.Build.props scoped only to projects inheriting from it.
  const nestedSolution = configured({
    'server/Shop.sln':
      'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Shop.Tests", "Shop.Tests\\Shop.Tests.csproj", "{1}"\nEndProject\n',
    'server/Shop.Tests/Cart.cs': cs['Shop.Tests/Cart.cs'],
    'server/Shop.Tests/Shop.Tests.csproj': proj(
      '<RunSettingsFilePath>$(SolutionDir)config/unit.runsettings</RunSettingsFilePath>',
    ),
    'server/config/unit.runsettings': runSettings('<TestCaseFilter>Kind=Server</TestCaseFilter>'),
    'config/unit.runsettings': runSettings('<TestCaseFilter>Kind=RootWrong</TestCaseFilter>'),
  });
  assert.deepEqual(nestedSolution.notRun, [
    {
      folder: 'server/config',
      file: 'server/config/unit.runsettings',
      reason: 'filters tests through TestCaseFilter (Kind=Server)',
    },
  ]);

  const propNoSlash = configured({
    ...cs,
    'Shop.Tests/Shop.Tests.csproj': proj(
      '<RunSettingsFilePath>$(CustomRoot)config/unit.runsettings</RunSettingsFilePath>',
    ),
    'Shop.Tests/unit.runsettings': runSettings(
      '<TestCaseFilter>Kind=WrongSibling</TestCaseFilter>',
    ),
    'Shop.Tests/config/unit.runsettings': runSettings(
      '<TestCaseFilter>Kind=MatchedConfig</TestCaseFilter>',
    ),
  });
  assert.deepEqual(propNoSlash.notRun, [
    {
      folder: 'Shop.Tests/config',
      file: 'Shop.Tests/config/unit.runsettings',
      reason: 'filters tests through TestCaseFilter (Kind=MatchedConfig)',
    },
  ]);

  const siblingPropsScope = configured({
    'A/Tests/Cart.cs': cs['Shop.Tests/Cart.cs'],
    'A/Tests/A.Tests.csproj': proj(),
    'A/Directory.Build.props':
      '<Project><PropertyGroup><RunSettingsFilePath>$(MSBuildProjectDirectory)/unit.runsettings</RunSettingsFilePath></PropertyGroup></Project>',
    'A/Tests/unit.runsettings': runSettings('<MaxCpuCount>2</MaxCpuCount>'),
    'B/Tests/Cart.cs': cs['Shop.Tests/Cart.cs'],
    'B/Tests/B.Tests.csproj': proj(),
    'B/Tests/unit.runsettings': runSettings('<TestCaseFilter>Kind=UnrelatedB</TestCaseFilter>'),
  });
  assert.equal(siblingPropsScope.notRun, undefined);

  // Quiet twins: plain project, empty/commented filter, referenced .runsettings without filter, unreferenced .runsettings.
  for (const files of [
    { ...cs, 'Shop.Tests/Shop.Tests.csproj': proj() },
    {
      ...cs,
      'Shop.Tests/Shop.Tests.csproj': proj(
        '<VSTestTestCaseFilter>  </VSTestTestCaseFilter><!-- <VSTestTestCaseFilter>Slow</VSTestTestCaseFilter> -->',
      ),
    },
    {
      ...cs,
      'Shop.Tests/Shop.Tests.csproj': proj(
        '<RunSettingsFilePath>$(MSBuildProjectDirectory)/test.runsettings</RunSettingsFilePath>',
      ),
      'Shop.Tests/test.runsettings': runSettings('<MaxCpuCount>2</MaxCpuCount>'),
    },
    {
      ...cs,
      'Shop.Tests/Shop.Tests.csproj': proj(),
      'Shop.Tests/test.runsettings': runSettings('<TestCaseFilter>Category!=Slow</TestCaseFilter>'),
    },
    {
      ...cs,
      'Shop.Tests/Shop.Tests.csproj': proj(
        '<RunSettingsFilePath>unit.runsettings</RunSettingsFilePath>',
      ),
      'Shop.Tests/unit.runsettings': runSettings('<MaxCpuCount>2</MaxCpuCount>'),
      'Other/unit.runsettings': runSettings('<TestCaseFilter>Category!=Slow</TestCaseFilter>'),
    },
  ] as Readonly<Record<string, string>>[]) {
    const quiet = configured(files);
    assert.equal(quiet.notRun, undefined, JSON.stringify(Object.keys(files)));
  }
});
