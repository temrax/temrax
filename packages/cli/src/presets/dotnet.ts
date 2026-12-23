// Setup reads project declarations only. Invoking MSBuild, even to query a
// property, can execute code from the checkout.
import { posix } from 'node:path';
import { decodeJsonText } from '@temrax/schema/json-text';
import { UnreadableReport } from '../commands/formats/types.ts';
import { readXml, type XmlElement } from '../commands/formats/xml.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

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

class Unclear extends Error {
  readonly fullMessage?: string;
  constructor(message: string, fullMessage?: string) {
    super(message);
    this.fullMessage = fullMessage;
  }
}

type PropertyStep =
  | {
      readonly kind: 'property';
      readonly name: string;
      readonly raw: string;
      readonly conditional: boolean;
    }
  | { readonly kind: 'parent-import'; readonly levels: number }
  | { readonly kind: 'unread-import' };

const xmlEntities: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function decodeXmlText(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&]+);/gu, (match, name: string) => {
    if (Object.hasOwn(xmlEntities, name)) return xmlEntities[name]!;
    const numeric = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/u.exec(name);
    if (!numeric) return match;
    const code = parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 16 : 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : match;
  });
}

function attributeValue(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu').exec(attrs);
  if (!match) return undefined;
  return decodeXmlText(match[1] ?? match[2] ?? '');
}

function parentImportLevels(
  projectAttr: string | undefined,
  condition: string | undefined,
): number {
  if (!projectAttr) return 0;
  if (condition && condition.trim() !== "'' != " + projectAttr) return 0;
  const match =
    /^\$\(\[MSBuild\]::GetPathOfFileAbove\(\s*('?)Directory\.Build\.props\1\s*,\s*('?)\$\(MSBuildThisFileDirectory\)(\.\.(?:\/\.\.)*)\/?\2\s*\)\)$/u.exec(
      projectAttr.replaceAll('\\', '/'),
    );
  return match ? match[3]!.split('/').length : 0;
}

function propertyStepsOf(source: string): readonly PropertyStep[] {
  const steps: PropertyStep[] = [];
  const tagPattern = /<(\/?)([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[^<>]*?)?)(\/?)>/gu;
  const stack: {
    readonly name: string;
    readonly conditional: boolean;
    readonly contentStart: number;
    hasChildren: boolean;
  }[] = [];
  for (const match of source.matchAll(tagPattern)) {
    const closing = match[1] === '/';
    const rawName = match[2]!;
    const attrs = match[3] ?? '';
    const selfClosing = match[4] === '/';
    const local = rawName.slice(rawName.indexOf(':') + 1).toLowerCase();
    const start = match.index!;
    const end = start + match[0]!.length;
    if (closing) {
      const frame = stack.pop();
      const parent = stack.at(-1);
      if (frame && parent?.name === 'propertygroup' && !frame.hasChildren) {
        steps.push({
          kind: 'property',
          name: frame.name,
          raw: decodeXmlText(source.slice(frame.contentStart, start)).trim(),
          conditional: frame.conditional,
        });
      }
      continue;
    }
    const parent = stack.at(-1);
    if (parent) parent.hasChildren = true;
    const parentConditional = parent?.conditional ?? false;
    if (local === 'import') {
      const projectAttr = attributeValue(attrs, 'Project');
      const condition = attributeValue(attrs, 'Condition');
      const sdkAttr = attributeValue(attrs, 'Sdk');
      const levels =
        !parentConditional && !sdkAttr ? parentImportLevels(projectAttr, condition) : 0;
      steps.push(levels > 0 ? { kind: 'parent-import', levels } : { kind: 'unread-import' });
    }
    const conditional = parentConditional || local === 'choose' || /\bCondition\s*=/iu.test(attrs);
    if (selfClosing) {
      if (parent?.name === 'propertygroup') {
        steps.push({ kind: 'property', name: local, raw: '', conditional });
      }
      continue;
    }
    stack.push({ name: local, conditional, contentStart: end, hasChildren: false });
  }
  return steps;
}

function expandProperty(
  raw: string,
  env: ReadonlyMap<string, string | '?'>,
  deps: ReadonlyMap<string, ReadonlySet<string>>,
  tainted: ReadonlySet<string>,
): { readonly value: string | '?'; readonly refs: ReadonlySet<string> } {
  const refs = new Set<string>();
  if (!raw.includes('$')) return { value: raw.toLowerCase(), refs };
  let failed = false;
  const expanded = raw.replace(/\$\(([A-Za-z_][A-Za-z0-9_.-]*)\)/gu, (_, prop: string) => {
    const key = prop.toLowerCase();
    refs.add(key);
    for (const nested of deps.get(key) ?? []) refs.add(nested);
    const resolved = env.get(key);
    if (resolved === undefined || resolved === '?' || tainted.has(key)) {
      failed = true;
      return '';
    }
    return resolved;
  });
  if (failed || expanded.includes('$')) return { value: '?', refs };
  return { value: expanded.trim().toLowerCase(), refs };
}

function findPropsAtOrAbove(
  folders: readonly string[],
  startDepth: number,
  pathSet: ReadonlySet<string>,
): string | null {
  for (let depth = startDepth; depth >= 0; depth--) {
    const props =
      depth === 0
        ? 'Directory.Build.props'
        : `${folders.slice(0, depth).join('/')}/Directory.Build.props`;
    if (pathSet.has(props)) return props;
  }
  return null;
}

function resolveTargetProperties(
  own: ParsedDeclarations,
  propsByFile: ReadonlyMap<string, ParsedDeclarations>,
  nearestProps: ParsedDeclarations | undefined,
  late: ParsedDeclarations | undefined,
  pathSet: ReadonlySet<string>,
): { readonly single: string | undefined; readonly multiple: string | undefined } {
  const env = new Map<string, string | '?'>();
  const deps = new Map<string, ReadonlySet<string>>();
  const tainted = new Set<string>();
  const seen = new Set<string>();

  const apply = (item: ParsedDeclarations) => {
    if (seen.has(item.file)) return;
    seen.add(item.file);
    const itemFolders = item.file.split('/').slice(0, -1);
    for (const step of item.steps) {
      if (step.kind === 'parent-import') {
        const startDepth = itemFolders.length - step.levels;
        if (startDepth < 0) {
          for (const key of env.keys()) tainted.add(key);
          continue;
        }
        const parentPath = findPropsAtOrAbove(itemFolders, startDepth, pathSet);
        const parentItem = parentPath ? propsByFile.get(parentPath) : undefined;
        if (parentItem) apply(parentItem);
        continue;
      }
      if (step.kind === 'unread-import') {
        for (const key of env.keys()) tainted.add(key);
        continue;
      }
      if (step.conditional) {
        env.set(step.name, '?');
        deps.delete(step.name);
        tainted.delete(step.name);
        continue;
      }
      const { value, refs } = expandProperty(step.raw, env, deps, tainted);
      env.set(step.name, value);
      deps.set(step.name, refs);
      tainted.delete(step.name);
    }
  };

  if (nearestProps) apply(nearestProps);
  apply(own);

  const lateNames = new Set(
    (late?.steps ?? [])
      .filter(
        (step): step is Extract<PropertyStep, { kind: 'property' }> => step.kind === 'property',
      )
      .map((entry) => entry.name),
  );
  const relevant = new Set<string>(['targetframework', 'targetframeworks']);
  for (const key of ['targetframework', 'targetframeworks']) {
    for (const ref of deps.get(key) ?? []) relevant.add(ref);
  }
  const hasEarlier = env.has('targetframework') || env.has('targetframeworks');
  if (late) {
    if (hasEarlier) {
      for (const key of relevant) {
        if (lateNames.has(key)) throw new Unclear(`${late.file} TargetFrameworks`);
      }
    } else if (lateNames.has('targetframework') || lateNames.has('targetframeworks')) {
      apply(late);
    }
  }

  const singleRaw = env.get('targetframework');
  const multipleRaw = env.get('targetframeworks');
  if (singleRaw === '?' || multipleRaw === '?') {
    throw new Unclear('TargetFramework or TargetFrameworks');
  }
  return {
    single: singleRaw === undefined || singleRaw === '' ? undefined : singleRaw,
    multiple: multipleRaw === undefined || multipleRaw === '' ? undefined : multipleRaw,
  };
}

const solutionFolderGuid = '2150e333-8fdc-42a3-9474-1a3956d46de8';

function solutionProjects(file: string, text: string): readonly string[] | null {
  const dir = posix.dirname(file);
  const normalize = (raw: string) => {
    const clean = raw.trim().replaceAll('\\', '/');
    if (!clean) return null;
    const joined = dir === '.' ? posix.normalize(clean) : posix.normalize(posix.join(dir, clean));
    return joined.startsWith('../') ? null : joined.toLowerCase();
  };
  const found: string[] = [];
  if (file.toLowerCase().endsWith('.slnx')) {
    try {
      const root = readXml(Buffer.from(text));
      const walk = (element: XmlElement) => {
        if (element.name.toLowerCase() === 'project') {
          const path = element.attributes.get('Path') ?? element.attributes.get('path');
          const resolved = path ? normalize(path) : null;
          if (resolved) found.push(resolved);
        }
        for (const child of element.children) walk(child);
      };
      walk(root);
    } catch {
      return null;
    }
    return found.length > 0 ? found : null;
  }
  const projectLine = /^[ \t]*Project\s*\(\s*"\{([^}"]+)\}"\s*\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"/gmu;
  for (const match of text.matchAll(projectLine)) {
    if (match[1]!.toLowerCase() === solutionFolderGuid) continue;
    const resolved = normalize(match[2]!);
    if (resolved) found.push(resolved);
  }
  return found.length > 0 ? found : null;
}

function isTestProjectCandidate(
  project: PresetProject,
  path: string,
  index: ProjectIndex,
): boolean {
  try {
    const { own, sources, late } = projectDeclarations(project, path, index);
    const has = (name: string) => sources.some((item) => item.packages.has(name));
    const mstest = own.sdk === 'mstest.sdk';
    const packages = [...testPackages].filter(has);
    const classic =
      !own.sdk &&
      (sources.some((item) => item.testReference) || classicPackages(project, path, index.pathSet));
    const detected = mstest || classic || packages.length > 0;
    const sourceOf = (key: string) => sources.find((item) => item.values.has(key));
    const marker = sourceOf('istestproject');
    if (!detected && marker !== own && marker?.values.get('istestproject') === '?') return false;
    const readBool = (key: string): boolean | 'unclear' | undefined => {
      const source = sourceOf(key);
      if (!source) return undefined;
      if (late && source !== late && late.values.has(key)) return 'unclear';
      const literal = source.values.get(key);
      return literal === 'true' ? true : literal === 'false' ? false : 'unclear';
    };
    const explicit = readBool('istestproject');
    if (explicit === 'unclear') return true;
    if (explicit === false) return false;
    if (mstest) {
      const app = readBool('istestapplication');
      if (app === 'unclear') return true;
      if (app === false) return false;
    }
    if (!explicit && !mstest && packages.length === 1 && has('nunit')) {
      const packable = readBool('ispackable');
      if (packable === 'unclear') return true;
      if (packable === true) return false;
    }
    return Boolean(explicit ?? detected);
  } catch (error) {
    if (error instanceof Unclear || error instanceof UnreadableReport) return true;
    throw error;
  }
}

function solutionMembership(
  project: PresetProject,
  index: ProjectIndex,
): { readonly file: string; readonly members: ReadonlySet<string> } | null {
  const solutions = project.paths.filter(
    (file) => !file.includes('/') && /\.slnx?$/iu.test(file) && projectPath(file),
  );
  if (solutions.length !== 1) return null;
  const file = solutions[0]!;
  const text = project.read(file);
  if (!text) return null;
  const parsed = solutionProjects(file, text);
  if (!parsed) return null;
  const members = new Set(parsed);
  const hasTestMember = project.paths.some(
    (entry) =>
      /\.(?:cs|fs|vb)proj$/iu.test(entry) &&
      projectPath(entry) &&
      members.has(entry.toLowerCase()) &&
      isTestProjectCandidate(project, entry, index),
  );
  return hasTestMember ? { file, members } : null;
}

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
  return {
    sdk,
    packages,
    values,
    steps: propertyStepsOf(source),
    testReference,
    parent: parentLevels(root),
  };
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
  const propsByFile = new Map<string, ParsedDeclarations>();
  let nearestProps: ParsedDeclarations | undefined;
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
    if (!nearestProps) nearestProps = item;
    propsByFile.set(props, item);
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
    return { own, sources: [...sources, late], propsByFile, nearestProps, late };
  }
  return { own, sources, propsByFile, nearestProps, late: undefined };
}

function settings(project: PresetProject, path: string, index: ProjectIndex) {
  const { own, sources, propsByFile, nearestProps, late } = projectDeclarations(
    project,
    path,
    index,
  );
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
    if (!included && !has('microsoft.testing.extensions.trxreport')) {
      const plainPath = /^[A-Za-z0-9_./-]+$/u.test(path);
      const installAdvice = plainPath
        ? `Add it with \`dotnet add ${path} package Microsoft.Testing.Extensions.TrxReport\``
        : `Add the Microsoft.Testing.Extensions.TrxReport package to "${path}"`;
      throw new Unclear(
        'Microsoft.Testing.Extensions.TrxReport',
        `Cannot determine how to test "${path}" (Microsoft.Testing.Extensions.TrxReport is not referenced). ${installAdvice}, or name the command with --test-command, --test-format trx and --test-reports.`,
      );
    }
  }
  const { single, multiple } = resolveTargetProperties(
    own,
    propsByFile,
    nearestProps,
    late,
    index.pathSet,
  );
  const targets = (single ?? multiple ?? '')
    .split(';')
    .map((target) => target.trim())
    .filter(Boolean);
  if (
    (single && multiple) ||
    targets.length === 0 ||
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
  const solution = solutionMembership(project, index);
  const commands: PresetCommand[] = [];
  const notRun: NotRun[] = [];
  for (const file of project.paths) {
    if (!/\.(?:cs|fs|vb)proj$/iu.test(file) || !projectPath(file)) continue;
    if (solution !== null && !solution.members.has(file.toLowerCase())) {
      if (isTestProjectCandidate(project, file, index)) {
        notRun.push({
          folder: posix.dirname(file),
          file: solution.file,
          reason: `does not include "${file}"`,
        });
      }
      continue;
    }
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
      if (error instanceof Unclear && error.fullMessage) return error.fullMessage;
      return `Cannot determine how to test "${file}" (${error.message}). Name the command with --test-command, --test-format trx and --test-reports.`;
    }
  }
  return {
    commands,
    environment: commands.length ? environment : [],
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}
