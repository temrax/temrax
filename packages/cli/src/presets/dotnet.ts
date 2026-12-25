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

const templatePath = (path: string) => /(?:^|\/)templates\//iu.test(path);

const nonTemplateProjectPath = (path: string) =>
  !/(?:^|\/)(?:\.github|bin|obj|vendor|fixtures|examples?|samples?|node_modules|third_party|testdata|__tests__|docs)\//iu.test(
    path,
  );

// Use the same exclusions for project markers and for a solution's children.
// `templates/` holds template skeletons rather than projects unless a solution lists them.
export const projectPath = (path: string) => nonTemplateProjectPath(path) && !templatePath(path);

const environment = [
  'DOTNET_ROOT',
  'DOTNET_ROOT_X64',
  'DOTNET_ROOT_X86',
  'DOTNET_ROOT_ARM64',
  'DOTNET_CLI_HOME',
  'NUGET_PACKAGES',
  'APPDATA',
  'ProgramFiles',
  'MSBUILDDISABLENODEREUSE',
  'DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER',
];

class Unclear extends Error {
  readonly fullMessage?: string;
  constructor(message: string, fullMessage?: string) {
    super(message);
    this.fullMessage = fullMessage;
  }
}

type StepCondition = 'active' | 'inactive' | 'unknown';

type PropertyStep =
  | {
      readonly kind: 'property';
      readonly name: string;
      readonly raw: string;
      readonly condition: StepCondition;
      readonly osDependent: boolean;
    }
  | { readonly kind: 'parent-import'; readonly levels: number }
  | { readonly kind: 'file-import'; readonly project: string }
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

function literalImportTarget(
  fromFile: string,
  projectAttr: string | undefined,
  pathSet: ReadonlySet<string>,
  pathByLower: ReadonlyMap<string, string>,
): string | null {
  if (!projectAttr) return null;
  let cleaned = projectAttr.trim().replaceAll('\\', '/');
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^\$\(MSBuildThisFileDirectory\)\/?/iu, '');
  if (!cleaned || cleaned.includes('$')) return null;
  const dir = posix.dirname(fromFile);
  const resolved =
    dir === '.' ? posix.normalize(cleaned) : posix.normalize(posix.join(dir, cleaned));
  if (!resolved || resolved === '.' || resolved === '..' || resolved.startsWith('../')) return null;
  if (pathSet.has(resolved)) return resolved;
  return pathByLower.get(resolved.toLowerCase()) ?? null;
}

function parseOsToken(raw: string): 'os' | 'windows' | null {
  const trimmed = raw.trim();
  const quoted =
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'));
  if (!quoted || trimmed.length < 2) return null;
  const inner = trimmed.slice(1, -1);
  if (/^\$\(OS\)$/iu.test(inner)) return 'os';
  if (/^Windows_NT$/iu.test(inner)) return 'windows';
  return null;
}

/**
 * Evaluates only plain MSBuild OS conditions of the form `'$(OS)' == 'Windows_NT'` and
 * `'$(OS)' != 'Windows_NT'` (either operand order, single or double quotes) for the host OS.
 * Every other condition stays `'unknown'` so setup keeps refusing it.
 */
function evaluateOsCondition(condition: string, isWindows: boolean): StepCondition {
  const match = /^\s*([^=!]+?)\s*(==|!=)\s*([^=!]+?)\s*$/u.exec(condition);
  if (!match) return 'unknown';
  const left = parseOsToken(match[1]!);
  const right = parseOsToken(match[3]!);
  if (left === null || right === null || left === right) return 'unknown';
  const active = match[2] === '==' ? isWindows : !isWindows;
  return active ? 'active' : 'inactive';
}

function combineCondition(
  parent: StepCondition,
  own: StepCondition,
  inChoose: boolean,
): StepCondition {
  if (inChoose) return 'unknown';
  if (parent === 'inactive' || own === 'inactive') return 'inactive';
  if (parent === 'unknown' || own === 'unknown') return 'unknown';
  return 'active';
}

function propertyStepsOf(source: string, isWindows: boolean): readonly PropertyStep[] {
  const steps: PropertyStep[] = [];
  const tagPattern = /<(\/?)([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[^<>]*?)?)(\/?)>/gu;
  const stack: {
    readonly name: string;
    readonly condition: StepCondition;
    readonly osDependent: boolean;
    readonly inChoose: boolean;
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
          condition: frame.condition,
          osDependent: frame.osDependent,
        });
      }
      continue;
    }
    const parent = stack.at(-1);
    if (parent) parent.hasChildren = true;
    const parentCondition = parent?.condition ?? 'active';
    const parentInChoose = parent?.inChoose ?? false;
    const parentConditional = parentCondition !== 'active' || parentInChoose;
    if (local === 'import') {
      const projectAttr = attributeValue(attrs, 'Project');
      const condition = attributeValue(attrs, 'Condition');
      const sdkAttr = attributeValue(attrs, 'Sdk');
      const levels =
        !parentConditional && !sdkAttr ? parentImportLevels(projectAttr, condition) : 0;
      if (levels > 0) {
        steps.push({ kind: 'parent-import', levels });
      } else if (!parentConditional && !sdkAttr && !condition && projectAttr) {
        steps.push({ kind: 'file-import', project: projectAttr });
      } else {
        steps.push({ kind: 'unread-import' });
      }
    }
    const inChoose = parentInChoose || local === 'choose';
    const hasConditionAttr = /\bCondition\s*=/iu.test(attrs);
    const conditionAttr = hasConditionAttr ? attributeValue(attrs, 'Condition') : undefined;
    const ownCondition: StepCondition =
      local === 'choose'
        ? 'unknown'
        : !hasConditionAttr
          ? 'active'
          : conditionAttr === undefined
            ? 'unknown'
            : evaluateOsCondition(conditionAttr, isWindows);
    const ownOsDependent =
      !inChoose && hasConditionAttr && conditionAttr !== undefined && ownCondition !== 'unknown';
    const condition = combineCondition(parentCondition, ownCondition, inChoose);
    const osDependent = (parent?.osDependent ?? false) || ownOsDependent;
    if (selfClosing) {
      if (parent?.name === 'propertygroup') {
        steps.push({ kind: 'property', name: local, raw: '', condition, osDependent });
      }
      continue;
    }
    stack.push({
      name: local,
      condition,
      osDependent,
      inChoose,
      contentStart: end,
      hasChildren: false,
    });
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

function evaluateTargetProperties(
  own: ParsedDeclarations,
  propsByFile: ReadonlyMap<string, ParsedDeclarations>,
  nearestProps: ParsedDeclarations | undefined,
  late: ParsedDeclarations | undefined,
  index: ProjectIndex,
  readImport: (file: string) => ParsedDeclarations,
  flipOs: boolean,
): {
  readonly single: string | undefined;
  readonly multiple: string | undefined;
  readonly sawOsDependent: boolean;
} {
  const env = new Map<string, string | '?'>();
  const deps = new Map<string, ReadonlySet<string>>();
  const tainted = new Set<string>();
  const seen = new Set<string>();
  let sawOsDependent = false;

  const effectiveCondition = (step: Extract<PropertyStep, { kind: 'property' }>) => {
    if (!flipOs || !step.osDependent) return step.condition;
    if (step.condition === 'active') return 'inactive' as const;
    if (step.condition === 'inactive') return 'active' as const;
    return step.condition;
  };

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
        const parentPath = findPropsAtOrAbove(itemFolders, startDepth, index.pathSet);
        const parentItem = parentPath ? propsByFile.get(parentPath) : undefined;
        if (parentItem) apply(parentItem);
        continue;
      }
      if (step.kind === 'file-import') {
        const target = literalImportTarget(
          item.file,
          step.project,
          index.pathSet,
          index.pathByLower,
        );
        if (target === null) {
          for (const key of env.keys()) tainted.add(key);
          continue;
        }
        apply(readImport(target));
        continue;
      }
      if (step.kind === 'unread-import') {
        for (const key of env.keys()) tainted.add(key);
        continue;
      }
      if (step.osDependent) sawOsDependent = true;
      if (step.osDependent && env.has('os')) {
        env.set(step.name, '?');
        deps.delete(step.name);
        tainted.delete(step.name);
        continue;
      }
      const condition = effectiveCondition(step);
      if (condition === 'inactive') continue;
      if (condition === 'unknown') {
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
        (step): step is Extract<PropertyStep, { kind: 'property' }> =>
          step.kind === 'property' &&
          (effectiveCondition(step) !== 'inactive' || (step.osDependent && env.has('os'))),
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
    sawOsDependent,
  };
}

function isSupportedTargetToken(target: string): boolean {
  return (
    frameworkTargets.has(target) || /^net(?:[5-9]|[1-9]\d+)\.\d+(?:-[a-z0-9.]+)?$/u.test(target)
  );
}

function resolveTargetProperties(
  own: ParsedDeclarations,
  propsByFile: ReadonlyMap<string, ParsedDeclarations>,
  nearestProps: ParsedDeclarations | undefined,
  late: ParsedDeclarations | undefined,
  index: ProjectIndex,
  readImport: (file: string) => ParsedDeclarations,
): {
  readonly single: string | undefined;
  readonly multiple: string | undefined;
  readonly otherOsTargets: readonly string[];
} {
  const active = evaluateTargetProperties(
    own,
    propsByFile,
    nearestProps,
    late,
    index,
    readImport,
    false,
  );
  if (!active.sawOsDependent) {
    return { single: active.single, multiple: active.multiple, otherOsTargets: [] };
  }
  try {
    const other = evaluateTargetProperties(
      own,
      propsByFile,
      nearestProps,
      late,
      index,
      readImport,
      true,
    );
    const otherTargets = (other.single ?? other.multiple ?? '')
      .split(';')
      .map((target) => target.trim())
      .filter((target) => target.length > 0 && isSupportedTargetToken(target));
    return {
      single: active.single,
      multiple: active.multiple,
      otherOsTargets: [...new Set(otherTargets)],
    };
  } catch {
    return { single: active.single, multiple: active.multiple, otherOsTargets: [] };
  }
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

const isTunitPackage = (name: string) => name === 'tunit' || name.startsWith('tunit.');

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
    const hasTunit = sources.some((item) => [...item.packages].some(isTunitPackage));
    const classic =
      !own.sdk &&
      (sources.some((item) => item.testReference) || classicPackages(project, path, index.pathSet));
    const detected = mstest || classic || packages.length > 0 || hasTunit;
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
    if (!explicit && !mstest && !hasTunit && packages.length === 1 && has('nunit')) {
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

function solutionListedProjects(project: PresetProject): ReadonlySet<string> {
  const listed = new Set<string>();
  for (const file of project.paths) {
    if (!/\.slnx?$/iu.test(file) || !projectPath(file)) continue;
    const text = project.read(file);
    if (!text) continue;
    for (const member of solutionProjects(file, text) ?? []) listed.add(member);
  }
  return listed;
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
      nonTemplateProjectPath(entry) &&
      members.has(entry.toLowerCase()) &&
      isTestProjectCandidate(project, entry, index),
  );
  return hasTestMember ? { file, members } : null;
}

interface ProjectIndex {
  readonly pathSet: ReadonlySet<string>;
  readonly pathByLower: ReadonlyMap<string, string>;
  readonly declarationsCache: Map<string, ParsedDeclarations>;
  readonly isWindows: boolean;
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
  'enablenunitrunner',
  'enablemstestrunner',
  'usemicrosofttestingplatformrunner',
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
function declarations(text: string, isWindows: boolean) {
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
        if (
          conditional &&
          (testPackages.has(include) ||
            isTunitPackage(include) ||
            include === 'microsoft.testing.extensions.trxreport')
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
    steps: propertyStepsOf(source, isWindows),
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
    const parsed = { file, ...declarations(text, index.isWindows) };
    if (cache) index.declarationsCache.set(file, parsed);
    return parsed;
  };
  const readImport = (file: string) => read(file, true);
  const visited = new Set<string>();
  const appendWithImports = (item: ParsedDeclarations, out: ParsedDeclarations[]) => {
    if (visited.has(item.file)) return;
    visited.add(item.file);
    out.push(item);
    for (const step of item.steps) {
      if (step.kind !== 'file-import') continue;
      const target = literalImportTarget(item.file, step.project, index.pathSet, index.pathByLower);
      if (target !== null) appendWithImports(readImport(target), out);
    }
  };
  const own = read(path, false);
  const sources: ParsedDeclarations[] = [];
  appendWithImports(own, sources);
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
    appendWithImports(item, sources);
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
    const allSources = [...sources];
    appendWithImports(late, allSources);
    return { own, sources: allSources, propsByFile, nearestProps, late, readImport };
  }
  return { own, sources, propsByFile, nearestProps, late: undefined, readImport };
}

function settings(project: PresetProject, path: string, index: ProjectIndex) {
  const { own, sources, propsByFile, nearestProps, late, readImport } = projectDeclarations(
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
  const hasTunit = sources.some((item) => [...item.packages].some(isTunitPackage));
  const classic =
    !own.sdk &&
    (sources.some((item) => item.testReference) || classicPackages(project, path, index.pathSet));
  const marker = sourceOf('istestproject');
  const detected = mstest || classic || packages.length > 0 || hasTunit;
  // A shared condition for test projects also reaches unrelated applications.
  if (!detected && marker !== own && marker?.values.get('istestproject') === '?') return null;
  // A build helper with a non-literal own IsTestProject and no test packages is named under notRun
  // instead of refusing the entire repository.
  const ownIsTestLiteral = marker === own ? own.values.get('istestproject') : undefined;
  if (
    !detected &&
    ownIsTestLiteral !== undefined &&
    ownIsTestLiteral !== 'true' &&
    ownIsTestLiteral !== 'false'
  )
    return 'non-literal-is-test-project';
  const explicit = flag('IsTestProject');
  if (!(explicit ?? detected) || (mstest && flag('IsTestApplication') === false)) return null;
  if (!own.sdk) return 'classic';
  // A packable helper can use NUnit assertions without hosting a test suite.
  if (
    !explicit &&
    !mstest &&
    !hasTunit &&
    packages.length === 1 &&
    has('nunit') &&
    flag('IsPackable')
  )
    return null;
  const native = usesNativePlatform(project, index);
  if (hasTunit && !native) throw new Unclear('TUnit');
  const vstest = flag('UseVSTest');
  if (!native && (flag('TestingPlatformDotnetTestSupport') || (mstest && !vstest)))
    throw new Unclear('TestingPlatformDotnetTestSupport or MSTest.Sdk runner');
  if (
    !native &&
    (flag('EnableNUnitRunner') ||
      flag('EnableMSTestRunner') ||
      flag('UseMicrosoftTestingPlatformRunner'))
  )
    throw new Unclear('Microsoft.Testing.Platform runner property without global.json test.runner');
  if (native) {
    if (vstest) throw new Unclear('UseVSTest with global.json test.runner');
    const enabled = flag('EnableMicrosoftTestingExtensionsTrxReport');
    const profile = value('TestingExtensionsProfile') ?? 'default';
    const included =
      (mstest && (enabled ?? ['default', 'allmicrosoft'].includes(profile))) ||
      (has('tunit') && enabled !== false);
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
  const { single, multiple, otherOsTargets } = resolveTargetProperties(
    own,
    propsByFile,
    nearestProps,
    late,
    index,
    readImport,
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
    targets.some((target) => !isSupportedTargetToken(target))
  )
    throw new Unclear('TargetFramework or TargetFrameworks');
  const framework = targets.find((target) => frameworkTargets.has(target));
  if (framework && (native || !index.isWindows))
    throw new Unclear(framework + ' requires Windows and VSTest');
  const activeSet = new Set(targets);
  const skippedByOs = otherOsTargets.filter((target) => !activeSet.has(target));
  return { native, targets, skippedByOs };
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

const dotnetSourceFile = /\.(?:cs|fs|vb)$/iu;

function sourceCountsByProjectDir(
  paths: readonly string[],
  projectDirs: ReadonlySet<string>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const path of paths) {
    if (!dotnetSourceFile.test(path) || /(?:^|\/)(?:bin|obj|Properties)\//iu.test(path)) continue;
    let folder = posix.dirname(path);
    while (folder !== '.' && !projectDirs.has(folder)) folder = posix.dirname(folder);
    if (projectDirs.has(folder)) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return counts;
}

function testAdvice(reason: string): string {
  const flags = 'Name the command with --test-command, --test-format trx and --test-reports.';
  if (reason.startsWith('conditional PackageReference '))
    return (
      'Check the condition on the test package. Run the tests where it holds (target framework, configuration, property or operating system) and write a TRX file. ' +
      flags
    );
  if (reason === 'IsTestProject' || reason.endsWith(' IsTestProject'))
    return 'Set IsTestProject to true for a test project or false for a library without tests, then run temrax init again. If it must stay conditional, name the command that writes TRX with --test-command, --test-format trx and --test-reports.';
  return flags;
}

export function commands(
  project: PresetProject,
  options?: { readonly platform?: NodeJS.Platform },
): PresetAnswer {
  const pathByLower = new Map<string, string>();
  for (const path of project.paths) {
    const key = path.toLowerCase();
    if (!pathByLower.has(key)) pathByLower.set(key, path);
  }
  const platform = options?.platform ?? process.platform;
  const hostOsLabel = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';
  const otherOsLabel = platform === 'win32' ? 'non-Windows' : 'Windows';
  const index: ProjectIndex = {
    pathSet: new Set(project.paths),
    pathByLower,
    declarationsCache: new Map(),
    isWindows: platform === 'win32',
  };
  const listed = solutionListedProjects(project);
  const solution = solutionMembership(project, index);
  const candidates = project.paths.filter(
    (file) => /\.(?:cs|fs|vb)proj$/iu.test(file) && nonTemplateProjectPath(file),
  );
  const sourceCounts = sourceCountsByProjectDir(
    project.paths,
    new Set(candidates.map((file) => posix.dirname(file))),
  );
  const commands: PresetCommand[] = [];
  const notRun: NotRun[] = [];
  const unclear: {
    readonly folder: string;
    readonly file: string;
    readonly testFiles: number;
    readonly reason: string;
    readonly message: string;
  }[] = [];
  let clearTestFiles = 0;

  for (const file of candidates) {
    const folder = posix.dirname(file);
    const testFiles = sourceCounts.get(folder) ?? 0;
    if (templatePath(file) && !listed.has(file.toLowerCase())) {
      if (testFiles > 0 && isTestProjectCandidate(project, file, index)) {
        notRun.push({
          folder,
          file,
          reason: 'lies under templates/ and is not listed in a solution file',
        });
      }
      continue;
    }
    if (solution !== null && !solution.members.has(file.toLowerCase())) {
      if (isTestProjectCandidate(project, file, index)) {
        notRun.push({
          folder,
          file: solution.file,
          reason: `does not include "${file}"`,
        });
      }
      continue;
    }
    try {
      const test = settings(project, file, index);
      if (!test) continue;
      if (test === 'non-literal-is-test-project') {
        notRun.push({
          folder,
          file,
          reason: 'sets a non-literal IsTestProject that setup cannot evaluate',
        });
        continue;
      }
      if (test === 'classic') {
        unclear.push({
          folder,
          file,
          testFiles,
          reason:
            'is a classic .NET Framework test project that needs a Windows test-framework.cmd script',
          message:
            'Classic .NET test project "' +
            file +
            '" needs a Windows build and test command. Commit test-framework.cmd in the repository root ' +
            'to rebuild and run VSTest into tests.trx in its first argument. For this project alone use ' +
            'temrax init --test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"',
        });
        continue;
      }
      if (/[{};\\]/u.test(file)) throw new Unclear('project path');
      for (const target of test.targets)
        commands.push(testCommand('dotnet-' + (commands.length + 1), file, target, test.native));
      for (const skipped of test.skippedByOs) {
        notRun.push({
          folder,
          file,
          reason: `leaves out target framework "${skipped}" (for ${otherOsLabel} only; this setup was made on ${hostOsLabel})`,
        });
      }
      clearTestFiles += testFiles;
    } catch (error) {
      if (!(error instanceof Unclear || error instanceof UnreadableReport)) throw error;
      const message =
        error instanceof Unclear && error.fullMessage
          ? error.fullMessage
          : `Cannot determine how to test "${file}" (${error.message}). ${testAdvice(error.message)}`;
      unclear.push({
        folder,
        file,
        testFiles,
        reason: `could not be configured automatically (${error.message})`,
        message,
      });
    }
  }

  if (unclear.length > 0) {
    const unclearTestFiles = unclear.reduce((sum, entry) => sum + entry.testFiles, 0);
    if (commands.length > 0 && clearTestFiles > 0 && clearTestFiles >= unclearTestFiles) {
      for (const entry of unclear) {
        notRun.push({ folder: entry.folder, file: entry.file, reason: entry.reason });
      }
    } else {
      let main = unclear[0]!;
      for (const entry of unclear) {
        if (entry.testFiles > main.testFiles) main = entry;
      }
      return main.message;
    }
  }

  return {
    commands,
    environment: commands.length ? environment : [],
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}

const windowsOnlyTarget = /^net(?:[5-9]|[1-9]\d+)\.\d+-windows(?:[0-9.]+)?$/iu;

/** One-line `temrax init` notes for Microsoft.Testing.Platform and Windows-only target frameworks. */
export function dotnetSetupNotes(configured: readonly PresetCommand[]): readonly string[] {
  const notes: string[] = [];
  const usesMtp = configured.some(
    (command) => command.tool === 'dotnet' && (command.args ?? []).includes('--project'),
  );
  if (usesMtp) {
    notes.push(
      'Microsoft.Testing.Platform runs via `dotnet test --project` can leave MSBuild worker nodes alive on .NET 10+; set `MSBUILDDISABLENODEREUSE=1` (and `DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1`) in your environment if a verification waits after tests finish.',
    );
  }
  const windowsTargets = new Set<string>();
  for (const command of configured) {
    if (command.tool !== 'dotnet') continue;
    const args = command.args ?? [];
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === '-f' && windowsOnlyTarget.test(args[i + 1]!)) {
        windowsTargets.add(args[i + 1]!);
      }
    }
  }
  if (windowsTargets.size > 0) {
    const sorted = [...windowsTargets].sort();
    notes.push(
      sorted.length === 1
        ? `Configured .NET target framework "${sorted[0]}" requires Windows to run tests.`
        : `Configured .NET target frameworks (${sorted.join(', ')}) require Windows to run tests.`,
    );
  }
  return notes;
}
