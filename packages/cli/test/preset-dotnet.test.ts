import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/dotnet.ts';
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

test('the SDK templates use VSTest by default, including the MSTest package', () => {
  for (const kind of ['xunit', 'nunit', 'mstest']) {
    const { commands } = configured({ 'Demo.csproj': project(kind) });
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

test('each target needs a separate report, including targets from shared properties', () => {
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

test('only explicit native platform selection with a TRX extension gets platform arguments', () => {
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
  assert.deepEqual(configured(files).commands[0]!.args, args);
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
    process.platform === 'win32' ? '@echo started > started' : '#!/bin/sh\ntouch started\n',
  );
  chmodSync(trap, 0o755);
  const exit = await run(['init', '--repository', repository], {
    ...host,
    environment: { ...host.environment, PATH: [root, host.environment.PATH].join(delimiter) },
  });
  assert.equal(exit, EXIT.passed, lines.at(-1));
  assert.ok(!existsSync(join(repository, 'started')));
  assert.ok(!existsSync(join(repository, 'tests', 'started')));
  return readFileSync(join(repository, 'temrax.config.json'), 'utf8');
}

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
