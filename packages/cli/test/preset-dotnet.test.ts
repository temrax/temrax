import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { projectFiles, recognizedCommands } from '../src/commands/setup.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/dotnet.ts';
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
        name: 'demo-net10-0',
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
          'trx;LogFileName=demo-net10-0.trx',
        ],
        reports: [{ files: '{reports}/demo-net10-0.trx' }],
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
    const name = `${path[0]!.toLowerCase()}-net10-0`;
    assert.equal(commands[index].name, name);
    assert.deepEqual(commands[index].reports, [{ files: `{reports}/${name}.trx` }]);
  }
  const unsupported = setup({ ...files, 'tests/B/B.fsproj': project('native') });
  assert.ok(typeof unsupported === 'string' && unsupported.includes('tests/B/B.fsproj'));
});

test('the name of a command says which project and framework it tests', async (t) => {
  const targets = '<TargetFrameworks>net8.0;net10.0</TargetFrameworks>';
  const several = project('xunit').replace(/<TargetFramework>[^<]*<\/TargetFramework>/u, targets);
  assert.ok(several.includes(targets));
  const { commands } = JSON.parse(
    await initialize(t, {
      'App.sln': '',
      'a/Shop.Tests/Shop.Tests.csproj': several,
      'b/Shop.Tests/Shop.Tests.csproj': project('xunit'),
      'c/Shop.EntityFrameworkCoreIntegration.Tests.csproj': project('xunit'),
      'd/3.csproj': project('xunit'),
    }),
  ).evidence.stack;
  assert.deepEqual(
    commands.map(({ name }: { name: string }) => name),
    [
      'shop-tests-net8-0',
      'shop-tests-net10-0',
      'shop-tests-net10-0-2',
      'shop-entityframeworkcore-net10-0',
      'dotnet-net10-0',
    ],
  );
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
    assert.deepEqual(command.reports, [{ files: `{reports}/${'abc'[index]}-net10-0.trx` }]);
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
    'demo-net10-0.trx',
  ];
  const [command] = JSON.parse(await initialize(t, files)).evidence.stack.commands;
  assert.deepEqual(command.args, args);
  assert.deepEqual(command.reports, [{ files: '{reports}/demo-net10-0.trx' }]);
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
    stack.environment.includes('NUGET_PACKAGES') && stack.environment.includes('DOTNET_ROOT'),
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
