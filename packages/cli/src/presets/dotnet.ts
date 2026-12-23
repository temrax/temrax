// Setup reads project declarations only. Invoking MSBuild, even to query a
// property, can execute code from the checkout.
import { posix } from 'node:path';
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

interface ProjectIndex {
  readonly pathSet: ReadonlySet<string>;
  readonly declarationsCache: Map<string, ParsedDeclarations>;
  nativePlatform?: boolean;
}

type ParsedDeclarations = ReturnType<typeof declarations> & { readonly file: string };

function usesNativePlatform(project: PresetProject, index: ProjectIndex): boolean {
  if (index.nativePlatform !== undefined) return index.nativePlatform;
  if (!index.pathSet.has('global.json')) {
    index.nativePlatform = false;
    return false;
  }
  const text = project.read('global.json');
  const unclear = () => new Unclear('global.json test.runner');
  if (!text) throw unclear();
  const settings = decodeJsonText(text.replace(/^\uFEFF/u, ''), 1024 * 1024, unclear);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw unclear();
  if (!('test' in settings)) {
    index.nativePlatform = false;
    return false;
  }
  const test = settings.test;
  if (!test || typeof test !== 'object' || Array.isArray(test)) throw unclear();
  if (!('runner' in test) || test.runner === 'VSTest') {
    index.nativePlatform = false;
    return false;
  }
  if (test.runner === 'Microsoft.Testing.Platform') {
    index.nativePlatform = true;
    return true;
  }
  throw unclear();
}

const properties = new Set([
  'istestproject',
  'ispackable',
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

function classicPackages(
  project: PresetProject,
  path: string,
  pathSet: ReadonlySet<string>,
): boolean {
  const config = path.slice(0, path.lastIndexOf('/') + 1) + 'packages.config';
  if (!pathSet.has(config)) return false;
  const text = project.read(config);
  if (!text) throw new Unclear(config);
  return readXml(Buffer.from(text)).children.some((entry) => {
    const id = entry.attributes.get('id')?.trim().toLowerCase();
    return entry.name === 'package' && !!id && (testPackages.has(id) || id === 'xunit.core');
  });
}

// Only the literal parent lookup documented by MSBuild. Never evaluate an
// import or walk outside the list of tracked files supplied by setup.
function parentLevels(root: XmlElement): number {
  for (const child of root.children) {
    if (child.name !== 'Import') continue;
    const path = child.attributes.get('Project');
    if (!path) continue;
    const condition = child.attributes.get('Condition');
    if (condition && condition.trim() !== "'' != " + path) continue;
    const match =
      /^\$\(\[MSBuild\]::GetPathOfFileAbove\(\s*('?)Directory\.Build\.props\1\s*,\s*('?)\$\(MSBuildThisFileDirectory\)(\.\.(?:\/\.\.)*)\/?\2\s*\)\)$/u.exec(
        path.replaceAll('\\', '/'),
      );
    if (match) return match[3]!.split('/').length;
  }
  return 0;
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
  return { sdk, packages, values, testReference, parent: parentLevels(root) };
}

function projectDeclarations(project: PresetProject, path: string, index: ProjectIndex) {
  const read = (file: string, cache: boolean): ParsedDeclarations => {
    if (cache) {
      const hit = index.declarationsCache.get(file);
      if (hit) return hit;
    }
    const text = project.read(file);
    if (!text) throw new Unclear(file);
    const parsed = { file, ...declarations(text) };
    if (cache) index.declarationsCache.set(file, parsed);
    return parsed;
  };
  const own = read(path, false);
  const sources = [own];
  const folders = path.split('/').slice(0, -1);
  // The project overrides its nearest props, which can itself import defaults.
  for (let depth = folders.length; depth >= 0;) {
    const props =
      depth === 0
        ? 'Directory.Build.props'
        : `${folders.slice(0, depth).join('/')}/Directory.Build.props`;
    if (!index.pathSet.has(props)) {
      depth--;
      continue;
    }
    const item = read(props, true);
    sources.push(item);
    if (!item.parent) break;
    depth -= item.parent;
  }
  for (let depth = folders.length; depth >= 0; depth--) {
    const file =
      depth === 0
        ? 'Directory.Build.targets'
        : `${folders.slice(0, depth).join('/')}/Directory.Build.targets`;
    if (!index.pathSet.has(file)) continue;
    const late = read(file, true);
    return { own, sources: [...sources, late], late };
  }
  return { own, sources, late: undefined };
}

function settings(project: PresetProject, path: string, index: ProjectIndex) {
  const { own, sources, late } = projectDeclarations(project, path, index);
  const sourceOf = (key: string) => sources.find((item) => item.values.has(key));
  function value(name: string): string | undefined {
    const key = name.toLowerCase();
    const source = sourceOf(key);
    if (!source) return undefined;
    const literal = source.values.get(key);
    if (late && source !== late && late.values.has(key)) throw new Unclear(late.file + ' ' + name);
    if (literal === '?') throw new Unclear(source.file + ' ' + name);
    return literal;
  }
  function flag(name: string) {
    const literal = value(name);
    if (literal !== undefined && literal !== 'true' && literal !== 'false') throw new Unclear(name);
    return literal === undefined ? undefined : literal === 'true';
  }
  const has = (name: string) => sources.some((item) => item.packages.has(name));
  const mstest = own.sdk === 'mstest.sdk';
  const packages = [...testPackages].filter(has);
  const classic =
    !own.sdk &&
    (sources.some((item) => item.testReference) || classicPackages(project, path, index.pathSet));
  const marker = sourceOf('istestproject');
  const detected = mstest || classic || packages.length > 0;
  // A shared condition for test projects also reaches unrelated applications.
  if (!detected && marker !== own && marker?.values.get('istestproject') === '?') return null;
  const explicit = flag('IsTestProject');
  if (!(explicit ?? detected) || (mstest && flag('IsTestApplication') === false)) return null;
  if (!own.sdk) return 'classic';
  // A packable helper can use NUnit assertions without hosting a test suite.
  if (!explicit && !mstest && packages.length === 1 && has('nunit') && flag('IsPackable'))
    return null;
  const native = usesNativePlatform(project, index);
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

/** The longest name of a command that the configuration allows. */
const MAXIMUM_NAME = 32;
const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-|-$/gu, '');

/** Names the project and its framework, such as `shop-tests-net10-0`. A stopped run shows it. */
function commandName(file: string, target: string, commands: readonly PresetCommand[]): string {
  const project = words(posix.basename(file).replace(/\.[^.]+$/u, '')).replace(/^[^a-z]+/u, '');
  const framework = words(target).slice(0, 16).replace(/-$/u, '');
  for (let count = 1; ; count += 1) {
    const end = `-${framework}${count === 1 ? '' : `-${count}`}`;
    const start = (project || 'dotnet').slice(0, MAXIMUM_NAME - end.length).replace(/-$/u, '');
    if (!commands.some(({ name }) => name === start + end)) return start + end;
  }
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
  const index: ProjectIndex = {
    pathSet: new Set(project.paths),
    declarationsCache: new Map(),
  };
  const commands: PresetCommand[] = [];
  for (const file of project.paths) {
    if (!/\.(?:cs|fs|vb)proj$/iu.test(file) || !projectPath(file)) continue;
    try {
      const test = settings(project, file, index);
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
        commands.push(testCommand(commandName(file, target, commands), file, target, test.native));
    } catch (error) {
      if (!(error instanceof Unclear || error instanceof UnreadableReport)) throw error;
      return `Cannot determine how to test "${file}" (${error.message}). Name the command with --test-command, --test-format trx and --test-reports.`;
    }
  }
  return { commands, environment: commands.length ? environment : [] };
}
