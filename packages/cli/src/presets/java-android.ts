// Android and Kotlin Multiplatform unit tests for Gradle projects (`docs/technologies/java.md`).
// Build files and version catalogs are read as text and never evaluated, so ambiguous build
// variants or opaque target setups refuse with the choices and a ready command line to copy.
import { posix } from 'node:path';
import type { ReportPlace } from '@temrax/schema/config';
import { inspectGradleSettings } from './java-gradle-settings.ts';
import { gradleNotRunAnalysis } from './java-not-run.ts';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

const gradleScript = /\.gradle(?:\.kts)?$/u;
const buildFile = /^(?:(.*)\/)?build\.gradle(?:\.kts)?$/u;
const settingsFile = /^settings\.gradle(?:\.kts)?$/u;
const versionCatalog = /^gradle\/([^/]+)\.versions\.toml$/u;
const androidManifest = /^(?:(.*?)\/)?src\/[^/]+\/AndroidManifest\.xml$/u;
const kmpTestFolder = /(?:^|\/)src\/(?:commonTest|jvmTest|androidUnitTest|androidHostTest)\//u;
const testSource =
  /^(?:(.*?)\/)?src\/([^/]*[tT]est[^/]*)\/(?:java|kotlin|groovy)\/.*\.(?:java|kt|groovy)$/u;
const anySource = /^(?:(.*?)\/)?src\/([^/]+)\/(?:java|kotlin|groovy)\/.*\.(?:java|kt|groovy)$/u;

const ANDROID_PLUGINS = new Set([
  'com.android.application',
  'com.android.library',
  'com.android.dynamic-feature',
]);
const ANDROID_TEST_PLUGIN = 'com.android.test';
const ANDROID_KMP_PLUGIN = 'com.android.kotlin.multiplatform.library';
const KMP_PLUGINS = new Set(['org.jetbrains.kotlin.multiplatform', 'kotlin-multiplatform']);

const ANDROID_ENV = ['JAVA_HOME', 'GRADLE_USER_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT'] as const;
const JVM_ENV = ['JAVA_HOME', 'GRADLE_USER_HOME'] as const;

const BUILTIN_BUILD_TYPES = new Set(['debug', 'release', 'all', 'configureEach']);
const DEVICE_TEST_SETS = new Set(['androidTest', 'androidInstrumentedTest', 'androidDeviceTest']);
const DEBUG_UNIT_SETS = ['test', 'testDebug'];
const KMP_HOST_TEST_SETS = new Set(['commonTest', 'jvmTest', 'androidUnitTest', 'androidHostTest']);
const NON_JVM_KMP_TEST_SET =
  /^(?:ios|apple|macos|tvos|watchos|linux|mingw|native|js|wasm|wasmJs|wasmWasi|web|androidNative)\w*Test$/u;

export function isAndroidDebugUnitSource(path: string): boolean {
  const match = testSource.exec(path);
  return match !== null && match[1] === undefined && DEBUG_UNIT_SETS.includes(match[2]!);
}

const isModuleFolder = (folder: string) => !/(?:^|\/)src(?:\/|$)/u.test(folder);
const capitalize = (word: string) => (word ? word[0]!.toUpperCase() + word.slice(1) : word);
const gradleProjectPath = (folder: string) =>
  folder === '.' ? '' : `:${folder.split('/').join(':')}`;
const VALID_EXCLUSION_FOLDER =
  /^(?=.{1,511}$)(?:\.|(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+(?:\/(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+)*)$/u;
const MAX_REPORT_MODULES = 64;

/** Strips line and block comments so commented plugins or flavors never count. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*(?:\/\/|#).*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

interface CatalogPlugins {
  readonly aliases: ReadonlyMap<string, string>;
  readonly keys: ReadonlyMap<string, string>;
}

/** Parses `[plugins]` from `gradle/*.versions.toml` into accessor aliases and raw plugin keys. */
function readCatalogPlugins({ paths, read }: PresetProject): CatalogPlugins {
  const aliases = new Map<string, string>();
  const keys = new Map<string, string>();
  for (const path of paths) {
    const match = versionCatalog.exec(path);
    if (!match) continue;
    const catalog = match[1]!;
    let inPlugins = false;
    for (const raw of (read(path) ?? '').split('\n')) {
      const line = raw.replace(/#.*$/u, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inPlugins = line === '[plugins]';
        continue;
      }
      if (!inPlugins) continue;
      const entry = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u.exec(line);
      if (!entry) continue;
      const rawKey = entry[1]!;
      const key = rawKey.replace(/[-_]/gu, '.');
      const rhs = entry[2]!.trim();
      const id =
        /\bid\s*=\s*["']([^"']+)["']/u.exec(rhs)?.[1] ??
        /^["']([^"':]+):[^"']+["']$/u.exec(rhs)?.[1];
      if (id) {
        aliases.set(`${catalog}.plugins.${key}`, id);
        if (!keys.has(rawKey)) keys.set(rawKey, id);
      }
    }
  }
  return { aliases, keys };
}

const isSpecialPlugin = (id: string) =>
  ANDROID_PLUGINS.has(id) ||
  id === ANDROID_TEST_PLUGIN ||
  id === ANDROID_KMP_PLUGIN ||
  KMP_PLUGINS.has(id);

/** Literal and catalog-resolved plugin IDs actively applied in one Gradle script. */
function appliedPlugins(text: string, aliases: ReadonlyMap<string, string>): ReadonlySet<string> {
  const plugins = new Set<string>();
  for (const line of stripComments(text).split('\n')) {
    if (/\bapply\s*\(\s*false\s*\)|\bapply\s+false\b/u.test(line)) continue;
    for (const match of line.matchAll(/\bid\s*\(?\s*["']([^"']+)["']/gu)) plugins.add(match[1]!);
    for (const match of line.matchAll(/\bapply\s*\(?\s*plugin\s*[:=]\s*["']([^"']+)["']/gu))
      plugins.add(match[1]!);
    if (/\bkotlin\s*\(\s*["']multiplatform["']\s*\)/u.test(line))
      plugins.add('org.jetbrains.kotlin.multiplatform');
    for (const match of line.matchAll(/\balias\s*\(?\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)/gu)) {
      const resolved = aliases.get(match[1]!);
      if (resolved) plugins.add(resolved);
    }
  }
  return plugins;
}

interface AuxiliaryBuilds {
  readonly folders: readonly string[];
  readonly dynamicIncludeBuild: { readonly file: string; readonly expr: string } | null;
}

const includeBuildCall =
  /(?:^|[{;\n])\s*(?:(?:settings|pluginManagement)\s*\.\s*)?includeBuild(?:\s*\(\s*(file\s*\([^)]*\)|[^),]+?)\s*[),]|[ \t]+([^\n;{},]+))/gmu;

/** Directories included as separate builds (`build-logic`, `buildSrc`), not app modules. */
function inspectAuxiliaryBuilds(project: PresetProject): AuxiliaryBuilds {
  const folders = new Set<string>();
  let dynamicIncludeBuild: { readonly file: string; readonly expr: string } | null = null;
  if (project.paths.some((path) => path.startsWith('buildSrc/'))) folders.add('buildSrc');
  for (const path of project.paths) {
    if (!settingsFile.test(path)) continue;
    const text = stripComments(project.read(path) ?? '');
    for (const match of text.matchAll(includeBuildCall)) {
      const expr = (match[1] ?? match[2] ?? '').trim();
      if (!expr || expr.startsWith('=') || expr.startsWith(':')) continue;
      const literal = /^(?:file\s*\(\s*(["'])([^"'$]+)\1\s*\)|(["'])([^"'$]+)\3)$/u.exec(expr);
      if (!literal) {
        dynamicIncludeBuild ??= { file: path, expr };
        continue;
      }
      const rawPath = (literal[2] ?? literal[4]!).trim().replaceAll('\\', '/');
      const normalized = posix.normalize(rawPath).replace(/\/+$/u, '');
      if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
        continue;
      if (normalized.startsWith('/')) continue;
      folders.add(normalized);
    }
  }
  return { folders: [...folders].sort(), dynamicIncludeBuild };
}

function auxiliaryBuilds(project: PresetProject): readonly string[] {
  return inspectAuxiliaryBuilds(project).folders;
}

const insideAny = (path: string, folders: readonly string[]) =>
  folders.some((folder) => path === folder || path.startsWith(`${folder}/`));

/** Extracts brace-delimited bodies following a named DSL block such as `buildTypes { ... }`. */
function blockBodies(text: string, name: string): readonly string[] {
  const bodies: string[] = [];
  const pattern = new RegExp(`\\b${name}\\s*\\{`, 'gu');
  for (const match of text.matchAll(pattern)) {
    let depth = 1;
    let index = match.index! + match[0].length;
    const start = index;
    while (index < text.length && depth > 0) {
      if (text[index] === '{') depth += 1;
      else if (text[index] === '}') depth -= 1;
      index += 1;
    }
    if (depth === 0) bodies.push(text.slice(start, index - 1));
  }
  return bodies;
}

/** Reads named entries declared inside a DSL block (Kotlin `create("x")` or Groovy `x {`). */
function blockEntryNames(
  text: string,
  blockName: string,
  ignored: ReadonlySet<string>,
): readonly string[] {
  const names = new Set<string>();
  for (const body of blockBodies(text, blockName)) {
    for (const match of body.matchAll(
      /\b(?:create|register|maybeCreate|named|getByName)\s*\(\s*["']([A-Za-z0-9_]+)["']\s*\)/gu,
    ))
      if (!ignored.has(match[1]!)) names.add(match[1]!);
    let depth = 0;
    for (const line of body.split(/[\n;]/u)) {
      if (depth === 0) {
        const direct = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*\{/u.exec(line);
        if (direct && !ignored.has(direct[1]!)) names.add(direct[1]!);
      }
      for (const ch of line) {
        if (ch === '{') depth += 1;
        else if (ch === '}') depth = Math.max(0, depth - 1);
      }
    }
  }
  return [...names].sort();
}

const FLAVOR_IGNORED = new Set(['all', 'configureEach']);

interface BinaryConvention {
  readonly text: string;
  readonly plugins: ReadonlySet<string>;
}

/** Extracts top-level `{ ... }` registration bodies inside a `gradlePlugin { plugins { ... } }` block. */
function pluginRegistrationBodies(pluginsBody: string): readonly string[] {
  const bodies: string[] = [];
  let index = 0;
  while (index < pluginsBody.length) {
    const open = pluginsBody.indexOf('{', index);
    if (open < 0) break;
    let depth = 1;
    let pos = open + 1;
    while (pos < pluginsBody.length && depth > 0) {
      if (pluginsBody[pos] === '{') depth += 1;
      else if (pluginsBody[pos] === '}') depth -= 1;
      pos += 1;
    }
    if (depth !== 0) break;
    bodies.push(pluginsBody.slice(open + 1, pos - 1));
    index = pos;
  }
  return bodies;
}

/** Extracts balanced `(...)` argument text starting at the `(` index, or `null` if unbalanced. */
function balancedParens(text: string, openIndex: number): string | null {
  let depth = 1;
  let pos = openIndex + 1;
  while (pos < text.length && depth > 0) {
    const ch = text[pos]!;
    if (ch === '"' || ch === "'") {
      pos += 1;
      while (pos < text.length && text[pos] !== ch) {
        if (text[pos] === '\\') pos += 1;
        pos += 1;
      }
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
    }
    pos += 1;
  }
  return depth === 0 ? text.slice(openIndex + 1, pos - 1) : null;
}

/** Extracts plugin IDs applied inside a binary Kotlin/Java/Groovy `Plugin<Project>` class. */
function appliedBinaryPlugins(
  strippedSource: string,
  catalog: CatalogPlugins,
): ReadonlySet<string> {
  const plugins = new Set(appliedPlugins(strippedSource, catalog.aliases));
  for (const call of strippedSource.matchAll(/\b(?:apply|applyPlugins?)\s*\(/gu)) {
    const args = balancedParens(strippedSource, call.index! + call[0].length - 1);
    if (args === null) continue;
    for (const lit of args.matchAll(/["']([^"']+)["']/gu)) {
      const value = lit[1]!;
      const resolved = catalog.keys.get(value);
      if (resolved) plugins.add(resolved);
      else if (value.includes('.')) plugins.add(value);
    }
    for (const ref of args.matchAll(/\b([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\b/gu)) {
      const accessor = ref[1]!.replace(/(?:\.(?:asProvider|get|pluginId))+$/u, '');
      const resolved = catalog.aliases.get(accessor);
      if (resolved) plugins.add(resolved);
    }
  }
  return plugins;
}

function findConventionSource(
  project: PresetProject,
  aux: readonly string[],
  buildDir: string,
  implClass: string,
): string | null {
  const relPath = implClass.replace(/\./gu, '/');
  const simpleName = implClass.split('.').at(-1)!;
  const suffixes = [`/${relPath}.kt`, `/${relPath}.java`, `/${relPath}.groovy`];
  const auxSources = project.paths.filter(
    (path) => insideAny(path, aux) && /\.(?:kt|java|groovy)$/u.test(path),
  );
  const localPrefix = buildDir === '.' ? '' : `${buildDir}/`;
  const byPath =
    auxSources.find(
      (path) => path.startsWith(localPrefix) && suffixes.some((suffix) => path.endsWith(suffix)),
    ) ?? auxSources.find((path) => suffixes.some((suffix) => path.endsWith(suffix)));
  if (byPath) return byPath;
  const classDecl = new RegExp(
    `\\bclass\\s+${simpleName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\b`,
    'u',
  );
  return (
    auxSources.find(
      (path) =>
        path.startsWith(localPrefix) && classDecl.test(stripComments(project.read(path) ?? '')),
    ) ??
    auxSources.find((path) => classDecl.test(stripComments(project.read(path) ?? ''))) ??
    null
  );
}

/** Resolves `gradlePlugin { plugins { ... } }` binary convention plugins inside `buildSrc` / `includeBuild`. */
function binaryConventionPlugins(
  project: PresetProject,
  aux: readonly string[],
  catalog: CatalogPlugins,
): ReadonlyMap<string, BinaryConvention> {
  const resolved = new Map<string, BinaryConvention>();
  if (aux.length === 0) return resolved;
  for (const path of project.paths) {
    if (!insideAny(path, aux) || !buildFile.test(path)) continue;
    const text = stripComments(project.read(path) ?? '');
    if (!/\bgradlePlugin\b/u.test(text)) continue;
    const buildDir = posix.dirname(path);
    for (const gpBody of blockBodies(text, 'gradlePlugin')) {
      for (const pluginsBody of blockBodies(gpBody, 'plugins')) {
        for (const regBody of pluginRegistrationBodies(pluginsBody)) {
          const literalId = /\bid\s*(?:=|\s)\s*["']([^"']+)["']/u.exec(regBody)?.[1];
          let id = literalId;
          if (!id) {
            const aliasRef = /\bid\s*=\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)/u.exec(regBody)?.[1];
            if (aliasRef) {
              const trimmed = aliasRef.replace(/(?:\.(?:asProvider|get|pluginId))+$/u, '');
              id = catalog.aliases.get(trimmed);
            }
          }
          const implClass = /\bimplementationClass\s*(?:=|\s)\s*["']([^"']+)["']/u.exec(
            regBody,
          )?.[1];
          if (!id || !implClass) continue;
          const sourcePath = findConventionSource(project, aux, buildDir, implClass);
          if (!sourcePath) continue;
          const strippedSource = stripComments(project.read(sourcePath) ?? '');
          resolved.set(id, {
            text: strippedSource,
            plugins: appliedBinaryPlugins(strippedSource, catalog),
          });
        }
      }
    }
  }
  return resolved;
}

/** True if the project applies an Android or Kotlin Multiplatform plugin or uses its layout. */
export function isAndroidOrMultiplatform(project: PresetProject): boolean {
  const catalog = readCatalogPlugins(project);
  for (const path of project.paths) {
    if (androidManifest.test(path) && isModuleFolder(androidManifest.exec(path)![1] ?? '.'))
      return true;
    if (kmpTestFolder.test(path)) return true;
    if (!gradleScript.test(path)) continue;
    const plugins = appliedPlugins(project.read(path) ?? '', catalog.aliases);
    if ([...plugins].some(isSpecialPlugin)) return true;
  }
  const aux = auxiliaryBuilds(project);
  if (
    [...binaryConventionPlugins(project, aux, catalog).values()].some(({ plugins }) =>
      [...plugins].some(isSpecialPlugin),
    )
  ) {
    return true;
  }
  return project.paths.some(
    (path) =>
      insideAny(path, aux) &&
      /\.(?:kt|groovy)$/u.test(path) &&
      /["'](?:com\.android\.(?:application|library|test|dynamic-feature|kotlin\.multiplatform\.library)|org\.jetbrains\.kotlin\.multiplatform|kotlin-multiplatform)["']/u.test(
        stripComments(project.read(path) ?? ''),
      ),
  );
}

export interface GradleBase {
  readonly tool: string;
  readonly wrapper?: readonly string[];
  readonly baseArgs: readonly string[];
}

interface ModuleInfo {
  readonly folder: string;
  readonly file: string;
  readonly text: string;
  readonly plugins: ReadonlySet<string>;
  readonly androidAppOrLib: boolean;
  readonly androidTestOnly: boolean;
  readonly androidKmpLib: boolean;
  readonly kmp: boolean;
  readonly testSets: ReadonlySet<string>;
  readonly hasAnySource: boolean;
}

function setupLine(
  base: GradleBase,
  task: string,
  reports: string,
  environment: readonly string[],
): string {
  const command = [base.tool, ...base.baseArgs, task].join(' ');
  const envFlags = environment.map((name) => ` --test-environment ${name}`).join('');
  return `temrax init --test-command "${command}" --test-reports "${reports}"${envFlags}`;
}

const kmpJvmTargetName = (text: string): string | null => {
  const named = /\bjvm\s*\(\s*["']([A-Za-z0-9_]+)["']\s*\)/u.exec(text);
  if (named) return named[1]!;
  return /\bjvm\s*(?:\(\s*\)|\{)/u.test(text) ? 'jvm' : null;
};

const hasKmpAndroidHostTest = (text: string) => /\bwithHostTest(?:Builder)?\b/u.test(text);
const hasLegacyKmpAndroid = (text: string, plugins: ReadonlySet<string>) =>
  (/\bandroidTarget\s*(?:\(|\{)/u.test(text) || /\bandroid\s*\{/u.test(text)) &&
  plugins.has('com.android.library');

const distinctNotRun = (entries: readonly NotRun[]) => [
  ...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values(),
];

/** Collects per-module Gradle metadata outside `buildSrc` and `includeBuild` directories. */
function collectModules(
  project: PresetProject,
  ownPaths: readonly string[],
  aux: readonly string[],
  catalog: CatalogPlugins,
): {
  readonly modules: readonly ModuleInfo[];
  readonly rootText: string;
  readonly hasManifest: boolean;
} {
  const conventionScripts = new Map<string, string>();
  for (const path of project.paths) {
    if (!insideAny(path, aux)) continue;
    const match = /(?:^|\/)([A-Za-z0-9_.-]+)\.gradle(?:\.kts)?$/u.exec(path);
    if (!match) continue;
    const id = match[1]!;
    if (id === 'build' || id === 'settings') continue;
    conventionScripts.set(id, stripComments(project.read(path) ?? ''));
  }
  const binaryConventions = binaryConventionPlugins(project, aux, catalog);

  const moduleTestSets = new Map<string, Set<string>>();
  const moduleAnySource = new Set<string>();
  const moduleHasManifest = new Set<string>();
  for (const path of ownPaths) {
    const manifest = androidManifest.exec(path);
    if (manifest && isModuleFolder(manifest[1] ?? '.')) moduleHasManifest.add(manifest[1] ?? '.');
    const src = anySource.exec(path);
    if (src && isModuleFolder(src[1] ?? '.')) moduleAnySource.add(src[1] ?? '.');
    const match = testSource.exec(path);
    if (!match) continue;
    const folder = match[1] ?? '.';
    const set = match[2]!;
    if (!isModuleFolder(folder) || set === 'testFixtures') continue;
    const sets = moduleTestSets.get(folder) ?? new Set<string>();
    sets.add(set);
    moduleTestSets.set(folder, sets);
  }

  const buildByFolder = new Map<string, string>();
  for (const path of ownPaths) {
    const match = buildFile.exec(path);
    if (!match) continue;
    const folder = match[1] ?? '.';
    if (isModuleFolder(folder)) buildByFolder.set(folder, path);
  }
  const fallbackFile =
    buildByFolder.get('.') ?? ownPaths.find((path) => settingsFile.test(path)) ?? ownPaths[0] ?? '';
  const rootText = buildByFolder.has('.')
    ? stripComments(project.read(buildByFolder.get('.')!) ?? '')
    : '';

  const allFolders = new Set<string>([
    ...buildByFolder.keys(),
    ...moduleTestSets.keys(),
    ...moduleHasManifest,
  ]);
  const modules: ModuleInfo[] = [];
  for (const folder of [...allFolders].sort()) {
    const file = buildByFolder.get(folder) ?? fallbackFile;
    let text = buildByFolder.has(folder) ? stripComments(project.read(file) ?? '') : '';
    const plugins = new Set(appliedPlugins(text, catalog.aliases));
    const seenConventions = new Set<string>();
    for (const id of plugins) {
      if (seenConventions.has(id)) continue;
      const convention = conventionScripts.get(id);
      if (convention) {
        seenConventions.add(id);
        text += `\n${convention}`;
        for (const nested of appliedPlugins(convention, catalog.aliases)) plugins.add(nested);
        continue;
      }
      const binary = binaryConventions.get(id);
      if (binary) {
        seenConventions.add(id);
        text += `\n${binary.text}`;
        for (const nested of binary.plugins) plugins.add(nested);
      }
    }
    const sets = moduleTestSets.get(folder) ?? new Set<string>();
    const androidTestOnly = plugins.has(ANDROID_TEST_PLUGIN);
    const androidKmpLib = plugins.has(ANDROID_KMP_PLUGIN);
    const kmp =
      [...plugins].some((id) => KMP_PLUGINS.has(id)) ||
      androidKmpLib ||
      [...sets].some((set) => KMP_HOST_TEST_SETS.has(set));
    const androidAppOrLib =
      !androidTestOnly &&
      !androidKmpLib &&
      ([...plugins].some((id) => ANDROID_PLUGINS.has(id)) ||
        (moduleHasManifest.has(folder) && !kmp));
    modules.push({
      folder,
      file,
      text,
      plugins,
      androidAppOrLib,
      androidTestOnly,
      androidKmpLib,
      kmp,
      testSets: sets,
      hasAnySource: moduleAnySource.has(folder),
    });
  }
  return { modules, rootText, hasManifest: moduleHasManifest.size > 0 };
}

const isAndroidVariantTestSet = (set: string) =>
  set === 'test' || (!DEVICE_TEST_SETS.has(set) && /^test[A-Z]/u.test(set));

interface VariantAnalysis {
  readonly refusal: string | null;
  readonly flavoredAllVariantsModules: ReadonlySet<string>;
}

/**
 * Inspects Android product flavors and custom build types ONLY for Android modules that actually
 * hold unit tests. When flavored modules hold unit tests only in `src/test` (no variant-specific
 * `src/test<Variant>` folders), runs `test` instead of refusing.
 */
function analyzeVariants(
  project: PresetProject,
  aux: readonly string[],
  modules: readonly ModuleInfo[],
  rootText: string,
  base: GradleBase,
  environment: readonly string[],
): VariantAnalysis {
  const androidTested = modules.filter(
    (mod) =>
      (mod.androidAppOrLib && !mod.kmp && [...mod.testSets].some(isAndroidVariantTestSet)) ||
      (mod.kmp &&
        hasLegacyKmpAndroid(`${mod.text}\n${rootText}`, mod.plugins) &&
        (mod.testSets.has('commonTest') || mod.testSets.has('androidUnitTest'))),
  );
  if (androidTested.length === 0) return { refusal: null, flavoredAllVariantsModules: new Set() };

  const sharedTexts: string[] = [];
  if (/\b(?:subprojects|allprojects)\s*\{/u.test(rootText)) sharedTexts.push(rootText);
  for (const path of project.paths) {
    if (insideAny(path, aux) && /\.(?:kt|groovy)$/u.test(path)) {
      sharedTexts.push(stripComments(project.read(path) ?? ''));
    }
  }
  const applyFromCall = /\bapply\s*(?:\(\s*from\s*[:=]\s*([^),\n]+)|\s+from\s*:\s*([^\n;,]+))/gu;
  const resolveAppliedScript = (ownerFolder: string, rawExpr: string): string | null => {
    const trimmed = rawExpr.trim();
    const fileCall = /^(?:(rootProject|project)\.)?file\s*\(\s*["']([^"']+)["']\s*\)$/u.exec(
      trimmed,
    );
    const plainQuoted = /^["']([^"']+)["']$/u.exec(trimmed);
    const quoted = fileCall?.[2] ?? plainQuoted?.[1] ?? null;
    if (quoted === null) return null;
    let rel = quoted.trim();
    let baseFolder = fileCall?.[1] === 'rootProject' ? '.' : ownerFolder;
    const rootVar =
      /^(?:\$rootDir|\$\{rootDir\}|\$project\.rootDir|\$\{project\.rootDir\}|\$rootProject\.rootDir|\$\{rootProject\.rootDir\}|\$rootProject\.projectDir|\$\{rootProject\.projectDir\})\/(.+)$/u.exec(
        rel,
      );
    if (rootVar) {
      rel = rootVar[1]!;
      baseFolder = '.';
    } else if (
      /^(?:\$\{?projectDir\}?|\$project\.projectDir|\$\{project\.projectDir\})\/(.+)$/u.test(rel)
    ) {
      rel = rel.replace(
        /^(?:\$\{?projectDir\}?|\$project\.projectDir|\$\{project\.projectDir\})\//u,
        '',
      );
    } else if (rel.includes('$')) {
      return null;
    }
    const candidate = posix.normalize(posix.join(baseFolder, rel));
    if (project.paths.includes(candidate)) return candidate;
    const fromRoot = posix.normalize(rel);
    if (project.paths.includes(fromRoot)) return fromRoot;
    return null;
  };

  const rootFile = project.paths.includes('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
  const applyQueue: { readonly file: string; readonly folder: string; readonly text: string }[] = [
    ...androidTested.map((mod) => ({ file: mod.file, folder: mod.folder, text: mod.text })),
    ...(rootText ? [{ file: rootFile, folder: '.', text: rootText }] : []),
  ];
  const visitedApplied = new Set<string>();
  const unreadableApplyRefusal = (what: string) =>
    `This Android project applies an external Gradle script (${what}) that Temrax cannot read to its end, so Temrax cannot verify its unit test variants from reading alone. ` +
    `Run \`${setupLine(base, 'testDebugUnitTest', '**/build/test-results/testDebugUnitTest/TEST-*.xml', environment)}\` ` +
    'with the variant task that counts (or `test` for all variants). ' +
    'For a folder below the repository root add --test-folder with its name.';

  while (applyQueue.length > 0) {
    const owner = applyQueue.shift()!;
    for (const match of owner.text.matchAll(applyFromCall)) {
      const expr = (match[1] ?? match[2] ?? '').trim();
      const target = resolveAppliedScript(owner.folder, expr);
      if (target === null) {
        return {
          refusal: unreadableApplyRefusal(`${expr} in "${owner.file}"`),
          flavoredAllVariantsModules: new Set(),
        };
      }
      if (visitedApplied.has(target)) continue;
      if (visitedApplied.size >= 16) {
        return {
          refusal: unreadableApplyRefusal(`"${target}" via "${owner.file}"`),
          flavoredAllVariantsModules: new Set(),
        };
      }
      visitedApplied.add(target);
      const rawScript = project.read(target);
      if (rawScript === null) {
        return {
          refusal: unreadableApplyRefusal(`"${target}" via "${owner.file}"`),
          flavoredAllVariantsModules: new Set(),
        };
      }
      const scriptText = stripComments(rawScript);
      if (/\b(?:productFlavors|flavorDimensions|buildTypes)\b/u.test(scriptText)) {
        sharedTexts.push(scriptText);
      }
      applyQueue.push({ file: target, folder: posix.dirname(target), text: scriptText });
    }
  }

  const flavoredAllVariantsModules = new Set<string>();
  const blockingReasons: string[] = [];
  const blockingChoices: string[] = [];
  const blockingFlavors = new Set<string>();
  const blockingCustomTypes = new Set<string>();
  const blockingVariantTestSets = new Set<string>();
  let hasBlockingFlavors = false;

  for (const mod of androidTested) {
    const texts = [mod.text, ...sharedTexts];
    const hasFlavors = texts.some((text) => /\b(?:productFlavors|flavorDimensions)\b/u.test(text));
    const flavors = [
      ...new Set(texts.flatMap((text) => blockEntryNames(text, 'productFlavors', FLAVOR_IGNORED))),
    ];
    const customTypes = [
      ...new Set(texts.flatMap((text) => blockEntryNames(text, 'buildTypes', BUILTIN_BUILD_TYPES))),
    ];
    const variantSets = [...mod.testSets].filter(
      (set) => set !== 'test' && !DEVICE_TEST_SETS.has(set) && /^test[A-Z]/u.test(set),
    );
    const nonDebugVariantSets = variantSets.filter((set) => set !== 'testDebug');

    if (!hasFlavors && customTypes.length === 0 && nonDebugVariantSets.length === 0) continue;

    // A flavored Android app/lib without custom build types and with unit tests ONLY in shared
    // `src/test` runs `test` cleanly. Custom build types stay refused so setup does not run
    // release/benchmark/signing variants unasked.
    const onlySharedTest =
      mod.androidAppOrLib &&
      !mod.kmp &&
      customTypes.length === 0 &&
      mod.testSets.has('test') &&
      variantSets.length === 0;
    if (onlySharedTest) {
      flavoredAllVariantsModules.add(mod.folder);
      continue;
    }

    if (hasFlavors) {
      hasBlockingFlavors = true;
      for (const name of flavors) blockingFlavors.add(name);
    }
    for (const name of customTypes) blockingCustomTypes.add(name);
    for (const set of nonDebugVariantSets) blockingVariantTestSets.add(set);
  }

  if (!hasBlockingFlavors && blockingCustomTypes.size === 0 && blockingVariantTestSets.size === 0) {
    return { refusal: null, flavoredAllVariantsModules };
  }

  const sortedFlavors = [...blockingFlavors].sort();
  const sortedTypes = [...blockingCustomTypes].sort();
  const sortedVariantSets = [...blockingVariantTestSets].sort();

  if (hasBlockingFlavors) {
    blockingReasons.push(
      sortedFlavors.length > 0
        ? `product flavors (${sortedFlavors.join(', ')})`
        : 'product flavors',
    );
    blockingChoices.push(
      ...(sortedFlavors.length > 0
        ? sortedFlavors.flatMap((name) => [
            `test${capitalize(name)}DebugUnitTest`,
            `test${capitalize(name)}ReleaseUnitTest`,
          ])
        : ['test<Flavor>DebugUnitTest', 'test<Flavor>ReleaseUnitTest']),
    );
  }
  if (sortedTypes.length > 0) {
    blockingReasons.push(`custom build types (${sortedTypes.join(', ')})`);
    blockingChoices.push(
      'testDebugUnitTest',
      'testReleaseUnitTest',
      ...sortedTypes.map((name) => `test${capitalize(name)}UnitTest`),
    );
  }
  if (sortedVariantSets.length > 0) {
    blockingReasons.push(`variant test folders (${sortedVariantSets.join(', ')})`);
    if (blockingChoices.length === 0)
      blockingChoices.push(
        'testDebugUnitTest',
        ...sortedVariantSets.map((set) => `test${set.slice('test'.length)}UnitTest`),
      );
  }
  const distinctChoices = [...new Set([...blockingChoices, 'test'])];
  const exampleTask =
    distinctChoices[0] === 'test<Flavor>DebugUnitTest' ? 'test' : distinctChoices[0]!;
  const exampleReports =
    exampleTask === 'test'
      ? '**/build/test-results/*/TEST-*.xml'
      : `**/build/test-results/${exampleTask}/TEST-*.xml`;
  const refusal =
    `This Android project defines ${blockingReasons.join(' and ')}, so Temrax cannot choose one unit test variant from reading alone. ` +
    `Choices: ${distinctChoices.join(', ')}. ` +
    `Run \`${setupLine(base, exampleTask, exampleReports, environment)}\` ` +
    'with the variant task that counts (or `test` for all variants). ' +
    'For a folder below the repository root add --test-folder with its name. ' +
    'Device tests (connectedAndroidTest) need a device or emulator and are not run.';
  return { refusal, flavoredAllVariantsModules };
}

/** Exclusions for sibling modules that have test files matching `sets` under another task. */
function siblingExclusions(
  modules: readonly ModuleInfo[],
  included: readonly string[],
  sets: readonly string[],
): readonly string[] {
  const includedSet = new Set(included);
  return modules
    .filter((mod) => !includedSet.has(mod.folder) && sets.some((set) => mod.testSets.has(set)))
    .map((mod) => `!${mod.folder}`);
}

export function androidOrMultiplatformCommands(
  project: PresetProject,
  base: GradleBase,
): PresetAnswer {
  const catalog = readCatalogPlugins(project);
  const auxInfo = inspectAuxiliaryBuilds(project);
  const aux = auxInfo.folders;
  const ownPaths = project.paths.filter((path) => !insideAny(path, aux));
  const { modules, rootText, hasManifest } = collectModules(project, ownPaths, aux, catalog);

  const usesAndroid =
    hasManifest ||
    modules.some(
      (mod) =>
        mod.androidAppOrLib ||
        mod.androidTestOnly ||
        mod.androidKmpLib ||
        hasLegacyKmpAndroid(mod.text, mod.plugins),
    );
  const environment = usesAndroid ? ANDROID_ENV : JVM_ENV;

  if (auxInfo.dynamicIncludeBuild !== null) {
    const nestedSettingsDirs = new Set(
      ownPaths
        .filter((path) => /^.+\/settings\.gradle(?:\.kts)?$/u.test(path))
        .map((path) => posix.dirname(path)),
    );
    const settingsSummary = inspectGradleSettings(project);
    const hasUnaccountedTests = ownPaths.some((path) => {
      const match = testSource.exec(path);
      if (!match) return false;
      const folder = match[1] ?? '.';
      const set = match[2]!;
      if (folder === '.' || !isModuleFolder(folder) || set === 'testFixtures') return false;
      for (const nested of nestedSettingsDirs) {
        if (folder === nested || folder.startsWith(`${nested}/`)) return true;
      }
      if (
        settingsSummary !== null &&
        (settingsSummary.unconditionalDirs.has(folder) ||
          settingsSummary.conditionalDirs.has(folder))
      ) {
        return false;
      }
      return true;
    });
    if (hasUnaccountedTests) {
      const { file, expr } = auxInfo.dynamicIncludeBuild;
      return (
        `This Gradle project declares a dynamic includeBuild (${expr} in "${file}") that Temrax cannot resolve from reading alone, ` +
        'so Temrax cannot verify which modules run or which convention plugins apply. ' +
        `Run \`${setupLine(base, 'testDebugUnitTest', '**/build/test-results/testDebugUnitTest/TEST-*.xml', environment)}\` ` +
        'with the test tasks that count. ' +
        'For a folder below the repository root add --test-folder with its name.'
      );
    }
  }

  let flavoredAllVariantsModules: ReadonlySet<string> = new Set();
  if (usesAndroid) {
    const variants = analyzeVariants(project, aux, modules, rootText, base, environment);
    if (variants.refusal !== null) return variants.refusal;
    flavoredAllVariantsModules = variants.flavoredAllVariantsModules;
  }

  const androidUnitModules: string[] = [];
  const androidFlavoredModules: string[] = [];
  const kmpLegacyAndroidModules: string[] = [];
  const kmpHostAndroidModules: string[] = [];
  const jvmTaskModules = new Map<string, string[]>();
  const pureJvmModules: string[] = [];
  const notRun: NotRun[] = [];
  const handledSets = new Set<string>([...DEBUG_UNIT_SETS, ...DEVICE_TEST_SETS]);

  for (const mod of modules) {
    if (mod.androidTestOnly) {
      if (mod.hasAnySource)
        notRun.push({
          folder: mod.folder,
          file: mod.file,
          reason:
            'uses com.android.test (instrumented tests need a device or emulator and are not run)',
        });
      continue;
    }

    for (const set of mod.testSets) {
      if (DEVICE_TEST_SETS.has(set))
        notRun.push({
          folder: mod.folder,
          file: mod.file,
          reason: `has device tests in "src/${set}" (connectedAndroidTest needs a device or emulator and is not run)`,
        });
    }

    if (mod.kmp) {
      const combined = `${mod.text}\n${rootText}`;
      const jvmName = kmpJvmTargetName(combined);
      const jvmTestSet = jvmName !== null ? `${jvmName}Test` : null;
      const hasKmpHostUnitTests =
        [...KMP_HOST_TEST_SETS].some((set) => mod.testSets.has(set)) ||
        (jvmTestSet !== null && mod.testSets.has(jvmTestSet));
      const hasNonJvmTests = [...mod.testSets].some((set) => NON_JVM_KMP_TEST_SET.test(set));
      const hasModernAndroidHost = mod.androidKmpLib && hasKmpAndroidHostTest(combined);
      const hasLegacyAndroid = hasLegacyKmpAndroid(combined, mod.plugins);

      if (hasKmpHostUnitTests) {
        let matched = false;
        if (
          jvmName !== null &&
          (mod.testSets.has('commonTest') ||
            mod.testSets.has('jvmTest') ||
            mod.testSets.has(jvmTestSet!))
        ) {
          const task = jvmTestSet!;
          const list = jvmTaskModules.get(task) ?? [];
          list.push(mod.folder);
          jvmTaskModules.set(task, list);
          handledSets.add('commonTest');
          handledSets.add(task);
          matched = true;
        }
        if (
          hasModernAndroidHost &&
          (mod.testSets.has('commonTest') || mod.testSets.has('androidHostTest'))
        ) {
          kmpHostAndroidModules.push(mod.folder);
          handledSets.add('commonTest');
          handledSets.add('androidHostTest');
          matched = true;
        }
        if (
          hasLegacyAndroid &&
          (mod.testSets.has('commonTest') || mod.testSets.has('androidUnitTest'))
        ) {
          kmpLegacyAndroidModules.push(mod.folder);
          handledSets.add('commonTest');
          handledSets.add('androidUnitTest');
          matched = true;
        }
        if (!matched)
          return (
            `This Kotlin Multiplatform module ("${mod.folder}") has tests in src/, but Temrax cannot determine its unit test task from reading "${mod.file}". ` +
            'Choices: jvmTest, allTests, testDebugUnitTest, testAndroidHostTest. ' +
            `For JVM tests run \`${setupLine(base, 'jvmTest', '**/build/test-results/jvmTest/TEST-*.xml', environment)}\`, ` +
            `for all host targets run \`${setupLine(base, 'allTests', '**/build/test-results/*/TEST-*.xml', environment)}\`.`
          );
      } else if (hasNonJvmTests) {
        return (
          `This Kotlin Multiplatform module ("${mod.folder}") has only non-JVM platform tests, so Temrax cannot pick a host-independent unit test task from reading "${mod.file}". ` +
          'Choices: allTests or a target-specific test task (such as linuxX64Test or iosSimulatorArm64Test on macOS). ' +
          `Run \`${setupLine(base, 'allTests', '**/build/test-results/*/TEST-*.xml', environment)}\`.`
        );
      }

      for (const set of mod.testSets) {
        if (NON_JVM_KMP_TEST_SET.test(set)) {
          handledSets.add(set);
          notRun.push({
            folder: mod.folder,
            file: mod.file,
            reason: `has platform tests in "src/${set}" that the unit test command does not run on every host`,
          });
        }
      }
      continue;
    }

    if (mod.androidAppOrLib) {
      if (flavoredAllVariantsModules.has(mod.folder)) {
        androidFlavoredModules.push(mod.folder);
      } else if (DEBUG_UNIT_SETS.some((set) => mod.testSets.has(set))) {
        androidUnitModules.push(mod.folder);
      }
      continue;
    }

    if (mod.testSets.has('test')) pureJvmModules.push(mod.folder);
  }

  const hasCustomProjectDir = ownPaths.some(
    (path) =>
      settingsFile.test(path) && /\.projectDir\s*=/u.test(stripComments(project.read(path) ?? '')),
  );
  if (pureJvmModules.length > 0 && hasCustomProjectDir)
    return (
      'This Gradle project mixes Android or Multiplatform modules with JVM modules and remaps projectDir in settings.gradle, ' +
      'so Temrax cannot derive the Gradle task path for every module from reading alone. ' +
      `Run \`${setupLine(base, 'testDebugUnitTest', '**/build/test-results/*/TEST-*.xml', environment)}\` ` +
      'and add each JVM module test task (such as :module:test).'
    );

  const { notRun: gradleNotRunEntries, unaskedIncludedBuilds: notRunIncludedBuilds } =
    gradleNotRunAnalysis(project, handledSets);
  const allNotRun: NotRun[] = [...distinctNotRun([...notRun, ...gradleNotRunEntries])];
  const auxTestSetsByRoot = new Map<string, Set<string>>();
  for (const path of project.paths) {
    const auxRoot = aux.find((folder) => path === folder || path.startsWith(`${folder}/`));
    if (auxRoot === undefined) continue;
    const match = testSource.exec(path);
    if (!match) continue;
    const folder = match[1] ?? '.';
    const set = match[2]!;
    if (!isModuleFolder(folder) || set === 'testFixtures') continue;
    const sets = auxTestSetsByRoot.get(auxRoot) ?? new Set<string>();
    sets.add(set);
    auxTestSetsByRoot.set(auxRoot, sets);
  }

  let reportModulesRefusal: string | null = null;
  let buildSrcExcluded = false;
  let buildSrcAllowed = false;
  const buildReportModules = (
    patterns: readonly string[],
    included: readonly string[],
    sets: readonly string[],
    allowBuildSrc: boolean,
  ): readonly string[] => {
    const exclusions = [...siblingExclusions(modules, included, sets)];
    for (const [auxRoot, auxSets] of [...auxTestSetsByRoot.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (!sets.some((set) => auxSets.has(set))) continue;
      if (auxRoot === 'buildSrc' && allowBuildSrc) {
        buildSrcAllowed = true;
        continue;
      }
      const shouldExclude =
        auxRoot === 'buildSrc' ? !allowBuildSrc : notRunIncludedBuilds.has(auxRoot);
      if (!shouldExclude) continue;
      if (auxRoot === 'buildSrc') buildSrcExcluded = true;
      const protectsRunningChild = included.some(
        (folder) => folder === auxRoot || folder.startsWith(`${auxRoot}/`),
      );
      if (protectsRunningChild || !VALID_EXCLUSION_FOLDER.test(auxRoot)) {
        reportModulesRefusal ??=
          `This Gradle project has an excluded included build ("${auxRoot}") whose folder cannot be excluded cleanly in report modules. ` +
          `Run \`${setupLine(base, 'testDebugUnitTest', '**/build/test-results/*/TEST-*.xml', environment)}\` ` +
          'with the test tasks that count. ' +
          'For a folder below the repository root add --test-folder with its name.';
        continue;
      }
      const entry = `!${auxRoot}`;
      if (!exclusions.includes(entry)) exclusions.push(entry);
    }
    const result = [...patterns, ...exclusions];
    if (result.length > MAX_REPORT_MODULES) {
      reportModulesRefusal ??=
        `This Gradle project needs ${result.length} report module entries, exceeding the limit of ${MAX_REPORT_MODULES}. ` +
        `Run \`${setupLine(base, 'testDebugUnitTest', '**/build/test-results/*/TEST-*.xml', environment)}\` ` +
        'with the test tasks that count. ' +
        'For a folder below the repository root add --test-folder with its name.';
    }
    return result;
  };

  const tasks: string[] = [];
  const reports: ReportPlace[] = [];

  const debugUnitModules = [...new Set([...androidUnitModules, ...kmpLegacyAndroidModules])];
  if (debugUnitModules.length > 0) {
    tasks.push('testDebugUnitTest');
    const patterns: string[] = [];
    const setsToCheck: string[] = [];
    if (androidUnitModules.length > 0) {
      patterns.push(
        '{module}/src/test/java/**/*.java',
        '{module}/src/test/java/**/*.kt',
        '{module}/src/test/kotlin/**/*.kt',
        '{module}/src/test/groovy/**/*.groovy',
        '{module}/src/testDebug/java/**/*.java',
        '{module}/src/testDebug/java/**/*.kt',
        '{module}/src/testDebug/kotlin/**/*.kt',
      );
      setsToCheck.push(...DEBUG_UNIT_SETS);
    }
    if (kmpLegacyAndroidModules.length > 0) {
      patterns.push('{module}/src/commonTest/**/*.kt', '{module}/src/androidUnitTest/**/*.kt');
      setsToCheck.push('commonTest', 'androidUnitTest');
    }
    reports.push({
      files: '{module}/build/test-results/testDebugUnitTest/TEST-*.xml',
      modules: buildReportModules(patterns, debugUnitModules, setsToCheck, false),
    });
  }

  if (kmpHostAndroidModules.length > 0) {
    tasks.push('testAndroidHostTest');
    reports.push({
      files: '{module}/build/test-results/testAndroidHostTest/TEST-*.xml',
      modules: buildReportModules(
        ['{module}/src/commonTest/**/*.kt', '{module}/src/androidHostTest/**/*.kt'],
        kmpHostAndroidModules,
        ['commonTest', 'androidHostTest'],
        false,
      ),
    });
  }

  for (const [task, folders] of [...jvmTaskModules.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    tasks.push(task);
    reports.push({
      files: `{module}/build/test-results/${task}/TEST-*.xml`,
      modules: buildReportModules(
        [
          '{module}/src/commonTest/**/*.kt',
          `{module}/src/${task}/**/*.kt`,
          `{module}/src/${task}/**/*.java`,
        ],
        folders,
        ['commonTest', task],
        false,
      ),
    });
  }

  if (androidFlavoredModules.length > 0) {
    for (const folder of androidFlavoredModules.sort()) {
      tasks.push(
        androidFlavoredModules.length === 1 &&
          modules.filter((m) => m.testSets.size > 0).length === 1
          ? 'test'
          : `${gradleProjectPath(folder)}:test`,
      );
    }
    reports.push({
      files: '{module}/build/test-results/*/TEST-*.xml',
      modules: buildReportModules(
        [
          '{module}/src/test/java/**/*.java',
          '{module}/src/test/java/**/*.kt',
          '{module}/src/test/kotlin/**/*.kt',
          '{module}/src/test/groovy/**/*.groovy',
        ],
        androidFlavoredModules,
        ['test'],
        true,
      ),
    });
  }

  if (pureJvmModules.length > 0) {
    for (const folder of pureJvmModules.sort()) tasks.push(`${gradleProjectPath(folder)}:test`);
    reports.push({
      files: '{module}/build/test-results/test/TEST-*.xml',
      modules: buildReportModules(
        [
          '{module}/src/test/java/**/*.java',
          '{module}/src/test/java/**/*.kt',
          '{module}/src/test/kotlin/**/*.kt',
          '{module}/src/test/groovy/**/*.groovy',
        ],
        pureJvmModules,
        ['test'],
        true,
      ),
    });
  }

  if (tasks.length === 0) {
    const left = allNotRun.length > 0 ? { notRun: allNotRun } : {};
    return { commands: [], environment: [], ...left };
  }
  if (reportModulesRefusal !== null) return reportModulesRefusal;
  if (
    buildSrcExcluded &&
    !buildSrcAllowed &&
    !allNotRun.some((entry) => entry.folder === 'buildSrc')
  ) {
    const buildSrcFile =
      project.paths.find((path) => /^buildSrc\/build\.gradle(?:\.kts)?$/u.test(path)) ??
      project.paths.find((path) => path.startsWith('buildSrc/')) ??
      'buildSrc';
    allNotRun.push({
      folder: 'buildSrc',
      file: buildSrcFile,
      reason: `holds tests in buildSrc, and ${tasks.join(', ')} does not start them`,
    });
  }
  const left = allNotRun.length > 0 ? { notRun: distinctNotRun(allNotRun) } : {};

  if (!reports.some((place) => place.files === '{module}/build/test-results/*/TEST-*.xml'))
    reports.push({ files: '{module}/build/test-results/*/TEST-*.xml', optional: true });

  return {
    commands: [
      {
        name: 'gradle',
        tool: base.tool,
        ...(base.wrapper ? { wrapper: base.wrapper } : {}),
        args: [...base.baseArgs, ...tasks],
        format: 'junit-xml',
        reports,
      },
    ],
    environment,
    ...left,
  };
}
