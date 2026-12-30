// Setup reads project declarations only. Invoking MSBuild, even to query a
// property, can execute code from the checkout.
import { posix } from 'node:path';
import { decodeJsonText } from '@temrax/schema/json-text';
import { UnreadableReport } from '../commands/formats/types.ts';
import { readXml, type XmlElement } from '../commands/formats/xml.ts';
import { shellWord } from '../shell-word.ts';
import {
  filteredTestsNotRun,
  type NotRun,
  type PresetAnswer,
  type PresetCommand,
  type PresetProject,
} from './types.ts';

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
type KnownOsPlatform = 'win32' | 'linux' | 'darwin' | 'freebsd';
const ALL_OS_PLATFORMS: readonly KnownOsPlatform[] = ['win32', 'linux', 'darwin', 'freebsd'];

type ConditionClause =
  | { readonly kind: 'windows-os'; readonly negated: boolean }
  | {
      readonly kind: 'is-os-platform';
      readonly target: KnownOsPlatform;
      readonly negated: boolean;
    }
  | { readonly kind: 'unknown' };

type ParsedCondition =
  | { readonly kind: 'always' }
  | { readonly kind: 'choose' }
  | { readonly kind: 'clauses'; readonly clauses: readonly ConditionClause[] };

type PropertyStep =
  | {
      readonly kind: 'property';
      readonly name: string;
      readonly raw: string;
      readonly condition: ParsedCondition;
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

const msbuildPlatforms: Readonly<Record<string, KnownOsPlatform>> = {
  windows: 'win32',
  linux: 'linux',
  osx: 'darwin',
  freebsd: 'freebsd',
};

/**
 * Parses only plain MSBuild OS conditions:
 * - `'$(OS)' == 'Windows_NT'` and `'$(OS)' != 'Windows_NT'` (either operand order, single or double quotes)
 * - `$([MSBuild]::IsOSPlatform('Windows'|'Linux'|'OSX'|'FreeBSD'))` and its `!` negation (single or double quotes)
 * Every other condition stays `'unknown'` so setup keeps refusing it.
 */
function parseOsCondition(condition: string): ParsedCondition {
  const isOsPlatform =
    /^\s*(!)?\s*\$\(\s*\[MSBuild\]::IsOSPlatform\(\s*(['"])([A-Za-z]+)\2\s*\)\s*\)\s*$/iu.exec(
      condition,
    );
  if (isOsPlatform) {
    const target = msbuildPlatforms[isOsPlatform[3]!.toLowerCase()];
    if (target === undefined) return { kind: 'clauses', clauses: [{ kind: 'unknown' }] };
    return {
      kind: 'clauses',
      clauses: [{ kind: 'is-os-platform', target, negated: isOsPlatform[1] === '!' }],
    };
  }
  const match = /^\s*([^=!]+?)\s*(==|!=)\s*([^=!]+?)\s*$/u.exec(condition);
  if (!match) return { kind: 'clauses', clauses: [{ kind: 'unknown' }] };
  const left = parseOsToken(match[1]!);
  const right = parseOsToken(match[3]!);
  if (left === null || right === null || left === right)
    return { kind: 'clauses', clauses: [{ kind: 'unknown' }] };
  return {
    kind: 'clauses',
    clauses: [{ kind: 'windows-os', negated: match[2] === '!=' }],
  };
}

function hasOsClause(condition: ParsedCondition): boolean {
  return condition.kind === 'clauses' && condition.clauses.some((c) => c.kind !== 'unknown');
}

function evaluateCondition(
  condition: ParsedCondition,
  platform: NodeJS.Platform,
  osOverridden: boolean,
): StepCondition {
  if (condition.kind === 'always') return 'active';
  if (condition.kind === 'choose') return 'unknown';
  let hasUnknown = false;
  for (const clause of condition.clauses) {
    if (clause.kind === 'unknown') {
      hasUnknown = true;
    } else if (clause.kind === 'windows-os') {
      if (osOverridden) {
        hasUnknown = true;
      } else if ((platform === 'win32') === clause.negated) {
        return 'inactive';
      }
    } else if ((platform === clause.target) === clause.negated) {
      return 'inactive';
    }
  }
  return hasUnknown ? 'unknown' : 'active';
}

function combineCondition(
  parent: ParsedCondition,
  own: ParsedCondition,
  inChoose: boolean,
): ParsedCondition {
  if (inChoose || parent.kind === 'choose' || own.kind === 'choose') return { kind: 'choose' };
  if (parent.kind === 'always') return own;
  if (own.kind === 'always') return parent;
  return { kind: 'clauses', clauses: [...parent.clauses, ...own.clauses] };
}

function propertyStepsOf(source: string, platform: NodeJS.Platform): readonly PropertyStep[] {
  const steps: PropertyStep[] = [];
  const tagPattern = /<(\/?)([A-Za-z_:][A-Za-z0-9_.:-]*)((?:\s+[^<>]*?)?)(\/?)>/gu;
  const stack: {
    readonly name: string;
    readonly condition: ParsedCondition;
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
        });
      }
      continue;
    }
    const parent = stack.at(-1);
    if (parent) parent.hasChildren = true;
    const parentCondition: ParsedCondition = parent?.condition ?? { kind: 'always' };
    const parentInChoose = parent?.inChoose ?? false;
    const parentConditional =
      evaluateCondition(parentCondition, platform, false) !== 'active' || parentInChoose;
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
    const ownCondition: ParsedCondition =
      local === 'choose'
        ? { kind: 'choose' }
        : !hasConditionAttr
          ? { kind: 'always' }
          : conditionAttr === undefined
            ? { kind: 'clauses', clauses: [{ kind: 'unknown' }] }
            : parseOsCondition(conditionAttr);
    const condition = combineCondition(parentCondition, ownCondition, inChoose);
    if (selfClosing) {
      if (parent?.name === 'propertygroup') {
        steps.push({ kind: 'property', name: local, raw: '', condition });
      }
      continue;
    }
    stack.push({
      name: local,
      condition,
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
  platform: NodeJS.Platform,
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
      if (hasOsClause(step.condition)) sawOsDependent = true;
      const condition = evaluateCondition(step.condition, platform, env.has('os'));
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
          evaluateCondition(step.condition, platform, env.has('os')) !== 'inactive',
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

function formatPlatformSet(platforms: ReadonlySet<KnownOsPlatform>): string {
  if (
    !platforms.has('win32') &&
    platforms.has('linux') &&
    platforms.has('darwin') &&
    platforms.has('freebsd')
  ) {
    return 'non-Windows';
  }
  const labels: Readonly<Record<KnownOsPlatform, string>> = {
    win32: 'Windows',
    linux: 'Linux',
    darwin: 'macOS',
    freebsd: 'FreeBSD',
  };
  return ALL_OS_PLATFORMS.filter((p) => platforms.has(p))
    .map((p) => labels[p])
    .join(' or ');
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
  readonly otherOsTargets: readonly { readonly target: string; readonly osLabel: string }[];
} {
  const active = evaluateTargetProperties(
    own,
    propsByFile,
    nearestProps,
    late,
    index,
    readImport,
    index.platform,
  );
  if (!active.sawOsDependent) {
    return { single: active.single, multiple: active.multiple, otherOsTargets: [] };
  }
  const byTarget = new Map<string, Set<KnownOsPlatform>>();
  for (const otherPlatform of ALL_OS_PLATFORMS) {
    if (otherPlatform === index.platform) continue;
    try {
      const other = evaluateTargetProperties(
        own,
        propsByFile,
        nearestProps,
        late,
        index,
        readImport,
        otherPlatform,
      );
      const otherTargets = (other.single ?? other.multiple ?? '')
        .split(';')
        .map((target) => target.trim())
        .filter((target) => target.length > 0 && isSupportedTargetToken(target));
      for (const target of otherTargets) {
        let set = byTarget.get(target);
        if (!set) {
          set = new Set<KnownOsPlatform>();
          byTarget.set(target, set);
        }
        set.add(otherPlatform);
      }
    } catch {
      // Another OS branch may legitimately define no target or stay unreadable there.
    }
  }
  const otherOsTargets = [...byTarget.entries()].map(([target, platforms]) => ({
    target,
    osLabel: formatPlatformSet(platforms),
  }));
  return {
    single: active.single,
    multiple: active.multiple,
    otherOsTargets,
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
  readonly platform: NodeJS.Platform;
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

const frameworkTargets = new Set([
  'net462',
  'net4.6.2',
  'net47',
  'net4.7',
  'net471',
  'net4.7.1',
  'net472',
  'net4.7.2',
  'net48',
  'net4.8',
  'net481',
  'net4.8.1',
]);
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
function declarations(text: string, platform: NodeJS.Platform) {
  const root = readXml(Buffer.from(text));
  if (root.name !== 'Project') throw new Unclear('Project');
  const sdk = root.attributes.get('Sdk')?.toLowerCase().split('/')[0];
  const packages = new Set<string>();
  let testReference = false;
  const values = new Map<string, string>();
  const source = text
    .replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/gu, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '?');
  function collect(element: XmlElement, condition: string | null): void {
    const name = element.name.toLowerCase();
    const hasCondition = element.attributes.has('Condition');
    const ownCondition = element.attributes.get('Condition')?.trim().replace(/\s+/gu, ' ') ?? '';
    const nextCondition =
      ownCondition !== ''
        ? ownCondition
        : condition !== null
          ? condition
          : hasCondition
            ? ''
            : name === 'choose'
              ? 'Choose'
              : null;
    const conditional = nextCondition !== null;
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
        ) {
          const shown =
            nextCondition.length > 100 ? `${nextCondition.slice(0, 97)}...` : nextCondition;
          const detail =
            shown === ''
              ? ''
              : shown === 'Choose'
                ? ' inside <Choose>'
                : shown.includes('"')
                  ? ` under Condition='${shown}'`
                  : ` under Condition="${shown}"`;
          throw new Unclear('conditional PackageReference ' + include + detail);
        }
        packages.add(include);
      }
    }
    if (properties.has(name)) {
      const match = new RegExp('<' + name + '\\s*>([^<]*)</' + name + '\\s*>', 'iu').exec(source);
      const literal = match?.[1]?.trim().toLowerCase();
      values.set(name, conditional || values.has(name) || !literal ? '?' : literal);
    }
    for (const child of element.children) collect(child, nextCondition);
  }
  collect(root, null);
  return {
    sdk,
    packages,
    values,
    steps: propertyStepsOf(source, platform),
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
    const parsed = { file, ...declarations(text, index.platform) };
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
      const plainPath = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/u.test(path);
      const installAdvice = plainPath
        ? `Add it with \`dotnet add ${path} package Microsoft.Testing.Extensions.TrxReport\``
        : `Add the Microsoft.Testing.Extensions.TrxReport package to "${path}"`;
      const mtpLine = mtpInitLine(path);
      const fallback =
        mtpLine !== null
          ? `or run \`${mtpLine}\` after adding it.`
          : 'or name the command with --test-command, --test-format trx and --test-reports.';
      throw new Unclear(
        'Microsoft.Testing.Extensions.TrxReport',
        `Cannot determine how to test "${path}" (Microsoft.Testing.Extensions.TrxReport is not referenced). ${installAdvice}. Commit the package changes and run temrax init again, ${fallback}`,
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
  const frameworkBlocked = targets.filter(
    (target) => frameworkTargets.has(target) && (native || !index.isWindows),
  );
  const runnableBase = targets.filter((target) => !frameworkBlocked.includes(target));
  if (runnableBase.length === 0)
    throw new Unclear(frameworkBlocked[0]! + ' requires Windows and VSTest');
  const crossPlatform = runnableBase.filter((target) => !windowsOnlyTarget.test(target));
  const windowsBlocked =
    !index.isWindows && crossPlatform.length > 0
      ? runnableBase.filter((target) => windowsOnlyTarget.test(target))
      : [];
  const runnable =
    windowsBlocked.length > 0
      ? runnableBase.filter((target) => !windowsBlocked.includes(target))
      : runnableBase;
  const skippedByHost = [
    ...frameworkBlocked.map((target) => ({ target, why: 'requires Windows and VSTest' })),
    ...windowsBlocked.map((target) => ({ target, why: 'requires Windows' })),
  ];
  const activeSet = new Set(runnable);
  const skippedByHostSet = new Set(skippedByHost.map((entry) => entry.target));
  const skippedByOs = otherOsTargets.filter(
    (entry) => !activeSet.has(entry.target) && !skippedByHostSet.has(entry.target),
  );
  return { native, targets: runnable, skippedByOs, skippedByHost };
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

const workflowFilePattern = /^\.github\/workflows\/[^/]+\.ya?ml$/iu;
const dotnetTestCommand = /^dotnet(?:\.exe)?\s+test(?=\s|$)(.*)$/iu;
const containsDotnetTest = /\bdotnet(?:\.exe)?\s+test(?=\s|$|["';)&|}`])/iu;
const shellDirChange = /^(?:cd|pushd|set-location|sl)(?=\s|$)(.*)$/iu;
const runKeyPattern = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/u;
const blockScalarPattern = /^[|>][+-]?\d*(?:\s+#.*)?$/u;
const dotnetValueFlags = new Set([
  '-a',
  '--arch',
  '--artifacts-path',
  '--blame-crash-dump-type',
  '--blame-hang-dump-type',
  '--blame-hang-timeout',
  '-c',
  '--collect',
  '--configuration',
  '-d',
  '--diag',
  '-e',
  '--environment',
  '-f',
  '--filter',
  '--framework',
  '-l',
  '--logger',
  '-o',
  '--os',
  '--output',
  '-r',
  '--results-directory',
  '--runtime',
  '-s',
  '--settings',
  '--test-adapter-path',
  '-v',
  '--verbosity',
]);
const nonRootWorkingDir = /^\s*(?:-\s+)?working-directory\s*:\s*(.+)$/u;

/** Extracts shell lines from YAML `run:` steps only (ignoring `name:`, comments, etc.). */
function extractWorkflowRunLines(rawLines: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = runKeyPattern.exec(line);
    if (!match) continue;
    const indent = match[1]!.length + (line.slice(match[1]!.length).startsWith('-') ? 2 : 0);
    const value = match[2]!.trim();
    if (value === '' || blockScalarPattern.test(value)) {
      while (i + 1 < rawLines.length) {
        const next = rawLines[i + 1]!;
        const nextTrimmed = next.trim();
        if (nextTrimmed === '') {
          i += 1;
          continue;
        }
        const nextIndent = next.length - next.trimStart().length;
        if (nextIndent <= indent) break;
        i += 1;
        if (!nextTrimmed.startsWith('#')) out.push(nextTrimmed);
      }
      continue;
    }
    const unquoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
        ? value.slice(1, -1)
        : value;
    out.push(unquoted);
  }
  return out;
}

// A Windows path keeps its separators, including the one before a closing quote.
function doubleQuotedEscape(text: string, at: number): boolean {
  if (text[at] !== '\\') return false;
  const next = text[at + 1];
  return next === '\\' || (next === '"' && /[^\s;&|]/u.test(text[at + 2] ?? ''));
}

/** Splits a shell line into command segments separated by `&&`, `||`, `;`, or `|` outside quotes. */
function splitShellCommands(line: string): readonly string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (quote === '"' && doubleQuotedEscape(line, i)) {
        current += ch + line[i + 1]!;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/u.test(line[i - 1]!))) break;
    if (ch === ';') {
      if (current.trim() !== '') segments.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      if (current.trim() !== '') segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (current.trim() !== '') segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim() !== '') segments.push(current.trim());
  return segments;
}

/**
 * Strips leading PowerShell `&`, plain `env`, and POSIX `NAME=value` command-local assignments
 * from a shell segment and returns the trailing arguments if it starts with `dotnet test`.
 */
function parseDotnetTestArgs(segment: string): string | null {
  let i = 0;
  const len = segment.length;
  const skipSpace = () => {
    while (i < len && /\s/u.test(segment[i]!)) i += 1;
  };
  skipSpace();
  if (segment[i] === '&' && i + 1 < len && /\s/u.test(segment[i + 1]!)) {
    i += 1;
    skipSpace();
  }
  while (i < len) {
    if (/^env\s+(?!-)/u.test(segment.slice(i))) {
      i += 3;
      skipSpace();
      continue;
    }
    const assign = /^[A-Za-z_][A-Za-z0-9_]*=/u.exec(segment.slice(i));
    if (!assign) break;
    i += assign[0].length;
    let quote: '"' | "'" | null = null;
    while (i < len) {
      const ch = segment[i]!;
      if (quote !== null) {
        if (quote === '"' && ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) break;
      if (ch === '&' || ch === '|' || ch === ';' || ch === '<' || ch === '>') return null;
      i += 1;
    }
    if (quote !== null) return null;
    if (i >= len || !/\s/u.test(segment[i]!)) return null;
    skipSpace();
  }
  const match = dotnetTestCommand.exec(segment.slice(i));
  return match ? match[1]! : null;
}

function tokenizeShellArgs(rest: string): readonly string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (quote !== null) {
      if (quote === '"' && doubleQuotedEscape(rest, i)) {
        current += rest[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && current === '') break;
    if (ch === '&' || ch === '|' || ch === ';' || ch === '>' || ch === '<') break;
    if (/\s/u.test(ch)) {
      if (current !== '') {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return tokens;
}

function dotnetTestTarget(tokens: readonly string[]): 'whole' | 'dynamic' | string {
  let positional: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') break;
    const lower = token.toLowerCase();
    if (lower === '--solution') return 'whole';
    if (lower.startsWith('--solution=')) return 'whole';
    if (lower === '--project') {
      const value = tokens[i + 1];
      if (!value) return 'dynamic';
      i += 1;
      if (/[$*%]/u.test(value)) return 'dynamic';
      positional = value;
      continue;
    }
    if (lower.startsWith('--project=')) {
      const value = token.slice('--project='.length);
      if (!value || /[$*%]/u.test(value)) return 'dynamic';
      positional = value;
      continue;
    }
    if (dotnetValueFlags.has(lower)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-') || token.startsWith('/')) continue;
    if (/[$*%]/u.test(token)) return 'dynamic';
    if (positional === null) positional = token;
  }
  if (positional === null) return 'whole';
  if (/\.slnx?$/iu.test(positional)) return 'whole';
  return positional;
}

/**
 * When GitHub Actions workflows explicitly run `dotnet test` only on specific test projects
 * (and never on the root/solution or a dynamic target), returns that selected project set so
 * projects CI intentionally omits or comments out are named in `notRun` rather than run.
 */
function workflowSelectedProjects(
  project: PresetProject,
  candidates: readonly string[],
): { readonly selected: ReadonlySet<string>; readonly file: string } | null {
  const workflows = project.paths.filter((path) => workflowFilePattern.test(path)).sort();
  if (workflows.length === 0) return null;
  const candidateLowers = candidates.map((file) => ({
    lower: file.toLowerCase(),
    dirLower: posix.dirname(file).toLowerCase(),
  }));
  const selected = new Set<string>();
  let sourceFile: string | null = null;

  for (const workflow of workflows) {
    const text = project.read(workflow);
    if (text === null) continue;
    const rawLines = text.split(/\r\n|\n|\r/u);
    let hasCustomWorkingDir = false;
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const wd = nonRootWorkingDir.exec(trimmed);
      if (wd) {
        const val = wd[1]!.replace(/^['"]|['"]$/gu, '').trim();
        if (val !== '.' && val !== './') hasCustomWorkingDir = true;
      }
    }
    const runLines = extractWorkflowRunLines(rawLines);
    let foundInWorkflow = false;
    for (let i = 0; i < runLines.length; i += 1) {
      let combined = runLines[i]!;
      while (/[`\\]$/u.test(combined.trimEnd()) && i + 1 < runLines.length) {
        combined = `${combined.trimEnd().slice(0, -1)} ${runLines[i + 1]!}`;
        i += 1;
      }
      for (const segment of splitShellCommands(combined)) {
        const dirChange = shellDirChange.exec(segment);
        if (dirChange) {
          const dest = dirChange[1]!.trim().replace(/^['"]|['"]$/gu, '');
          if (dest !== '.' && dest !== './') hasCustomWorkingDir = true;
          continue;
        }
        const argsText = parseDotnetTestArgs(segment);
        if (argsText === null) {
          if (containsDotnetTest.test(segment)) return null;
          continue;
        }
        foundInWorkflow = true;
        const target = dotnetTestTarget(tokenizeShellArgs(argsText));
        if (target === 'whole' || target === 'dynamic') return null;
        const norm = target
          .replaceAll('\\', '/')
          .replace(/^\.\/+/u, '')
          .replace(/\/+$/u, '')
          .toLowerCase();
        if (norm === '' || norm === '.') return null;
        let matchedAny = false;
        for (const { lower, dirLower } of candidateLowers) {
          if (lower === norm || dirLower === norm || lower.startsWith(`${norm}/`)) {
            selected.add(lower);
            matchedAny = true;
          }
        }
        if (!matchedAny) return null;
        if (sourceFile === null) sourceFile = workflow;
      }
    }
    if (foundInWorkflow && hasCustomWorkingDir) return null;
  }

  return selected.size > 0 && sourceFile !== null ? { selected, file: sourceFile } : null;
}

function innerProjectWord(file: string): string | null {
  const target = `./${file}`;
  const word = shellWord(target);
  if (word === null || /[{}']/u.test(target)) return null;
  return word.startsWith('"') ? `'${target}'` : word;
}

function vstestInitLine(file: string): string | null {
  const projectWord = innerProjectWord(file);
  return projectWord !== null
    ? `temrax init --test-command "dotnet test ${projectWord} --no-restore --disable-build-servers --results-directory {reports} --logger trx" --test-format trx --test-reports "{reports}/**/*.trx"`
    : null;
}

function mtpInitLine(file: string): string | null {
  const projectWord = innerProjectWord(file);
  return projectWord !== null
    ? `temrax init --test-command "dotnet test --project ${projectWord} --no-restore -p:UseSharedCompilation=false --results-directory {reports} --report-trx --report-trx-filename dotnet.trx" --test-format trx --test-reports "{reports}/dotnet.trx"`
    : null;
}

function testAdvice(reason: string, file: string): string {
  const flags = 'Name the command with --test-command, --test-format trx and --test-reports.';
  const projectWord = shellWord(`./${file}`);
  const vstestShape =
    projectWord !== null
      ? `dotnet test ${projectWord} --no-restore --disable-build-servers --results-directory {reports} --logger "trx;LogFileName=dotnet.trx"`
      : null;
  const vstestLine = vstestInitLine(file);
  const mtpLine = mtpInitLine(file);
  if (reason === 'TargetFramework or TargetFrameworks')
    return (
      'Check which target frameworks MSBuild selects on this system. For each test target, use dotnet test with --framework <target> and write a separate TRX file' +
      (vstestShape
        ? ` (for example \`${vstestShape}\` with --framework <target> and a distinct LogFileName per target). `
        : '. ') +
      (vstestLine !== null
        ? `For example: \`${vstestLine}\` (adding --framework <target>).`
        : flags)
    );
  if (reason.startsWith('conditional PackageReference '))
    return (
      'Check the condition on the test package. Run the tests where it holds (target framework, configuration, property or operating system) and write a TRX file' +
      (vstestShape
        ? `, for example \`${vstestShape}\` (adding --framework, --configuration, or -p:Property=Value as the condition needs)` +
          (vstestLine !== null
            ? `, or \`${vstestLine}\` with --test-format trx and --test-reports "{reports}/dotnet.trx".`
            : ', with --test-command, --test-format trx and --test-reports "{reports}/dotnet.trx".')
        : '. ' + flags)
    );
  if (reason === 'IsTestProject' || reason.endsWith(' IsTestProject'))
    return (
      'Set IsTestProject to true for a test project or false for a library without tests, then run temrax init again. ' +
      (vstestShape
        ? `If it must stay conditional, run \`${vstestShape}\` (adding --framework or -p:Property=Value as needed) and ` +
          (vstestLine !== null
            ? `pass it as \`${vstestLine}\` (or with --test-reports "{reports}/dotnet.trx").`
            : 'pass it with --test-command, --test-format trx and --test-reports "{reports}/dotnet.trx".')
        : 'If it must stay conditional, name the command that writes TRX with --test-command, --test-format trx and --test-reports.')
    );
  if (reason === 'Microsoft.Testing.Platform runner property without global.json test.runner')
    return (
      'Add "test": { "runner": "Microsoft.Testing.Platform" } to global.json (and reference Microsoft.Testing.Extensions.TrxReport ' +
      'if the test framework does not bundle it), commit the change, and run temrax init again. Otherwise name the command that writes TRX ' +
      'with --test-command, --test-format trx and --test-reports' +
      (mtpLine !== null ? `, for example: \`${mtpLine}\`.` : '.')
    );
  if (reason === 'TestingPlatformDotnetTestSupport or MSTest.Sdk runner')
    return flags + (mtpLine !== null ? ` For example: \`${mtpLine}\`.` : '');
  return vstestLine !== null ? `${flags} For example: \`${vstestLine}\`.` : flags;
}

export function commands(
  rawProject: PresetProject,
  options?: { readonly platform?: NodeJS.Platform },
): PresetAnswer {
  const readCache = new Map<string, string | null>();
  const project: PresetProject = {
    ...rawProject,
    read: (path: string) => {
      if (readCache.has(path)) return readCache.get(path)!;
      const text = rawProject.read(path);
      readCache.set(path, text);
      return text;
    },
  };
  const pathByLower = new Map<string, string>();
  for (const path of project.paths) {
    const key = path.toLowerCase();
    if (!pathByLower.has(key)) pathByLower.set(key, path);
  }
  const platform = options?.platform ?? process.platform;
  const hostOsLabel =
    platform === 'win32'
      ? 'Windows'
      : platform === 'darwin'
        ? 'macOS'
        : platform === 'freebsd'
          ? 'FreeBSD'
          : 'Linux';
  const index: ProjectIndex = {
    pathSet: new Set(project.paths),
    pathByLower,
    declarationsCache: new Map(),
    platform,
    isWindows: platform === 'win32',
  };
  const listed = solutionListedProjects(project);
  const solution = solutionMembership(project, index);
  const candidates = project.paths.filter(
    (file) => /\.(?:cs|fs|vb)proj$/iu.test(file) && nonTemplateProjectPath(file),
  );
  const workflow = workflowSelectedProjects(project, candidates);
  const sourceCounts = sourceCountsByProjectDir(
    project.paths,
    new Set(candidates.map((file) => posix.dirname(file))),
  );
  const pending: {
    readonly file: string;
    readonly folder: string;
    readonly target: string;
    readonly native: boolean;
    readonly testFiles: number;
  }[] = [];
  const notRun: NotRun[] = [];
  const unclear: {
    readonly folder: string;
    readonly file: string;
    readonly testFiles: number;
    readonly errorReason: string;
    readonly reason: string;
    readonly message: string;
  }[] = [];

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
    if (workflow !== null && !workflow.selected.has(file.toLowerCase())) {
      if (isTestProjectCandidate(project, file, index)) {
        notRun.push({
          folder,
          file: workflow.file,
          reason: `does not run "${file}"`,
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
          errorReason: 'classic',
          reason:
            'is a classic .NET Framework test project that needs a Windows test-framework.cmd script',
          message:
            'Classic .NET test project "' +
            file +
            '" needs a Windows build and test command. Commit test-framework.cmd in the test folder ' +
            'shown below, or at the repository root if none is specified. The script must rebuild and ' +
            'run VSTest, writing tests.trx in the folder passed as its first argument. For this project alone use ' +
            'temrax init --test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"',
        });
        continue;
      }
      if (/[{};\\]/u.test(file)) throw new Unclear('project path');
      for (const target of test.targets)
        pending.push({ file, folder, target, native: test.native, testFiles });
      for (const { target, why } of test.skippedByHost) {
        notRun.push({
          folder,
          file,
          reason: `leaves out target framework "${target}" (${why}; this setup was made on ${hostOsLabel})`,
        });
      }
      for (const { target: skipped, osLabel } of test.skippedByOs) {
        notRun.push({
          folder,
          file,
          reason: `leaves out target framework "${skipped}" (for ${osLabel} only; this setup was made on ${hostOsLabel})`,
        });
      }
    } catch (error) {
      if (!(error instanceof Unclear || error instanceof UnreadableReport)) throw error;
      const message =
        error instanceof Unclear && error.fullMessage
          ? error.fullMessage
          : `Cannot determine how to test "${file}" (${error.message}). ${testAdvice(error.message, file)}`;
      unclear.push({
        folder,
        file,
        testFiles,
        errorReason: error.message,
        reason: `could not be configured automatically (${error.message})`,
        message,
      });
    }
  }

  const hasCrossPlatform = pending.some((entry) => !windowsOnlyTarget.test(entry.target));
  const runnable =
    !index.isWindows && hasCrossPlatform
      ? pending.filter((entry) => {
          if (!windowsOnlyTarget.test(entry.target)) return true;
          notRun.push({
            folder: entry.folder,
            file: entry.file,
            reason: `leaves out target framework "${entry.target}" (requires Windows; this setup was made on ${hostOsLabel})`,
          });
          return false;
        })
      : pending;
  const commands = runnable.map((entry, idx) =>
    testCommand('dotnet-' + (idx + 1), entry.file, entry.target, entry.native),
  );
  const countedFiles = new Set<string>();
  let clearTestFiles = 0;
  for (const entry of runnable) {
    if (countedFiles.has(entry.file)) continue;
    countedFiles.add(entry.file);
    clearTestFiles += entry.testFiles;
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
      if (main.errorReason === 'Microsoft.Testing.Extensions.TrxReport') {
        const others = unclear.filter(
          (entry) =>
            entry.errorReason === 'Microsoft.Testing.Extensions.TrxReport' &&
            entry.file !== main.file,
        );
        if (others.length > 0) {
          const shown = others
            .slice(0, 5)
            .map((entry) => entry.file)
            .join(', ');
          const more = others.length > 5 ? ` and ${others.length - 5} more` : '';
          return `${main.message} Also missing Microsoft.Testing.Extensions.TrxReport: ${shown}${more}.`;
        }
      }
      return main.message;
    }
  }

  if (commands.length > 0) {
    notRun.push(...dotnetTestFilters(project));
  }

  return {
    commands,
    environment: commands.length ? environment : [],
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}

const dotnetFilterHost =
  /(?:^|\/)(?:[^/]+\.(?:cs|fs|vb)proj|Directory\.Build\.(?:props|targets))$/iu;
const directoryBuildFile = /^Directory\.Build\.(?:props|targets)$/iu;
const runsettingsFile = /\.runsettings$/iu;

const xmlElementValues = (xml: string, tag: string): readonly string[] => {
  const clean = xml.replace(/<!--[\s\S]*?-->/gu, '');
  const values: string[] = [];
  for (const match of clean.matchAll(
    new RegExp(`<${tag}(?:\\s[^<>]*?)?>([\\s\\S]*?)<\\/${tag}>`, 'giu'),
  )) {
    const value = decodeXmlText(match[1]!).replace(/\s+/gu, ' ').trim();
    if (value.length > 0 && !values.includes(value)) values.push(value);
  }
  return values;
};

/**
 * Names non-empty `<VSTestTestCaseFilter>` in tracked project/props/targets files (including
 * ancestor `Directory.Build.props`/`Directory.Build.targets` when `.NET` sits in a subfolder) and
 * non-empty `<TestCaseFilter>` in tracked `.runsettings` files referenced by `<RunSettingsFilePath>`.
 */
function dotnetTestFilters(project: PresetProject): readonly NotRun[] {
  const found: NotRun[] = [];
  const referencedPaths = new Set<string>();
  const suffixRefs: { readonly hostDir: string; readonly suffix: string }[] = [];
  const repo = project.repository;
  const projectFolder = repo?.folder ?? '.';
  const scanPaths = repo?.paths ?? project.paths;
  const toLocal = (file: string) => (repo ? posix.relative(projectFolder, file) : file);
  const readRepo = (file: string) => project.read(toLocal(file));

  const ancestors = new Set<string>(['.']);
  if (projectFolder !== '.') {
    const parts = projectFolder.split('/');
    for (let i = 1; i < parts.length; i += 1) ancestors.add(parts.slice(0, i).join('/'));
  }
  const inScopeHost = (file: string): boolean => {
    if (!projectPath(file) || !dotnetFilterHost.test(file)) return false;
    if (projectFolder === '.') return true;
    if (file === projectFolder || file.startsWith(`${projectFolder}/`)) return true;
    return directoryBuildFile.test(posix.basename(file)) && ancestors.has(posix.dirname(file));
  };

  const inScopeProjectDirs = new Set<string>();
  const solutionDirs = new Set<string>();
  for (const file of scanPaths) {
    if (projectPath(file) && /\.slnx?$/iu.test(file)) solutionDirs.add(posix.dirname(file));
    if (!inScopeHost(file) || directoryBuildFile.test(posix.basename(file))) continue;
    inScopeProjectDirs.add(posix.dirname(file));
  }

  const trailingLiteralSuffix = (ref: string): string | null => {
    const afterProp = ref.includes('$(') ? ref.slice(ref.lastIndexOf(')') + 1) : ref;
    const parts = afterProp.replace(/^\/+/u, '').split('/');
    const kept: string[] = [];
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const part = parts[i]!.trim();
      if (!part || part === '.' || part === '..' || /[$(:*?)]/u.test(part)) break;
      kept.unshift(part);
    }
    const suffix = kept.join('/').toLowerCase();
    return suffix.endsWith('.runsettings') ? suffix : null;
  };

  const recordRunsettingsRef = (hostFile: string, rawRef: string): void => {
    const ref = rawRef.replaceAll('\\', '/').trim();
    if (!ref.toLowerCase().endsWith('.runsettings')) return;
    const hostDir = posix.dirname(hostFile);
    const isShared = directoryBuildFile.test(posix.basename(hostFile));
    const inheritingDirs = [...inScopeProjectDirs].filter(
      (dir) => hostDir === '.' || dir === hostDir || dir.startsWith(`${hostDir}/`),
    );
    const bases =
      isShared && inheritingDirs.length > 0 && !/\$\(MSBuildThisFileDirectory\)/iu.test(ref)
        ? inheritingDirs
        : [hostDir];
    const usesSolutionDir = /\$\(SolutionDir\)/iu.test(ref);
    const slnRoots = usesSolutionDir ? [...solutionDirs] : [''];
    let resolvedAny = false;
    for (const base of bases) {
      for (const slnDir of slnRoots) {
        let expanded = ref
          .replace(/\$\(MSBuildThisFileDirectory\)\/?/giu, hostDir === '.' ? '' : `${hostDir}/`)
          .replace(/\$\(MSBuildProjectDirectory\)\/?/giu, base === '.' ? '' : `${base}/`);
        if (usesSolutionDir) {
          expanded = expanded.replace(
            /\$\(SolutionDir\)\/?/giu,
            slnDir === '.' ? '' : `${slnDir}/`,
          );
        }
        if (/\$\([^)]+\)/u.test(expanded) || /^(?:\/|[A-Za-z]:)/u.test(expanded)) continue;
        const usesDirVar =
          /\$\((?:MSBuildThisFileDirectory|MSBuildProjectDirectory|SolutionDir)\)/iu.test(ref);
        const joined = usesDirVar ? expanded : posix.join(base, expanded);
        const normalized = posix.normalize(joined).replace(/^\.\//u, '');
        if (normalized && !normalized.startsWith('../') && normalized !== '..') {
          referencedPaths.add(normalized.toLowerCase());
          resolvedAny = true;
        }
      }
    }
    if (!resolvedAny) {
      const suffix = trailingLiteralSuffix(ref);
      if (suffix !== null) suffixRefs.push({ hostDir, suffix });
    }
  };

  for (const file of scanPaths) {
    if (!inScopeHost(file)) continue;
    const raw = readRepo(file);
    if (raw === null) continue;
    const relFile = toLocal(file);
    const relFolder = posix.dirname(relFile);
    for (const filter of xmlElementValues(raw, 'VSTestTestCaseFilter')) {
      found.push(filteredTestsNotRun(relFolder, relFile, `VSTestTestCaseFilter (${filter})`));
    }
    for (const ref of xmlElementValues(raw, 'RunSettingsFilePath')) {
      recordRunsettingsRef(file, ref);
    }
  }

  const trackedRunsettings = scanPaths.filter(
    (file) => projectPath(file) && runsettingsFile.test(file),
  );
  const distanceFrom = (hostDir: string, candidate: string): readonly [number, number] => {
    const rel = posix.relative(hostDir, candidate);
    const segments = rel.split('/').filter(Boolean);
    const ups = segments.filter((seg) => seg === '..').length;
    return [ups, segments.length];
  };
  for (const { hostDir, suffix } of suffixRefs) {
    const matches = trackedRunsettings.filter((file) => {
      const lower = posix.normalize(file).replace(/^\.\//u, '').toLowerCase();
      return lower === suffix || lower.endsWith(`/${suffix}`);
    });
    if (matches.length === 1) {
      referencedPaths.add(posix.normalize(matches[0]!).replace(/^\.\//u, '').toLowerCase());
    } else if (matches.length > 1) {
      const ranked = matches
        .map((file) => ({ file, dist: distanceFrom(hostDir, file) }))
        .sort((a, b) => a.dist[0] - b.dist[0] || a.dist[1] - b.dist[1]);
      const best = ranked[0]!;
      const second = ranked[1]!;
      if (best.dist[0] < second.dist[0] || best.dist[1] < second.dist[1]) {
        referencedPaths.add(posix.normalize(best.file).replace(/^\.\//u, '').toLowerCase());
      }
    }
  }

  if (referencedPaths.size > 0) {
    for (const file of trackedRunsettings) {
      const lowerPath = posix.normalize(file).replace(/^\.\//u, '').toLowerCase();
      if (!referencedPaths.has(lowerPath)) continue;
      const raw = readRepo(file);
      if (raw === null) continue;
      const relFile = toLocal(file);
      const relFolder = posix.dirname(relFile);
      for (const filter of xmlElementValues(raw, 'TestCaseFilter')) {
        found.push(filteredTestsNotRun(relFolder, relFile, `TestCaseFilter (${filter})`));
      }
    }
  }
  return found;
}

const windowsOnlyTarget =
  /^(?:net(?:462|4\.6\.2|47|4\.7|471|4\.7\.1|472|4\.7\.2|48|4\.8|481|4\.8\.1)|net(?:[5-9]|[1-9]\d+)\.\d+-windows(?:[0-9.]+)?)$/iu;

/** Setup notes for the selected test runner, platform and per-worktree dependencies. */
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
  // A new worktree has no obj/project.assets.json. Restoring the selected project
  // works even when the root has no solution, or has several.
  const projects = new Set<string>();
  for (const { tool, args, cwd } of configured) {
    if (tool !== 'dotnet' || args?.[0] !== 'test' || !args.includes('--no-restore')) continue;
    const file = args[args[1] === '--project' ? 2 : 1];
    if (file?.startsWith('./')) projects.add('./' + posix.join(cwd ?? '.', file));
  }
  for (const project of projects) {
    const word = shellWord(project);
    notes.push(
      word === null
        ? `In each new worktree, restore the packages for ${JSON.stringify(project)} before running the tests.`
        : `In each new worktree and after package changes, run \`dotnet restore ${word}\` before testing.`,
    );
  }
  return notes;
}
