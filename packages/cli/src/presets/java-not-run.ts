// The tests of a Java or Kotlin project that its own build leaves out. Build files are read as text
// and never evaluated, so only what stands there in so many words counts.
import { posix } from 'node:path';
import type { ExcludedTag, IncludedTags } from './java-gradle-reports.ts';
import { tokenizeGradle } from './java-gradle-settings.ts';
import { filteredTestsNotRun, type NotRun, type PresetProject } from './types.ts';

const testSign =
  /@(?:\w+\.)*(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|RunWith|Suite|JCStressTest)\b|\b(?:extends\s+(?:TestCase|Specification)\b|class\s+\w+\s*:\s*\w+Spec\s*\()/u;

const isTest = ({ read }: PresetProject, path: string) => testSign.test(read(path) ?? '');

/** A project in the sources of a module is test data and no module. */
const isModule = (folder: string) => !/(?:^|\/)src(?:\/|$)/u.test(folder);

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');

/** One entry for each folder and reason. */
const distinct = (found: readonly NotRun[]) => [
  ...new Map(found.map((entry) => [JSON.stringify(entry), entry])).values(),
];

interface Pom {
  readonly file: string;
  /** Without comments or profiles. */
  readonly text: string;
  readonly defaultProfiles: string;
}

const PLUGINS = { surefire: 'maven-surefire-plugin', failsafe: 'maven-failsafe-plugin' } as const;
type Plugin = keyof typeof PLUGINS;

/** The settings that switch a plugin off, each with the property that sets it for every plugin. */
const switches: Readonly<Record<Plugin, readonly (readonly [string, string])[]>> = {
  surefire: [
    ['skip', 'maven.test.skip'],
    ['skipTests', 'skipTests'],
    ['skipExec', 'maven.test.skip.exec'],
  ],
  failsafe: [
    ['skip', 'maven.test.skip'],
    ['skipTests', 'skipTests'],
    ['skipITs', 'skipITs'],
    ['skipExec', 'maven.test.skip.exec'],
  ],
};

const blocks = (text: string, name: string) =>
  [...text.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'gu'))].map((match) => match[1]!);
const valueOf = (text: string, name: string) => blocks(text, escaped(name)).at(-1)?.trim();
const without = (text: string, name: string) =>
  text.replace(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'gu'), '');

/** The build file of a module and those it inherits from, the nearest first. */
function lineage({ paths, read }: PresetProject, module: string): readonly Pom[] {
  const rawEntries: { readonly file: string; readonly raw: string; readonly text: string }[] = [];
  let file = posix.join(module, 'pom.xml');
  let expected: string | undefined;
  while (paths.includes(file) && !rawEntries.some((pom) => pom.file === file)) {
    const raw = (read(file) ?? '').replace(/<!--[\s\S]*?-->/gu, '');
    const text = without(raw, 'profiles');
    // Maven takes the file only when it is the parent that was named.
    const name = valueOf(
      without(text, 'parent').split('</artifactId>')[0] + '</artifactId>',
      'artifactId',
    );
    if (expected !== undefined && name !== expected) break;
    rawEntries.push({ file, raw, text });
    const parent = blocks(text, 'parent')[0];
    if (parent === undefined || /<relativePath\s*\/>/u.test(parent)) break;
    const place = valueOf(parent, 'relativePath') ?? '../pom.xml';
    if (place === '') break;
    expected = valueOf(parent, 'artifactId');
    file = posix.join(posix.dirname(file), place, place.endsWith('.xml') ? '' : 'pom.xml');
  }
  const configFlags = mavenConfigFlagsOf({ paths, read });
  return rawEntries.map(({ file: pomFile, raw, text }) => ({
    file: pomFile,
    text,
    defaultProfiles: blocks(raw, 'profile')
      .filter((profile) => profileActivationOf(profile, configFlags) === 'default')
      .join(''),
  }));
}

/** The one property a value consists of. */
const propertyIn = (value: string | undefined) => /^\$\{([\w.-]+)\}$/u.exec(value ?? '')?.[1];

type Switch = Pick<NotRun, 'file' | 'reason'>;

/** Where a property is set to `true`, directly or through another property. */
function trueProperty(poms: readonly Pom[], name: string, depth = 0): Switch | null {
  for (const { file, text } of poms) {
    const value = blocks(text, 'properties')
      .map((properties) => valueOf(properties, name))
      .findLast((found) => found !== undefined);
    if (value === undefined) continue;
    if (value === 'true') return { file, reason: `sets <${name}>true</${name}>` };
    const other = propertyIn(value);
    return other === undefined || depth > 4 ? null : trueProperty(poms, other, depth + 1);
  }
  return null;
}

/** The values a plugin has for a setting in the nearest build file that names it. */
function configured(poms: readonly Pom[], plugin: Plugin, setting: string) {
  for (const { file, text } of poms)
    for (const block of blocks(text, 'plugin')) {
      if (!block.includes(`<artifactId>${PLUGINS[plugin]}</artifactId>`)) continue;
      const own = valueOf(without(block, 'executions'), setting);
      if (own !== undefined) return { file, values: [own] };
      const executions = blocks(block, 'execution');
      const values = executions.map((execution) => valueOf(execution, setting));
      // Surefire has an execution of its own beside those a project adds.
      const all =
        plugin === 'failsafe' || executions.some((text) => valueOf(text, 'id') === 'default-test');
      if (all && values.length > 0 && values.every((value) => value !== undefined))
        return { file, values };
    }
  return null;
}

/** Why a plugin runs no test in a module, or `null` when its build file says nothing of it. */
function switchedOff(poms: readonly Pom[], plugin: Plugin): Switch | null {
  for (const [setting, property] of switches[plugin]) {
    const here = configured(poms, plugin, setting);
    if (here === null) {
      const reason = trueProperty(poms, property);
      if (reason !== null) return reason;
      continue;
    }
    const reasons = here.values.map((value) => {
      const { file } = here;
      if (value === 'true')
        return { file, reason: `sets <${setting}>true</${setting}> for ${PLUGINS[plugin]}` };
      const name = propertyIn(value);
      const source = name === undefined ? null : trueProperty(poms, name);
      const takes = `, and ${PLUGINS[plugin]} takes <${setting}> from it`;
      return source === null ? null : { ...source, reason: source.reason + takes };
    });
    if (reasons.every((reason) => reason !== null)) return reasons[0]!;
  }
  return null;
}

const mavenSource = /^(?:(.*?)\/)?src\/test\/(?:java|kotlin)\/.*\.(?:java|kt)$/u;
const failsafeName = /(?:^|\/)(?:IT[^/]*|[^/]*(?:IT|ITCase))\.(?:java|kt)$/u;
const tychoTestFile = /(?:^|\/)(?:Test[^/]*|[^/]*(?:Test|Tests|TestCase))\.(?:java|kt)$/u;
const DEFAULT_TEST_DIR = 'src/test/java';

const sourceCode = (raw: string) =>
  raw.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, ' ');

function compiledClasses(source: string, path: string): string[] {
  const prefix = /^\s*package\s+([\w.]+)/mu.exec(source)?.[1]?.replaceAll('.', '/') ?? '';
  const classes = [...source.matchAll(/\bclass\s+(\w+)\b/gu)].map((match) => match[1]!);
  return (classes.length ? classes : [posix.parse(path).name]).map((name) =>
    posix.join(prefix, name + '.class'),
  );
}

// Maven filters compiled classes, whose names need not match their Kotlin source files.
function integrationClasses(project: PresetProject, path: string): readonly string[] {
  const raw = project.read(path) ?? '';
  if (!raw.includes('IT')) return [];
  const source = sourceCode(raw);
  if (!testSign.test(source)) return [];
  const prefix = /^\s*package\s+([\w.]+)/mu.exec(source)?.[1]?.replaceAll('.', '/') ?? '';
  return [...source.matchAll(/\bclass\s+(IT\w*|\w*IT(?:Case)?)\b/gu)].map((match) =>
    posix.join(prefix, match[1]! + '.java'),
  );
}

const throughVerify = new Set([
  'test-compile',
  'process-test-classes',
  'test',
  'prepare-package',
  'package',
  'pre-integration-test',
  'integration-test',
  'post-integration-test',
  'verify',
]);

function pluginSettings(poms: readonly Pom[], plugin: Plugin) {
  const defaults: string[] = [];
  const executions = new Map<string, string>();
  let active = plugin === 'surefire';
  for (const pom of [...poms].reverse()) {
    const inherited = pom !== poms[0];
    for (const build of blocks(pom.text, 'build')) {
      const managed = blocks(build, 'pluginManagement').flatMap((text) => blocks(text, 'plugin'));
      const applied = blocks(without(build, 'pluginManagement'), 'plugin');
      for (const block of [...managed, ...applied]) {
        const own = without(without(block, 'dependencies'), 'executions');
        if (valueOf(own, 'artifactId') !== PLUGINS[plugin]) continue;
        if ((valueOf(own, 'groupId') ?? 'org.apache.maven.plugins') !== 'org.apache.maven.plugins')
          continue;
        if (inherited && valueOf(own, 'inherited') === 'false') continue;
        if (applied.includes(block)) active = true;
        defaults.push(valueOf(own, 'configuration') ?? '');
        for (const execution of blocks(block, 'execution')) {
          if (inherited && valueOf(execution, 'inherited') === 'false') continue;
          const id = valueOf(execution, 'id') ?? 'default';
          executions.set(id, (executions.get(id) ?? '') + execution);
        }
      }
    }
  }
  return { active, defaults: defaults.join(''), executions };
}

function testExecutions(poms: readonly Pom[], plugin: Plugin): readonly string[] {
  const { active, defaults, executions } = pluginSettings(poms, plugin);
  if (!active) return [];
  // Surefire has a lifecycle binding even when the POM declares no execution.
  if (plugin === 'surefire' && !executions.has('default-test')) executions.set('default-test', '');
  return [...executions].flatMap(([id, raw]) => {
    const entry = expandMavenProperties(raw, poms);
    const phase = valueOf(entry, 'phase');
    if (phase !== undefined && !throughVerify.has(phase)) return [];
    const goal = plugin === 'failsafe' ? 'integration-test' : 'test';
    const bound = plugin === 'surefire' && id === 'default-test';
    if (!bound && !blocks(entry, 'goal').some((value) => value.trim() === goal)) return [];
    const config = expandMavenProperties(defaults + entry, poms);
    if (
      switches[plugin].some(([setting, property]) => {
        const value = valueOf(config, setting) ?? resolvePomProperty(poms, property);
        return value !== null && value.toLowerCase() !== 'false';
      })
    )
      return [];
    return [config];
  });
}

const UNSAFE_SUREFIRE_REGEX = /\\[1-9]|\(\?<|\([^)]*[*+?{][^)]*\)[*+?{]|[*+?]\s*[*+?]/u;

function matchSurefirePattern(name: string, rawPattern: string): boolean | null {
  const trimmed = rawPattern.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('%regex[') && trimmed.endsWith(']')) {
    const expr = trimmed.slice(7, -1);
    if (expr.length === 0 || expr.length > 200 || UNSAFE_SUREFIRE_REGEX.test(expr)) return null;
    try {
      const regex = new RegExp(expr);
      const classPath = name.replace(/\.java$/u, '.class');
      return regex.test(classPath);
    } catch {
      return null;
    }
  }
  return posix.matchesGlob(name, trimmed.replace(/\.class$/u, '.java'));
}

function anySurefirePatternMatches(
  patterns: readonly string[],
  name: string,
): { readonly matched: boolean; readonly unknown: boolean } {
  let unknown = false;
  for (const entry of patterns) {
    for (const part of entry.split(',')) {
      const hit = matchSurefirePattern(name, part);
      if (hit === true) return { matched: true, unknown };
      if (hit === null) unknown = true;
    }
  }
  return { matched: false, unknown };
}

function isExcludedByConfig(config: string, name: string): boolean {
  const excludes = valueOf(config, 'excludes') ?? '';
  if (/<(?:excludesFile|includesFile|suiteXmlFiles)>/u.test(config) || excludes.includes('${')) {
    return true;
  }
  const result = anySurefirePatternMatches(blocks(excludes, 'exclude'), name);
  return result.matched || result.unknown;
}

function selectsClass(config: string, name: string, plugin: Plugin): boolean {
  if (isExcludedByConfig(config, name)) return false;
  const includes = valueOf(config, 'includes');
  return includes === undefined
    ? plugin === 'failsafe'
      ? failsafeName.test(name)
      : tychoTestFile.test(name)
    : anySurefirePatternMatches(blocks(includes, 'include'), name).matched;
}

const junitSuiteEntry =
  /@(?:\w+\.)*Suite\b|@(?:\w+\.)*RunWith\s*\(\s*(?:[\w.]+\.)?Suite\.class\s*\)|\bextends\s+(?:[\w.]+\.)*TestSuite\b|\bpublic\s+static\s+(?:[\w.]+\.)?Test(?:Suite)?\s+suite\s*\(/u;

const junitOwnTestMethod =
  /@(?:\w+\.)*(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b|\bpublic\s+void\s+test[A-Za-z0-9_]*\s*\(/u;

function extractMethodBody(source: string, openBraceIndex: number): string {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex + 1, i);
    }
  }
  return '';
}

function selectedBySuites(
  project: PresetProject,
  files: readonly string[],
  selector: ReturnType<typeof classSelector>,
): {
  readonly credited: ReadonlySet<string>;
  readonly activeSuiteEntries: ReadonlySet<string>;
} {
  const credited = new Set<string>();
  const activeSuiteEntries = new Set<string>();
  if (!selector.surefireHasIncludes) return { credited, activeSuiteEntries };

  interface ParsedJava {
    readonly path: string;
    readonly clean: string;
    readonly pkg: string;
    readonly imports: ReadonlyMap<string, string>;
    readonly wildcardImports: readonly string[];
    readonly hasOwnTest: boolean;
  }

  const parsedByPath = new Map<string, ParsedJava>();
  const byFqn = new Map<string, string>();
  const byPkg = new Map<string, string[]>();
  const queue: string[] = [];
  const queued = new Set<string>();

  for (const path of files) {
    const clean = sourceCode(project.read(path) ?? '');
    const pkg = /^\s*package\s+([A-Za-z0-9_.]+)\s*;/mu.exec(clean)?.[1] ?? '';
    const imports = new Map<string, string>();
    const wildcardImports: string[] = [];
    for (const match of clean.matchAll(/^\s*import\s+([A-Za-z0-9_.*]+)\s*;/gmu)) {
      const target = match[1]!;
      if (target.endsWith('.*')) {
        wildcardImports.push(target.slice(0, -2));
      } else {
        const dot = target.lastIndexOf('.');
        if (dot !== -1) imports.set(target.slice(dot + 1), target);
      }
    }
    const entry: ParsedJava = {
      path,
      clean,
      pkg,
      imports,
      wildcardImports,
      hasOwnTest: junitOwnTestMethod.test(clean),
    };
    parsedByPath.set(path, entry);
    const pkgList = byPkg.get(pkg) ?? [];
    pkgList.push(path);
    byPkg.set(pkg, pkgList);

    let matchedInclude = false;
    for (const cls of compiledClasses(clean, path)) {
      const fqn = cls.slice(0, -6).replaceAll('/', '.');
      if (!byFqn.has(fqn)) byFqn.set(fqn, path);
      const name = cls.slice(0, -6) + '.java';
      if (selector.select(name) === 'surefire') matchedInclude = true;
    }
    if (matchedInclude && junitSuiteEntry.test(clean) && !queued.has(path)) {
      queued.add(path);
      queue.push(path);
    }
  }

  const resolveClassRef = (ref: string, from: ParsedJava): string | undefined => {
    const cleaned = ref.trim();
    if (!cleaned) return undefined;
    if (cleaned.includes('.')) return byFqn.get(cleaned);
    const imported = from.imports.get(cleaned);
    if (imported && byFqn.has(imported)) return byFqn.get(imported);
    const samePkg = from.pkg ? `${from.pkg}.${cleaned}` : cleaned;
    if (byFqn.has(samePkg)) return byFqn.get(samePkg);
    for (const wc of from.wildcardImports) {
      const candidate = `${wc}.${cleaned}`;
      if (byFqn.has(candidate)) return byFqn.get(candidate);
    }
    return undefined;
  };

  for (let head = 0; head < queue.length; head += 1) {
    const currentPath = queue[head]!;
    const current = parsedByPath.get(currentPath);
    if (!current) continue;
    const { clean } = current;
    const refs = new Set<string>();
    const pkgRefs = new Set<string>();

    for (const ann of clean.matchAll(
      /@(?:[\w.]+\.)?(?:SelectClasses|SuiteClasses)\s*\(([^)]*)\)/gu,
    )) {
      for (const clsMatch of ann[1]!.matchAll(/([A-Za-z0-9_$.]+)\.class\b/gu)) {
        refs.add(clsMatch[1]!);
      }
    }
    for (const ann of clean.matchAll(/@(?:[\w.]+\.)?SelectPackages\s*\(([^)]*)\)/gu)) {
      for (const strMatch of ann[1]!.matchAll(/"([A-Za-z0-9_.]+)"/gu)) {
        pkgRefs.add(strMatch[1]!);
      }
    }
    for (const suiteMethod of clean.matchAll(
      /\bpublic\s+static\s+(?:[\w.]+\.)?Test(?:Suite)?\s+suite\s*\(\s*\)[^{]*\{/gu,
    )) {
      const braceAt = suiteMethod.index! + suiteMethod[0].length - 1;
      const body = extractMethodBody(clean, braceAt);
      for (const m of body.matchAll(
        /\b(?:addTestSuite\s*\(|new\s+(?:[\w.]+\.)?TestSuite\s*\()\s*([A-Za-z0-9_$.]+)\.class\b/gu,
      )) {
        refs.add(m[1]!);
      }
      for (const m of body.matchAll(/\baddTest\s*\(\s*([A-Za-z0-9_$.]+)\.suite\s*\(\s*\)\s*\)/gu)) {
        refs.add(m[1]!);
      }
    }

    let selectedHere = 0;
    const addTarget = (targetPath: string) => {
      selectedHere += 1;
      credited.add(targetPath);
      if (!queued.has(targetPath)) {
        queued.add(targetPath);
        queue.push(targetPath);
      }
    };

    for (const ref of refs) {
      const targetPath = resolveClassRef(ref, current);
      if (targetPath && targetPath !== currentPath) addTarget(targetPath);
    }
    for (const targetPkg of pkgRefs) {
      for (const [pkg, paths] of byPkg) {
        if (pkg !== targetPkg && !pkg.startsWith(`${targetPkg}.`)) continue;
        for (const targetPath of paths) {
          if (targetPath !== currentPath) addTarget(targetPath);
        }
      }
    }

    if (selectedHere > 0 || current.hasOwnTest) {
      activeSuiteEntries.add(currentPath);
    }
  }

  return { credited, activeSuiteEntries };
}

function classSelector(poms: readonly Pom[]) {
  const active = poms.map((pom) => ({ ...pom, text: pom.text + pom.defaultProfiles }));
  const surefire = testExecutions(active, 'surefire');
  const failsafe = testExecutions(active, 'failsafe');
  const select = (name: string): Plugin | null => {
    if (surefire.some((config) => selectsClass(config, name, 'surefire'))) return 'surefire';
    if (failsafe.some((config) => selectsClass(config, name, 'failsafe'))) return 'failsafe';
    return null;
  };
  const surefireHasIncludes = surefire.some((config) => valueOf(config, 'includes') !== undefined);
  const excludedBySurefire = (name: string) =>
    surefire.length > 0 && surefire.every((config) => isExcludedByConfig(config, name));
  return { select, surefireHasIncludes, excludedBySurefire };
}

function normalizeMavenTestDir(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let cleaned = raw.trim().replaceAll('\\', '/');
  cleaned = cleaned.replace(/^\$\{(?:project\.)?basedir\}\/?/u, '').replace(/^\.\//u, '');
  cleaned = cleaned.replace(/\/+$/u, '');
  if (!cleaned || cleaned.includes('$') || cleaned.startsWith('/')) return null;
  const normalized = posix.normalize(cleaned);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
    return null;
  return normalized;
}

function resolvePomProperty(poms: readonly Pom[], name: string, depth = 0): string | null {
  if (depth > 4) return null;
  for (const { text } of poms) {
    const value = blocks(text, 'properties')
      .map((properties) => valueOf(properties, name))
      .findLast((found) => found !== undefined);
    if (value === undefined) continue;
    return expandMavenProperties(value, poms, depth + 1);
  }
  return null;
}

function expandMavenProperties(raw: string, poms: readonly Pom[], depth = 0): string {
  if (depth > 4 || !raw.includes('${')) return raw;
  return raw.replace(/\$\{([\w.-]+)\}/gu, (token, name: string) => {
    if (name === 'basedir' || name === 'project.basedir') return token;
    return resolvePomProperty(poms, name, depth) ?? token;
  });
}

type TestSourceDirResult =
  | { readonly kind: 'resolved'; readonly dir: string }
  | { readonly kind: 'unresolved'; readonly file: string; readonly raw: string }
  | null;

function testSourceDirectoryOf(poms: readonly Pom[]): TestSourceDirResult {
  for (const { file, text } of poms) {
    for (const build of blocks(text, 'build')) {
      const ownBuild = without(without(build, 'plugins'), 'pluginManagement');
      const raw = valueOf(ownBuild, 'testSourceDirectory');
      if (raw === undefined) continue;
      const expanded = expandMavenProperties(raw, poms);
      const normalized = normalizeMavenTestDir(expanded);
      if (normalized !== null) return { kind: 'resolved', dir: normalized };
      const trimmed = raw.trim();
      if (expanded.includes('${')) return { kind: 'unresolved', file, raw: trimmed };
      return null;
    }
  }
  return null;
}

function declaredModulesIn(text: string): readonly string[] {
  return blocks(text, 'modules')
    .flatMap((block) => blocks(block, 'module'))
    .map((raw) => {
      const cleaned = raw.trim().replaceAll('\\', '/').replace(/\/+$/u, '');
      const dir = /\.xml$/iu.test(cleaned) ? posix.dirname(cleaned) : cleaned;
      return posix.normalize(dir).replace(/\/+$/u, '');
    })
    .filter((entry) => entry.length > 0 && entry !== '.' && !entry.startsWith('..'));
}

interface ProfileModuleInfo {
  readonly id: string;
  readonly unknownActivation: boolean;
}

// Maven's PropertyProfileActivator inspects only CLI/system -D properties (including tracked
// `.mvn/maven.config` and `.mvn/jvm.config`), never pom.xml <properties>.
const MAVEN_CLI_PROPERTIES = new Set(['kotlin.compiler.daemon', 'maven.build.cache.enabled']);
const MAVEN_CONFIG_FILES = ['.mvn/maven.config', '.mvn/jvm.config'] as const;

interface MavenConfigFlags {
  readonly text: string;
  readonly unreadable: boolean;
}

function mavenConfigFlagsOf(project: PresetProject): MavenConfigFlags {
  const chunks: string[] = [];
  let unreadable = false;
  for (const file of MAVEN_CONFIG_FILES) {
    if (!project.paths.includes(file)) continue;
    const content = project.read(file);
    if (content === null) unreadable = true;
    else chunks.push(content);
  }
  return { text: chunks.join('\n'), unreadable };
}

function configMayAffectProperty(flags: MavenConfigFlags, prop: string): boolean {
  if (flags.unreadable) return true;
  if (!flags.text) return false;
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|\\s)-D${escaped}(?:=|\\s|$)`, 'u').test(flags.text);
}

function profileActivationOf(
  profileBlock: string,
  configFlags: MavenConfigFlags = { text: '', unreadable: false },
): 'default' | 'unknown' | 'manual' {
  const activations = blocks(profileBlock, 'activation');
  if (activations.length === 0) return 'manual';
  let hasDefault = false;
  let hasCondition = false;
  for (const activation of activations) {
    if (valueOf(activation, 'activeByDefault')?.toLowerCase() === 'true') hasDefault = true;
    if (/<(?:jdk|os|file)\b/iu.test(activation)) {
      hasCondition = true;
      continue;
    }
    const properties = blocks(activation, 'property');
    if (properties.length === 0) continue;
    let allNegatedUnset = true;
    let negatedAlreadySet = false;
    for (const prop of properties) {
      const name = valueOf(prop, 'name');
      const value = valueOf(prop, 'value');
      if (value !== undefined || name === undefined || !/^![\w.-]+$/u.test(name)) {
        allNegatedUnset = false;
        break;
      }
      const propName = name.slice(1);
      if (MAVEN_CLI_PROPERTIES.has(propName)) {
        allNegatedUnset = false;
        negatedAlreadySet = true;
        break;
      }
      if (configMayAffectProperty(configFlags, propName)) {
        allNegatedUnset = false;
        break;
      }
    }
    if (allNegatedUnset) hasDefault = true;
    else if (!negatedAlreadySet) hasCondition = true;
  }
  if (hasCondition) return 'unknown';
  return hasDefault ? 'default' : 'manual';
}

function reachableMavenModules(project: PresetProject): {
  readonly active: ReadonlySet<string> | null;
  readonly profileModules: ReadonlyMap<string, ProfileModuleInfo>;
  readonly implicitRoot: boolean;
} {
  if (!project.paths.includes('pom.xml')) {
    return { active: null, profileModules: new Map(), implicitRoot: false };
  }
  const rawRoot = (project.read('pom.xml') ?? '').replace(/<!--[\s\S]*?-->/gu, '');
  const rootNoProfiles = without(rawRoot, 'profiles');
  const rootModules = declaredModulesIn(rootNoProfiles);
  const profileModules = new Map<string, ProfileModuleInfo>();
  const defaultProfileRoots: string[] = [];
  const configFlags = mavenConfigFlagsOf(project);
  const walkProfile = (baseFolder: string, profileBlock: string) => {
    const activation = profileActivationOf(profileBlock, configFlags);
    const mods = declaredModulesIn(profileBlock).map((mod) =>
      posix.normalize(posix.join(baseFolder, mod)),
    );
    if (activation === 'default') {
      for (const mod of mods)
        if (mod !== '.' && !mod.startsWith('..')) defaultProfileRoots.push(mod);
      return;
    }
    const id = valueOf(profileBlock, 'id') ?? '';
    const info: ProfileModuleInfo = { id, unknownActivation: activation === 'unknown' };
    const queue = [...mods];
    while (queue.length > 0) {
      const folder = queue.shift()!;
      if (folder === '.' || folder.startsWith('..') || profileModules.has(folder)) continue;
      profileModules.set(folder, info);
      const pom = posix.join(folder, 'pom.xml');
      if (!project.paths.includes(pom)) continue;
      const text = (project.read(pom) ?? '').replace(/<!--[\s\S]*?-->/gu, '');
      for (const child of declaredModulesIn(without(text, 'profiles'))) {
        const joined = posix.normalize(posix.join(folder, child));
        if (!joined.startsWith('..') && !profileModules.has(joined)) queue.push(joined);
      }
    }
  };
  for (const profile of blocks(rawRoot, 'profile')) walkProfile('.', profile);
  if (rootModules.length === 0 && defaultProfileRoots.length === 0) {
    const rootPackaging = valueOf(without(rawRoot, 'parent'), 'packaging');
    const rootHasOwnSources = project.paths.some((path) => path.startsWith('src/'));
    const hasNestedPom = project.paths.some(
      (path) => path.endsWith('/pom.xml') && isModule(posix.dirname(path)),
    );
    const implicitRoot = hasNestedPom && rootHasOwnSources && rootPackaging !== 'pom';
    return {
      active: implicitRoot ? new Set<string>(['.']) : null,
      profileModules,
      implicitRoot,
    };
  }
  const active = new Set<string>(['.']);
  const queue = [...rootModules.map((mod) => posix.normalize(mod)), ...defaultProfileRoots];
  while (queue.length > 0) {
    const folder = queue.shift()!;
    if (active.has(folder)) continue;
    active.add(folder);
    const pom = posix.join(folder, 'pom.xml');
    if (!project.paths.includes(pom)) continue;
    const raw = (project.read(pom) ?? '').replace(/<!--[\s\S]*?-->/gu, '');
    for (const profile of blocks(raw, 'profile')) {
      const before = defaultProfileRoots.length;
      walkProfile(folder, profile);
      for (let i = before; i < defaultProfileRoots.length; i += 1) {
        const next = defaultProfileRoots[i]!;
        if (!active.has(next)) queue.push(next);
      }
    }
    const text = without(raw, 'profiles');
    for (const child of declaredModulesIn(text)) {
      const joined = posix.normalize(posix.join(folder, child));
      if (!joined.startsWith('..') && !active.has(joined)) queue.push(joined);
    }
  }
  for (const folder of active) profileModules.delete(folder);
  return { active, profileModules, implicitRoot: false };
}

function isTychoTestBundle(pomText: string): boolean {
  const withoutParent = without(pomText, 'parent');
  const packaging = valueOf(withoutParent, 'packaging');
  if (packaging === 'eclipse-test-plugin') return true;
  if (declaredModulesIn(without(pomText, 'profiles')).length > 0) return false;
  return /<artifactId>\s*tycho-surefire-plugin\s*<\/artifactId>/u.test(pomText);
}

interface TychoBundle {
  readonly folder: string;
  readonly file: string;
  readonly testFiles: number;
}

interface UnresolvedTestDir {
  readonly folder: string;
  readonly file: string;
  readonly raw: string;
}

function pomlessTychoOf(
  project: PresetProject,
  pomFolderSet: ReadonlySet<string>,
): { readonly active: boolean; readonly bundles: readonly TychoBundle[] } {
  const extensions = (project.read('.mvn/extensions.xml') ?? '').replace(/<!--[\s\S]*?-->/gu, '');
  const rootPom = (project.read('pom.xml') ?? '').replace(/<!--[\s\S]*?-->/gu, '');
  const usesTycho =
    /tycho-(?:build|maven-plugin|surefire-plugin)/u.test(extensions) ||
    /tycho-(?:build|maven-plugin|surefire-plugin)/u.test(rootPom);
  if (!usesTycho) return { active: false, bundles: [] };
  const manifests = project.paths
    .filter((path) => /(?:^|\/)META-INF\/MANIFEST\.MF$/u.test(path))
    .sort();
  if (manifests.length === 0) return { active: false, bundles: [] };
  const bundles: TychoBundle[] = [];
  for (const manifest of manifests) {
    const folder = posix.dirname(posix.dirname(manifest));
    if (!isModule(folder) || pomFolderSet.has(folder)) continue;
    const prefix = folder === '.' ? '' : `${folder}/`;
    const testFiles = project.paths.filter(
      (path) =>
        path.startsWith(prefix) &&
        !path.slice(prefix.length).startsWith('target/') &&
        /\.(?:java|kt)$/u.test(path) &&
        (tychoTestFile.test(path) || isTest(project, path)),
    ).length;
    if (testFiles > 0) bundles.push({ folder, file: manifest, testFiles });
  }
  return { active: true, bundles };
}

const GPG_VERIFY_PHASES = new Set([
  'validate',
  'initialize',
  'generate-sources',
  'process-sources',
  'generate-resources',
  'process-resources',
  'compile',
  'process-classes',
  'generate-test-sources',
  'process-test-sources',
  'generate-test-resources',
  'process-test-resources',
  'test-compile',
  'process-test-classes',
  'test',
  'prepare-package',
  'package',
  'pre-integration-test',
  'integration-test',
  'post-integration-test',
  'verify',
]);

function hasUnconditionalGpgSign(poms: readonly Pom[], configFlags: MavenConfigFlags): boolean {
  if (configMayAffectProperty(configFlags, 'gpg.skip') || trueProperty(poms, 'gpg.skip') !== null) {
    return false;
  }
  for (const { text, defaultProfiles } of poms) {
    const active = without(text, 'pluginManagement') + without(defaultProfiles, 'pluginManagement');
    for (const plugin of blocks(active, 'plugin')) {
      const header = without(plugin, 'executions');
      if (valueOf(header, 'artifactId') !== 'maven-gpg-plugin') continue;
      const group = valueOf(header, 'groupId');
      if (group !== undefined && group !== 'org.apache.maven.plugins') continue;
      if (valueOf(header, 'skip') === 'true') continue;
      for (const execution of blocks(plugin, 'execution')) {
        const goals = blocks(execution, 'goal').map((goal) => goal.trim());
        if (!goals.includes('sign')) continue;
        const phase = valueOf(execution, 'phase');
        if (phase !== undefined && !GPG_VERIFY_PHASES.has(phase)) continue;
        if (valueOf(execution, 'skip') === 'true') continue;
        return true;
      }
    }
  }
  return false;
}

export interface MavenAnalysis {
  readonly failsafeOnly: boolean;
  readonly skipGpg: boolean;
  readonly notRun: readonly NotRun[];
  readonly excludedModules: readonly string[];
  readonly optionalProfileModules: readonly string[];
  readonly customTestDirs: readonly string[];
  readonly customKotlinDirs: readonly string[];
  readonly tychoBundles: readonly TychoBundle[];
  readonly pomlessTychoBundles: readonly TychoBundle[];
  readonly tychoPomless: boolean;
  readonly unresolvedTestDirs: readonly UnresolvedTestDir[];
  readonly coveredUnitTestFiles: number;
  readonly runs: boolean;
}

/**
 * Inspects Maven modules, inherited `<testSourceDirectory>`, root `<modules>` reachability,
 * Surefire/Failsafe switches, and Eclipse Tycho test bundles.
 */
export function mavenAnalysis(
  project: PresetProject,
  isSurefireTestFile: (path: string) => boolean,
): MavenAnalysis {
  const { active, profileModules, implicitRoot } = reachableMavenModules(project);
  const pomFolders = [
    ...new Set(
      project.paths
        .filter((path) => posix.basename(path) === 'pom.xml')
        .map((path) => posix.dirname(path))
        .filter(isModule),
    ),
  ].sort();

  const customDirByModule = new Map<string, string>();
  const unresolvedTestDirs: UnresolvedTestDir[] = [];
  const tychoBundles: TychoBundle[] = [];
  const pomFolderSet = new Set(pomFolders);
  const configFlags = mavenConfigFlagsOf(project);
  let skipGpg = false;

  for (const folder of pomFolders) {
    const poms = lineage(project, folder);
    if (
      !skipGpg &&
      (active === null || active.has(folder)) &&
      hasUnconditionalGpgSign(poms, configFlags)
    ) {
      skipGpg = true;
    }
    const ownPom = poms[0];
    if (ownPom && isTychoTestBundle(ownPom.text)) {
      const prefix = folder === '.' ? '' : `${folder}/`;
      const tychoTests = project.paths.filter(
        (path) =>
          path.startsWith(prefix) &&
          !path.slice(prefix.length).startsWith('target/') &&
          /\.(?:java|kt)$/u.test(path) &&
          (tychoTestFile.test(path) || isTest(project, path)),
      );
      if (tychoTests.length > 0) {
        tychoBundles.push({ folder, file: ownPom.file, testFiles: tychoTests.length });
      }
    }
    const testDir = testSourceDirectoryOf(poms);
    if (testDir?.kind === 'resolved') {
      if (testDir.dir !== DEFAULT_TEST_DIR && testDir.dir !== 'src/test/kotlin') {
        customDirByModule.set(folder, testDir.dir);
      }
    } else if (testDir?.kind === 'unresolved' && (active === null || active.has(folder))) {
      unresolvedTestDirs.push({ folder, file: testDir.file, raw: testDir.raw });
    }
  }
  const pomlessTycho = pomlessTychoOf(project, pomFolderSet);

  const moduleFiles = new Map<string, string[]>();
  const addFile = (folder: string, path: string) => {
    const list = moduleFiles.get(folder) ?? [];
    if (!list.includes(path)) list.push(path);
    moduleFiles.set(folder, list);
  };
  for (const path of project.paths) {
    const std = mavenSource.exec(path);
    if (std && isModule(std[1] ?? '.')) {
      const folder = std[1] ?? '.';
      if (!customDirByModule.has(folder)) addFile(folder, path);
      continue;
    }
    if (!/\.(?:java|kt)$/u.test(path)) continue;
    for (const [folder, dir] of customDirByModule) {
      const prefix = folder === '.' ? `${dir}/` : `${folder}/${dir}/`;
      if (path.startsWith(prefix)) addFile(folder, path);
    }
  }

  const notRun: NotRun[] = [];
  const excludedModules: string[] = [];
  const optionalProfileModules: string[] = [];
  const customTestDirs = new Set<string>();
  const customKotlinDirs = new Set<string>();
  const coveredModules = new Set<string>();
  const integrationRunners = new Set<Plugin>();
  let coveredUnitTestFiles = 0;

  for (const [folder, files] of moduleFiles) {
    const poms = lineage(project, folder);
    const customDir = customDirByModule.get(folder);
    const isUnitInModule = (path: string) => {
      if (customDir !== undefined) {
        const prefix = folder === '.' ? `${customDir}/` : `${folder}/${customDir}/`;
        if (!path.startsWith(prefix)) return false;
        return (
          tychoTestFile.test(path) ||
          (path.endsWith('.kt') && !failsafeName.test(path) && isTest(project, path))
        );
      }
      return isSurefireTestFile(path);
    };

    const unitFiles = files.filter(isUnitInModule);
    if (active !== null && !active.has(folder)) {
      if (
        unitFiles.length > 0 ||
        files.some((path) => failsafeName.test(path) || isTest(project, path))
      ) {
        excludedModules.push(`!${folder}`);
        const profileEntry = [...profileModules.entries()].find(
          ([entry]) => folder === entry || folder.startsWith(`${entry}/`),
        );
        if (profileEntry !== undefined) {
          optionalProfileModules.push(folder);
          const [, info] = profileEntry;
          const label = info.id ? `profile "${info.id}"` : 'a profile';
          notRun.push({
            folder,
            file: 'pom.xml',
            reason: info.unknownActivation
              ? `is in ${label} whose activation cannot be determined from pom.xml`
              : `is in ${label}`,
          });
        } else {
          const hasIntegration = files.some((path) => failsafeName.test(path));
          const ownOff =
            implicitRoot && poms[0]
              ? ((unitFiles.length > 0 ? switchedOff([poms[0]], 'surefire') : null) ??
                (hasIntegration ? switchedOff([poms[0]], 'failsafe') : null))
              : null;
          if (ownOff !== null) {
            notRun.push({ folder, file: ownOff.file, reason: ownOff.reason });
          } else {
            notRun.push({
              folder,
              file: 'pom.xml',
              reason: 'does not include this module',
            });
          }
        }
      }
      continue;
    }

    const reasons = {
      surefire: switchedOff(poms, 'surefire'),
      failsafe: switchedOff(poms, 'failsafe'),
    };
    let selector: ReturnType<typeof classSelector> | undefined;
    if (reasons.surefire === null && unitFiles.length > 0) {
      const filtered = poms.some(({ text, defaultProfiles }) =>
        /<(?:includes|excludes|includesFile|excludesFile|suiteXmlFiles)>/u.test(
          text + defaultProfiles,
        ),
      );
      let selected: readonly string[];
      if (filtered) {
        selector ??= classSelector(poms);
        const unmatched: { readonly name: string; readonly excluded: boolean }[] = [];
        const { credited, activeSuiteEntries } = selectedBySuites(project, files, selector);
        const selectedSet = new Set<string>();
        for (const path of unitFiles) {
          const clean = sourceCode(project.read(path) ?? '');
          const isEmptySuite = junitSuiteEntry.test(clean) && !activeSuiteEntries.has(path);
          for (const cls of compiledClasses(clean, path)) {
            const name = cls.slice(0, -6) + '.java';
            if (!tychoTestFile.test(name)) continue;
            const runner = selector.select(name);
            if (runner === 'surefire') {
              if (!isEmptySuite) selectedSet.add(path);
            } else if (credited.has(path) && !selector.excludedBySurefire(name)) {
              selectedSet.add(path);
            } else if (runner === 'failsafe') {
              integrationRunners.add(runner);
            } else {
              unmatched.push({ name, excluded: selector.excludedBySurefire(name) });
            }
          }
        }
        selected = [...selectedSet];
        for (const item of unmatched) {
          notRun.push({
            folder,
            file: poms[0]?.file ?? 'pom.xml',
            reason: `shows no execution for ${posix.basename(item.name, '.java')} — check the Surefire filters`,
          });
        }
      } else {
        selected = unitFiles;
      }
      if (selected.length) coveredModules.add(folder);
      coveredUnitTestFiles += selected.length;
      if (customDir !== undefined) {
        const prefix = folder === '.' ? `${customDir}/` : `${folder}/${customDir}/`;
        if (selected.some((path) => path.startsWith(prefix))) customTestDirs.add(customDir);
        if (selected.some((path) => path.startsWith(prefix) && path.endsWith('.kt')))
          customKotlinDirs.add(customDir);
      }
    }
    const declared = poms.some(({ text }) =>
      text.includes(`<artifactId>${PLUGINS.failsafe}</artifactId>`),
    );
    for (const path of files) {
      const classes = integrationClasses(project, path);
      if (classes.length > 0) {
        selector ??= classSelector(poms);
        for (const name of classes) {
          const runner = selector.select(name);
          if (runner) integrationRunners.add(runner);
          else
            notRun.push({
              folder,
              ...(reasons.failsafe ?? {
                file: poms[0]?.file ?? 'pom.xml',
                reason: `shows no execution for ${posix.basename(name, '.java')} — check the Failsafe binding`,
              }),
            });
        }
        continue;
      }
      if (reasons.surefire === null && reasons.failsafe === null) continue;
      const named = failsafeName.test(path);
      const unit = !named && isUnitInModule(path);
      if (!unit && !named && !isTest(project, path)) continue;
      const plugin = !unit && (named || declared) ? 'failsafe' : 'surefire';
      const reason = reasons[plugin];
      if (reason !== null) notRun.push({ folder, ...reason });
    }
  }

  // Prevent a custom `<testSourceDirectory>` from falsely matching another module that has a
  // directory of the same name without declaring that `<testSourceDirectory>`.
  if (customTestDirs.size > 0) {
    for (const dir of customTestDirs) {
      const pattern = new RegExp(
        `^(?:(.*?)/)?${escaped(dir)}/(?:.*/)?(?:Test[^/]*|[^/]*(?:Test|Tests|TestCase))\\.(?:java|kt)$`,
        'u',
      );
      for (const path of project.paths) {
        const match = pattern.exec(path);
        if (!match) continue;
        const folder = match[1] ?? '.';
        if (!isModule(folder) || coveredModules.has(folder)) continue;
        if (customDirByModule.get(folder) !== dir && !excludedModules.includes(`!${folder}`)) {
          excludedModules.push(`!${folder}`);
        }
      }
    }
  }

  const validExclusions = [...new Set(excludedModules)]
    .filter((entry) => {
      const folder = entry.slice(1);
      return (
        folder.length <= 511 &&
        /^(?:\.|(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+(?:\/(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+)*)$/u.test(
          folder,
        ) &&
        ![...coveredModules].some((child) => child.startsWith(`${folder}/`))
      );
    })
    .sort();
  const baseModulesCount = 12 + customTestDirs.size * 8;
  const safeExclusions = baseModulesCount + validExclusions.length <= 64 ? validExclusions : [];

  const safeExclusionSet = new Set(safeExclusions);
  const safeOptionalProfileModules = [...new Set(optionalProfileModules)]
    .filter((folder) => safeExclusionSet.has(`!${folder}`))
    .sort();

  return {
    failsafeOnly:
      coveredUnitTestFiles === 0 &&
      integrationRunners.has('failsafe') &&
      !integrationRunners.has('surefire'),
    skipGpg,
    notRun: distinct(notRun),
    excludedModules: safeExclusions,
    optionalProfileModules: safeOptionalProfileModules,
    customTestDirs: [...customTestDirs].sort(),
    customKotlinDirs: [...customKotlinDirs].sort(),
    tychoBundles,
    pomlessTychoBundles: pomlessTycho.bundles,
    tychoPomless: tychoBundles.length === 0 && pomlessTycho.active,
    unresolvedTestDirs,
    coveredUnitTestFiles,
    runs: coveredUnitTestFiles > 0 || integrationRunners.size > 0,
  };
}

/** The modules whose tests Maven leaves out, and whether it still runs any. */
export function mavenNotRun(project: PresetProject, isUnitTest: (path: string) => boolean) {
  const { notRun, runs } = mavenAnalysis(project, isUnitTest);
  return { notRun, runs };
}

const gradleFile = /\.gradle(?:\.kts)?$/u;
const buildFile = /^(?:(.*)\/)?build\.gradle(?:\.kts)?$/u;
const settingsFile = /^settings\.gradle(?:\.kts)?$/u;
const gradleSource =
  /^(?:(.*?)\/)?src\/([^/]*[tT]est[^/]*|jcstress)\/(?:java|kotlin|groovy)\/.*\.(?:java|kt|groovy)$/u;
const cucumberTask = /["']se\.thinkcode\.cucumber-runner["']|\bio\.cucumber\.core\.cli\.Main\b/u;
const cucumberSuite = /@IncludeEngines\(\s*"cucumber"|@Cucumber\b|\bCucumber(?:\.class|::class)/u;
/** The Nebula plugins add their own test tasks to `check`. */
const addsItself = /["'](?:com\.netflix\.)?nebula\.(?:integtest|facet)["']/u;

/** Without comments that begin a line. Elsewhere `/*` is mostly part of a file pattern. */
const code = (text: string) =>
  text
    .replace(/^\s*\/\*[\s\S]*?\*\//gmu, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//u.test(line))
    .join('\n');

function junitTags(text: string): Set<string | null> {
  const tags = new Set<string | null>();
  const tokens = tokenizeGradle(text);
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'punct' || token.value !== '@') continue;
    let next = index + 1;
    let name = '';
    while (tokens[next]?.kind === 'ident' || tokens[next]?.value === '.')
      name += tokens[next++]!.value;
    if (name !== 'Tag' && name !== 'org.junit.jupiter.api.Tag') continue;
    if (tokens[next++]?.value !== '(') continue;
    if (tokens[next]?.value === 'value' && tokens[next + 1]?.value === '=') next += 2;
    const arg = tokens[next];
    tags.add(
      arg?.kind === 'string' && !arg.dynamic && tokens[next + 1]?.value === ')' ? arg.value : null,
    );
  }
  return tags;
}

export function excludedTagTests(
  project: PresetProject,
  filters: readonly ExcludedTag[],
): readonly NotRun[] {
  if (!filters.length) return [];
  const byModule = Map.groupBy(filters, ({ folder }) => folder);
  const missing: NotRun[] = [];
  for (const path of project.paths) {
    const source = gradleSource.exec(path);
    if (source?.[2] !== 'test') continue;
    const matching = byModule.get(source[1] ?? '.');
    if (!matching) continue;
    const text = project.read(path) ?? '';
    if (!text.includes('Tag') || !testSign.test(sourceCode(text))) continue;
    const tags = junitTags(text);
    for (const { folder, file, tag, alternatives } of matching) {
      const known = tag !== null && tags.has(tag);
      if (!tags.size || (!known && tag !== null && !tags.has(null))) continue;
      if (
        alternatives.length &&
        compiledClasses(sourceCode(text), path).every((cls) =>
          alternatives.some((rules) => {
            const includes = rules.filter((rule) => !rule.exclude);
            return (
              !rules.some(
                ({ exclude, pattern }) =>
                  exclude && (pattern === null || posix.matchesGlob(cls, pattern)),
              ) &&
              (!includes.length ||
                includes.some(({ pattern }) => pattern !== null && posix.matchesGlob(cls, pattern)))
            );
          }),
        )
      )
        continue;
      missing.push({
        folder,
        file,
        reason: known
          ? `excludes JUnit tag "${tag}" — remove it from excludeTags`
          : 'uses an unresolved tag filter — check excludeTags',
      });
    }
  }
  return distinct(missing);
}

export function includedTagTests(
  project: PresetProject,
  filters: readonly IncludedTags[],
): readonly NotRun[] {
  if (!filters.length) return [];
  const byModule = Map.groupBy(filters, ({ folder }) => folder);
  const missing: NotRun[] = [];
  for (const [folder, rules] of byModule) {
    const testPaths = project.paths.filter((path) => {
      const source = gradleSource.exec(path);
      return source?.[2] === 'test' && (source[1] ?? '.') === folder;
    });
    const testFiles = testPaths
      .map((path) => ({ path, text: project.read(path) ?? '' }))
      .filter(({ text }) => testSign.test(sourceCode(text)));
    if (testFiles.length === 0) continue;

    const allTags = rules.flatMap((rule) => rule.tags);
    const hasUnresolved = allTags.includes(null);
    const literalTags = [...new Set(allTags.filter((tag): tag is string => tag !== null))];
    const alternatives = rules.flatMap((rule) => rule.alternatives);
    const file = rules[0]!.file;

    if (hasUnresolved) {
      missing.push(filteredTestsNotRun(folder, file, 'unresolved JUnit includeTags filter'));
      continue;
    }
    if (literalTags.length === 0) continue;

    const leftOut = testFiles.some(({ path, text }) => {
      const tags = junitTags(text);
      if (literalTags.some((tag) => tags.has(tag))) return false;
      const classes = compiledClasses(sourceCode(text), path);
      return !alternatives.some((alt) => {
        if (alt.includeTags.includes(null) || alt.excludeTags.includes(null)) return false;
        if (
          alt.includeTags.length > 0 &&
          !alt.includeTags.some((tag) => tag !== null && tags.has(tag))
        )
          return false;
        if (alt.excludeTags.some((tag) => tag !== null && tags.has(tag))) return false;
        const includes = alt.classes.filter((rule) => !rule.exclude);
        return classes.every(
          (cls) =>
            !alt.classes.some(
              ({ exclude, pattern }) =>
                exclude && (pattern === null || posix.matchesGlob(cls, pattern)),
            ) &&
            (!includes.length ||
              includes.some(({ pattern }) => pattern !== null && posix.matchesGlob(cls, pattern))),
        );
      });
    });

    if (leftOut) {
      missing.push(
        filteredTestsNotRun(
          folder,
          file,
          `JUnit includeTags (${literalTags.map((tag) => JSON.stringify(tag)).join(', ')})`,
        ),
      );
    }
  }
  return distinct(missing);
}

/** The tests that `gradle check` does not start, plus the folders of unasked `includeBuild`s. */
export function gradleNotRunAnalysis(
  project: PresetProject,
  handledSets: ReadonlySet<string> = new Set(['test']),
): {
  readonly notRun: readonly NotRun[];
  readonly unaskedIncludedBuilds: ReadonlySet<string>;
} {
  const { paths, read } = project;
  const scripts = paths
    .filter((path) => gradleFile.test(path))
    .map((file) => ({ file, text: code(read(file) ?? '') }));
  const notRun: NotRun[] = [];
  const unaskedIncludedBuilds = new Set<string>();

  const included = scripts
    .filter(({ file }) => settingsFile.test(file))
    .flatMap(({ file, text }) =>
      [
        ...text.matchAll(
          /\bincludeBuild\s*\(?\s*(?:file\s*\(\s*(["'])([^"'$]+)\1\s*\)|(["'])([^"'$]+)\3)/gu,
        ),
      ].map((match) => ({
        file,
        folder: posix.join(match[2] ?? match[4]!, '.').replace(/\/$/u, ''),
      })),
    )
    .filter(({ folder }) => folder !== '.' && !folder.startsWith('..'));
  const asked = (folder: string) =>
    scripts.some(({ text }) =>
      new RegExp(
        `\\bincludedBuild\\(\\s*["']${escaped(posix.basename(folder))}["']\\s*\\)\\s*\\.task\\(\\s*["'][^"']*:(?:check|build|\\w*[tT]est)["']`,
        'u',
      ).test(text),
    );
  const sources = paths.flatMap((path) => {
    const match = gradleSource.exec(path);
    return match === null || match[2] === 'testFixtures' || !isModule(match[1] ?? '.')
      ? []
      : [{ path, module: match[1] ?? '.', set: match[2]! }];
  });
  const inside = (path: string, folder: string) => path.startsWith(folder + '/');
  for (const { file, folder } of included)
    if (
      !asked(folder) &&
      sources.some(({ path }) => inside(path, folder) && isTest(project, path))
    ) {
      unaskedIncludedBuilds.add(folder);
      notRun.push({
        ...{ folder, file },
        reason:
          'adds it with includeBuild, and check does not start the tests of an included build',
      });
    }

  // What a module says itself, what the root says for all, and every script a module may apply.
  const saysFor = (module: string) =>
    scripts.filter(({ file }) => {
      const owner = buildFile.exec(file);
      return owner === null || owner[1] === undefined || owner[1] === module;
    });
  const starts = (module: string, task: string) =>
    saysFor(module).some(({ text }) =>
      new RegExp(`\\b(?:dependsOn|finalizedBy)\\b[\\s([]*[^\\n]*\\b${task}`, 'u').test(text),
    );
  const own = (path: string) => !included.some(({ folder }) => inside(path, folder));
  for (const { file, text } of scripts) {
    const module = buildFile.exec(file)?.[1] ?? '.';
    if (!buildFile.test(file) || !own(file) || !cucumberTask.test(text)) continue;
    const below = module === '.' ? 'src/' : module + '/src/';
    const files = paths.filter((path) => path.startsWith(below));
    if (!files.some((path) => path.endsWith('.feature')) || starts(module, 'cucumber\\b')) continue;
    if (
      files.some(
        (path) => /\.(?:java|kt|groovy)$/u.test(path) && cucumberSuite.test(read(path) ?? ''),
      )
    )
      continue;
    notRun.push({
      ...{ folder: module, file },
      reason: 'has a task of its own for Cucumber, and check does not start it',
    });
  }

  const further = sources.filter(({ path, set }) => !handledSets.has(set) && own(path));
  for (const files of Map.groupBy(further, ({ module, set }) => `${module}/${set}`).values()) {
    const { module, set } = files[0]!;
    if (saysFor(module).some(({ text }) => addsItself.test(text))) continue;
    // The task need not have the name of the folder, so any further test task counts.
    if (starts(module, '(?!test\\b)\\w*[tT]ests?\\b')) continue;
    if (!files.some(({ path }) => isTest(project, path))) continue;
    const said = (owner: string) =>
      scripts.find(
        ({ file }) => buildFile.test(file) && (buildFile.exec(file)![1] ?? '.') === owner,
      );
    const file = (said(module) ?? said('.') ?? scripts[0]!).file;
    notRun.push({
      folder: module,
      file,
      reason: `does not add the tests in "src/${set}" to check`,
    });
  }
  return { notRun: distinct(notRun), unaskedIncludedBuilds };
}

/** The tests that `gradle check` does not start. */
export function gradleNotRun(
  project: PresetProject,
  handledSets: ReadonlySet<string> = new Set(['test']),
): readonly NotRun[] {
  return gradleNotRunAnalysis(project, handledSets).notRun;
}
