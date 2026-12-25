// The tests of a Java or Kotlin project that its own build leaves out. Build files are read as text
// and never evaluated, so only what stands there in so many words counts.
import { posix } from 'node:path';
import type { NotRun, PresetProject } from './types.ts';

const testSign =
  /@(?:\w+\.)*(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|RunWith|Suite)\b|\b(?:extends\s+(?:TestCase|Specification)\b|class\s+\w+\s*:\s*\w+Spec\s*\()/u;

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
  /** Without comments and profiles, because a profile counts only when somebody asks for it. */
  readonly text: string;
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
  const found: Pom[] = [];
  let file = posix.join(module, 'pom.xml');
  let expected: string | undefined;
  while (paths.includes(file) && !found.some((pom) => pom.file === file)) {
    const text = without((read(file) ?? '').replace(/<!--[\s\S]*?-->/gu, ''), 'profiles');
    // Maven takes the file only when it is the parent that was named.
    const name = valueOf(
      without(text, 'parent').split('</artifactId>')[0] + '</artifactId>',
      'artifactId',
    );
    if (expected !== undefined && name !== expected) break;
    found.push({ file, text });
    const parent = blocks(text, 'parent')[0];
    if (parent === undefined || /<relativePath\s*\/>/u.test(parent)) break;
    const place = valueOf(parent, 'relativePath') ?? '../pom.xml';
    if (place === '') break;
    expected = valueOf(parent, 'artifactId');
    file = posix.join(posix.dirname(file), place, place.endsWith('.xml') ? '' : 'pom.xml');
  }
  return found;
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

function profileActivationOf(profileBlock: string): 'default' | 'unknown' | 'manual' {
  const activations = blocks(profileBlock, 'activation');
  if (activations.length === 0) return 'manual';
  let hasDefault = false;
  let hasCondition = false;
  for (const activation of activations) {
    if (/<(?:jdk|os|property|file)\b/iu.test(activation)) hasCondition = true;
    if (valueOf(activation, 'activeByDefault')?.toLowerCase() === 'true') hasDefault = true;
  }
  if (hasCondition) return 'unknown';
  return hasDefault ? 'default' : 'manual';
}

function reachableMavenModules(project: PresetProject): {
  readonly active: ReadonlySet<string> | null;
  readonly profileModules: ReadonlyMap<string, ProfileModuleInfo>;
} {
  if (!project.paths.includes('pom.xml')) return { active: null, profileModules: new Map() };
  const rawRoot = (project.read('pom.xml') ?? '').replace(/<!--[\s\S]*?-->/gu, '');
  const rootNoProfiles = without(rawRoot, 'profiles');
  const rootModules = declaredModulesIn(rootNoProfiles);
  const profileModules = new Map<string, ProfileModuleInfo>();
  const defaultProfileRoots: string[] = [];
  const walkProfile = (baseFolder: string, profileBlock: string) => {
    const activation = profileActivationOf(profileBlock);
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
  if (rootModules.length === 0 && defaultProfileRoots.length === 0)
    return { active: null, profileModules };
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
  return { active, profileModules };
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

export interface MavenAnalysis {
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
  const { active, profileModules } = reachableMavenModules(project);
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

  for (const folder of pomFolders) {
    const poms = lineage(project, folder);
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
  let coveredUnitTestFiles = 0;
  let runs = false;

  for (const [folder, files] of moduleFiles) {
    const poms = lineage(project, folder);
    const customDir = customDirByModule.get(folder);
    const isUnitInModule = (path: string) => {
      if (customDir !== undefined) {
        const prefix = folder === '.' ? `${customDir}/` : `${folder}/${customDir}/`;
        if (!path.startsWith(prefix)) return false;
        return tychoTestFile.test(path) || (path.endsWith('.kt') && isTest(project, path));
      }
      return isSurefireTestFile(path);
    };

    const unitFiles = files.filter((path) => !failsafeName.test(path) && isUnitInModule(path));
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
          notRun.push({
            folder,
            file: 'pom.xml',
            reason: 'does not include this module',
          });
        }
      }
      continue;
    }

    const reasons = {
      surefire: switchedOff(poms, 'surefire'),
      failsafe: switchedOff(poms, 'failsafe'),
    };
    if (reasons.surefire === null && unitFiles.length > 0) {
      runs = true;
      coveredModules.add(folder);
      coveredUnitTestFiles += unitFiles.length;
      if (customDir !== undefined) {
        const prefix = folder === '.' ? `${customDir}/` : `${folder}/${customDir}/`;
        if (unitFiles.some((path) => path.startsWith(prefix))) customTestDirs.add(customDir);
        if (unitFiles.some((path) => path.startsWith(prefix) && path.endsWith('.kt')))
          customKotlinDirs.add(customDir);
      }
    }
    if (reasons.surefire === null && reasons.failsafe === null) continue;
    const declared = poms.some(({ text }) =>
      text.includes(`<artifactId>${PLUGINS.failsafe}</artifactId>`),
    );
    for (const path of files) {
      const named = failsafeName.test(path);
      const unit = !named && isUnitInModule(path);
      if (!unit && !named && !isTest(project, path)) continue;
      const plugin = !unit && (named || declared) ? 'failsafe' : 'surefire';
      const reason = reasons[plugin];
      if (reason !== null) notRun.push({ folder, ...reason });
      else if (unit || declared) runs = true;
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
    runs,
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
  /^(?:(.*?)\/)?src\/([^/]*[tT]est[^/]*)\/(?:java|kotlin|groovy)\/.*\.(?:java|kt|groovy)$/u;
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
