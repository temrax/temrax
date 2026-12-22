// Setup reads project declarations only. Invoking MSBuild, even to query a
// property, can execute code from the checkout.
import { decodeJsonText } from '@temrax/schema/json-text';
import { UnreadableReport } from '../commands/formats/types.ts';
import { readXml, type XmlElement } from '../commands/formats/xml.ts';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = '.NET';
export const markers = [
  '*.sln',
  '*.slnx',
  '*.csproj',
  '*.fsproj',
  '*.vbproj',
  'global.json',
  'Directory.Build.props',
];

// Use the same exclusions for project markers and for a solution's children.
export const projectPath = (path: string) =>
  !/(?:^|\/)(?:bin|obj|vendor|fixtures|examples?|samples?|node_modules|third_party|testdata|__tests__|docs)\//iu.test(
    path,
  );

const environment = [
  'DOTNET_ROOT',
  'DOTNET_ROOT_X64',
  'DOTNET_ROOT_X86',
  'DOTNET_ROOT_ARM64',
  'DOTNET_CLI_HOME',
  'NUGET_PACKAGES',
  'APPDATA',
  'ProgramFiles',
];

class Unclear extends Error {}

function usesNativePlatform(project: PresetProject): boolean {
  if (!project.paths.includes('global.json')) return false;
  const text = project.read('global.json');
  const unclear = () => new Unclear('global.json test.runner');
  if (!text) throw unclear();
  const settings = decodeJsonText(text.replace(/^\uFEFF/u, ''), 1024 * 1024, unclear);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw unclear();
  if (!('test' in settings)) return false;
  const test = settings.test;
  if (!test || typeof test !== 'object' || Array.isArray(test)) throw unclear();
  if (!('runner' in test) || test.runner === 'VSTest') return false;
  if (test.runner === 'Microsoft.Testing.Platform') return true;
  throw unclear();
}

const properties = new Set([
  'istestproject',
  'istestapplication',
  'targetframework',
  'targetframeworks',
  'testingplatformdotnettestsupport',
  'usevstest',
  'enablemicrosofttestingextensionstrxreport',
  'testingextensionsprofile',
]);
const testPackages = new Set([
  'microsoft.net.test.sdk',
  'mstest',
  'mstest.testframework',
  'xunit',
  'xunit.runner.visualstudio',
  'nunit',
  'nunit3testadapter',
  'mstest.testadapter',
  'xunit.v3',
  'xunit.v3.mtp-v1',
  'xunit.v3.mtp-v2',
]);

const frameworkTargets = new Set(['net462', 'net47', 'net471', 'net472', 'net48', 'net481']);
const testAssemblies = new Set([
  'microsoft.visualstudio.qualitytools.unittestframework',
  'microsoft.visualstudio.testplatform.testframework',
  'nunit.framework',
  'xunit',
  'xunit.core',
  'xunit.assert',
]);

function classicPackages(project: PresetProject, path: string): boolean {
  const config = path.slice(0, path.lastIndexOf('/') + 1) + 'packages.config';
  if (!project.paths.includes(config)) return false;
  const text = project.read(config);
  if (!text) throw new Unclear(config);
  return readXml(Buffer.from(text)).children.some((entry) => {
    const id = entry.attributes.get('id')?.trim().toLowerCase();
    return entry.name === 'package' && !!id && (testPackages.has(id) || id === 'xunit.core');
  });
}

// readXml keeps the structure and attributes. Read scalar values only for
// unconditional, literal properties. Leave evaluated properties to MSBuild.
function declarations(text: string) {
  const root = readXml(Buffer.from(text));
  if (root.name !== 'Project') throw new Unclear('Project');
  const sdk = root.attributes.get('Sdk')?.toLowerCase().split('/')[0];
  const packages = new Set<string>();
  let testReference = false;
  const values = new Map<string, string>();
  const source = text
    .replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/gu, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '?');
  function collect(element: XmlElement, conditional: boolean): void {
    const name = element.name.toLowerCase();
    conditional ||= element.attributes.has('Condition') || name === 'choose';
    if (name === 'reference') {
      const assembly = element.attributes.get('Include')?.split(',')[0]?.trim().toLowerCase();
      if (assembly && testAssemblies.has(assembly)) testReference = true;
    }
    if (name === 'packagereference') {
      const include = element.attributes.get('Include')?.trim().toLowerCase();
      if (include) {
        if (include === 'tunit' || include.startsWith('tunit.')) throw new Unclear('TUnit');
        if (
          conditional &&
          (testPackages.has(include) || include === 'microsoft.testing.extensions.trxreport')
        )
          throw new Unclear('conditional PackageReference ' + include);
        packages.add(include);
      }
    }
    if (properties.has(name)) {
      const match = new RegExp('<' + name + '\\s*>([^<]*)</' + name + '\\s*>', 'iu').exec(source);
      const literal = match?.[1]?.trim().toLowerCase();
      values.set(name, conditional || values.has(name) || !literal ? '?' : literal);
    }
    for (const child of element.children) collect(child, conditional);
  }
  collect(root, false);
  return { sdk, packages, values, testReference };
}

function settings(project: PresetProject, path: string) {
  const read = (file: string) => {
    const text = project.read(file);
    if (!text) throw new Unclear(file);
    return declarations(text);
  };
  const own = read(path);
  const sources = [own];
  for (const name of ['Directory.Build.props', 'Directory.Build.targets']) {
    const closest = project.paths
      .filter(
        (file) =>
          (file === name || file.endsWith('/' + name)) &&
          path.startsWith(file.slice(0, -name.length)),
      )
      .sort((a, b) => b.length - a.length)[0];
    if (closest) sources.push(read(closest));
  }
  function value(name: string): string | undefined {
    const literals = sources
      .map((item) => item.values.get(name.toLowerCase()))
      .filter((item) => item !== undefined);
    if (literals.length > 1 || literals[0] === '?') throw new Unclear(name);
    return literals[0];
  }
  function flag(name: string) {
    const literal = value(name);
    if (literal !== undefined && literal !== 'true' && literal !== 'false') throw new Unclear(name);
    return literal === undefined ? undefined : literal === 'true';
  }
  const has = (name: string) => sources.some((item) => item.packages.has(name));
  const mstest = own.sdk === 'mstest.sdk';
  const tests =
    flag('IsTestProject') ??
    (mstest ||
      [...testPackages].some(has) ||
      (!own.sdk && (sources.some((item) => item.testReference) || classicPackages(project, path))));
  if (!tests || (mstest && flag('IsTestApplication') === false)) return null;
  if (!own.sdk) return 'classic';
  const native = usesNativePlatform(project);
  const vstest = flag('UseVSTest');
  if (!native && (flag('TestingPlatformDotnetTestSupport') || (mstest && !vstest)))
    throw new Unclear('TestingPlatformDotnetTestSupport or MSTest.Sdk runner');
  if (native) {
    if (vstest) throw new Unclear('UseVSTest with global.json test.runner');
    const enabled = flag('EnableMicrosoftTestingExtensionsTrxReport');
    const profile = value('TestingExtensionsProfile') ?? 'default';
    const included = mstest && (enabled ?? ['default', 'allmicrosoft'].includes(profile));
    if (!included && !has('microsoft.testing.extensions.trxreport'))
      throw new Unclear('Microsoft.Testing.Extensions.TrxReport');
  }
  const single = value('TargetFramework');
  const multiple = value('TargetFrameworks');
  const targets = (single ?? multiple ?? '').split(';').map((target) => target.trim());
  if (
    (single && multiple) ||
    (single && targets.length !== 1) ||
    new Set(targets).size !== targets.length ||
    targets.some(
      (target) =>
        !frameworkTargets.has(target) &&
        !/^net(?:[5-9]|[1-9]\d+)\.\d+(?:-[a-z0-9.]+)?$/u.test(target),
    )
  )
    throw new Unclear('TargetFramework or TargetFrameworks');
  const framework = targets.find((target) => frameworkTargets.has(target));
  if (framework && (native || process.platform !== 'win32'))
    throw new Unclear(framework + ' requires Windows and VSTest');
  return { native, targets };
}

function testCommand(name: string, file: string, target: string, native: boolean): PresetCommand {
  const report = name + '.trx';
  return {
    name,
    tool: 'dotnet',
    format: 'trx',
    args: [
      'test',
      ...(native ? ['--project'] : []),
      './' + file,
      '-f',
      target,
      '--no-restore',
      native ? '-p:UseSharedCompilation=false' : '--disable-build-servers',
      '--results-directory',
      '{reports}',
      ...(native
        ? ['--report-trx', '--report-trx-filename', report]
        : ['--logger', 'trx;LogFileName=' + report]),
    ],
    reports: [{ files: '{reports}/' + report }],
  };
}

export function commands(project: PresetProject): PresetAnswer {
  const commands: PresetCommand[] = [];
  for (const file of project.paths) {
    if (!/\.(?:cs|fs|vb)proj$/iu.test(file) || !projectPath(file)) continue;
    try {
      const test = settings(project, file);
      if (!test) continue;
      if (test === 'classic')
        return (
          'Classic .NET test project "' +
          file +
          '" needs a Windows build and test command. Commit test-framework.cmd in the repository root ' +
          'to rebuild and run VSTest into tests.trx in its first argument. For this project alone use ' +
          'temrax init --test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"'
        );
      if (/[{};\\]/u.test(file)) throw new Unclear('project path');
      for (const target of test.targets)
        commands.push(testCommand('dotnet-' + (commands.length + 1), file, target, test.native));
    } catch (error) {
      if (!(error instanceof Unclear || error instanceof UnreadableReport)) throw error;
      return `Cannot determine how to test "${file}" (${error.message}). Name the command with --test-command, --test-format trx and --test-reports.`;
    }
  }
  return { commands, environment: commands.length ? environment : [] };
}
