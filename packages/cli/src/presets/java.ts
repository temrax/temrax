// The preset for Java and Kotlin projects that build with Maven or Gradle. Both tools write JUnit
// XML by themselves, one file per test class and one folder per module, so it needs no reader.
// It decides from tracked paths and small build files alone and starts no process.

import { posix } from 'node:path';
import type { ReportPlace } from '@temrax/schema/config';
import { androidOrMultiplatformCommands, isAndroidOrMultiplatform } from './java-android.ts';
import {
  analyzeGradleReports,
  gradleTestFilters,
  type GradleSplitTask,
} from './java-gradle-reports.ts';
import { gradleModuleCoverage } from './java-gradle-settings.ts';
import {
  excludedTagTests,
  gradleNotRunAnalysis,
  mavenAnalysis,
  mavenGroupFilters,
} from './java-not-run.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export { javaSetupNotes } from './java-gradle-settings.ts';

export const title = 'Java or Kotlin';

const mavenMarker = 'pom.xml';
const gradleMarkers = [
  'settings.gradle',
  'settings.gradle.kts',
  'build.gradle',
  'build.gradle.kts',
] as const;
export const markers: readonly string[] = [mavenMarker, ...gradleMarkers];

/** The class names Surefire runs by default; `*IT` classes belong to Failsafe. */
const surefireNames = ['Test*', '*Test', '*Tests', '*TestCase'] as const;

/** The Kotlin compiler reads both folders in Maven and in Gradle. */
const kotlinTests = ['{module}/src/test/java/**/*.kt', '{module}/src/test/kotlin/**/*.kt'];

const maven = {
  name: 'maven',
  program: 'mvn',
  script: 'mvnw',
  wrapperFolder: '.mvn/wrapper/',
  args: [
    '--batch-mode',
    '--no-transfer-progress',
    // Without it the first red module hides the results of the others.
    '--fail-at-end',
    // The Kotlin compiler's own process would outlive the build, and the step would never end.
    '-Dkotlin.compiler.daemon=false',
    // The build cache extension skips the tests of an unchanged module and restores no report.
    '-Dmaven.build.cache.enabled=false',
    // Classes of deleted tests would run again.
    'clean',
    'verify',
  ],
  reports: [
    {
      files: '{module}/target/surefire-reports/TEST-*.xml',
      modules: surefireNames.flatMap((name) => [
        `{module}/src/test/java/**/${name}.java`,
        `{module}/src/test/java/**/${name}.kt`,
        `{module}/src/test/kotlin/**/${name}.kt`,
      ]),
    },
    { files: '{module}/target/failsafe-reports/TEST-*.xml', optional: true },
    // A Kotlin file need not carry the name of its class. Either plugin's report shows a run.
    { files: '{module}/target/*-reports/TEST-*.xml', modules: kotlinTests },
  ],
  everyReport: '**/target/*-reports/TEST-*.xml',
  environment: ['JAVA_HOME', 'MAVEN_USER_HOME', 'MVNW_REPOURL'],
  testFile:
    /(?:^|\/)src\/test\/(?:java|kotlin)\/(?:.*\/)?(?:Test[^/]*|[^/]*(?:Test|Tests|TestCase))\.(?:java|kt)$/u,
} as const;

const gradleBaseArgs = [
  '--no-daemon',
  '--console=plain',
  '--continue',
  // The cache would put an old report back with a new file date and run nothing.
  '--no-build-cache',
  // As for Maven: no compiler process may outlive the build.
  '-Pkotlin.compiler.execution.strategy=in-process',
  // Kotlin leaves an empty `.kotlin/sessions` in the project, and Kotlin 2.1 fails with
  // NoSuchFileException on a nested relative path before `build/` exists. `{reports}` is an
  // existing absolute folder outside the checkout, so sessions never dirty Git.
  '-Pkotlin.project.persistent.dir={reports}',
] as const;

const gradle = {
  name: 'gradle',
  program: 'gradle',
  script: 'gradlew',
  wrapperFolder: 'gradle/wrapper/',
  args: [...gradleBaseArgs, 'check'],
  reports: [
    {
      files: '{module}/build/test-results/test/TEST-*.xml',
      modules: [
        '{module}/src/test/java/**/*.java',
        ...kotlinTests,
        '{module}/src/test/groovy/**/*.groovy',
      ],
    },
    { files: '{module}/build/test-results/*/TEST-*.xml', optional: true },
  ],
  everyReport: '**/build/test-results/*/TEST-*.xml',
  environment: ['JAVA_HOME', 'GRADLE_USER_HOME'],
  testFile: /(?:^|\/)src\/test\/(?:java\/.*\.(?:java|kt)|kotlin\/.*\.kt|groovy\/.*\.groovy)$/u,
} as const;

type BuildTool = typeof maven | typeof gradle;

/** The wrapper script as Git spells it; `undefined` without one. */
const scriptOf = (tool: BuildTool, paths: readonly string[]) =>
  paths.includes(tool.script)
    ? tool.script
    : paths.find((path) => path.toLowerCase() === tool.script);

/** The script, its Windows twin and the folder it loads from, each as far as Git tracks it. */
function wrapperOf(tool: BuildTool, paths: readonly string[]): readonly string[] {
  const { script, wrapperFolder: folder } = tool;
  const files = paths.filter(
    (path) => path.toLowerCase().replace(/\.(?:cmd|bat)$/u, '') === script,
  );
  const folders = paths
    .filter((path) => path.toLowerCase().startsWith(folder))
    .map((path) => path.slice(0, folder.length));
  return [...new Set([...files, ...folders])].sort();
}

const toolName = (tool: BuildTool, paths: readonly string[]) => {
  const script = scriptOf(tool, paths);
  return script === undefined ? tool.program : `./${script}`;
};

function setupLine(tool: BuildTool, paths: readonly string[]): string {
  const command = [toolName(tool, paths), ...tool.args].join(' ');
  const environment = tool.environment.map((name) => ` --test-environment ${name}`).join('');
  return `temrax init --test-command "${command}" --test-reports "${tool.everyReport}"${environment}`;
}

function buildTool(project: PresetProject): BuildTool | string {
  const tracked = new Set(project.paths);
  const usesGradle = gradleMarkers.some((name) => tracked.has(name));
  if (tracked.has(mavenMarker) && usesGradle)
    return (
      'This project has build files for Maven and for Gradle. Choose the build that counts. ' +
      `For Maven run \`${setupLine(maven, project.paths)}\`, ` +
      `for Gradle run \`${setupLine(gradle, project.paths)}\`. ` +
      'For a folder below the repository root add --test-folder with its name.'
    );
  if (!usesGradle) return maven;
  return gradle;
}

const kotlinTestFile = /(?:^|\/)src\/test\/(?:java|kotlin)\/.*\.kt$/u;
const surefireClass = /\bclass\s+(?:Test\w*|\w*(?:Test|Tests|TestCase))\b/u;

const isUnitTest = ({ read }: PresetProject, tool: BuildTool, path: string) =>
  tool.testFile.test(path) || (kotlinTestFile.test(path) && surefireClass.test(read(path) ?? ''));

const distinctNotRun = (entries: readonly NotRun[]) => [
  ...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values(),
];

function splitCommandName(task: GradleSplitTask, taken: Set<string>): string {
  const raw = task.module === '.' ? task.taskName : `${task.module}-${task.taskName}`;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 52);
  const base = slug.length > 0 ? `gradle-${slug}` : 'gradle-split';
  let name = base;
  for (let count = 2; taken.has(name); count += 1) name = `${base}-${count}`;
  taken.add(name);
  return name;
}

/** The tests the build leaves out, and whether anything is left for a command. */
function testsOf(project: PresetProject, tool: BuildTool) {
  const isUnit = (path: string) => isUnitTest(project, tool, path);
  const found = project.paths.some(isUnit);
  if (tool === gradle) {
    const { notRun: buildNotRun, unaskedIncludedBuilds } = gradleNotRunAnalysis(project);
    const settings = gradleModuleCoverage(project, isUnit, unaskedIncludedBuilds);
    const runs = found && settings.runs;
    const unitModules = new Set(
      project.paths.flatMap((path) => {
        if (!isUnit(path)) return [];
        const idx = path.indexOf('/src/test/');
        return [idx >= 0 ? path.slice(0, idx) : '.'];
      }),
    );
    const reportCheck = runs
      ? analyzeGradleReports(
          project,
          setupLine(gradle, project.paths),
          unitModules,
          settings.excludedModules,
        )
      : { kind: 'ok' as const, splits: [] as readonly GradleSplitTask[], excludedTags: [] };
    const tagged =
      reportCheck.kind === 'ok' ? excludedTagTests(project, reportCheck.excludedTags) : [];
    const filtered = runs ? gradleTestFilters(project) : [];
    return {
      notRun: distinctNotRun([...buildNotRun, ...settings.notRun, ...tagged, ...filtered]),
      excludedModules: settings.excludedModules,
      gradleSplits:
        reportCheck.kind === 'ok' ? reportCheck.splits : ([] as readonly GradleSplitTask[]),
      optionalProfileModules: [] as readonly string[],
      customTestDirs: [] as readonly string[],
      customKotlinDirs: [] as readonly string[],
      refusal: reportCheck.kind === 'refusal' ? reportCheck.reason : (null as string | null),
      runs,
    };
  }
  const analysis = mavenAnalysis(project, isUnit);
  const pomTychoFiles = analysis.tychoBundles.reduce((sum, entry) => sum + entry.testFiles, 0);
  const pomlessTychoFiles = analysis.pomlessTychoBundles.reduce(
    (sum, entry) => sum + entry.testFiles,
    0,
  );
  const tychoTestFiles = pomTychoFiles + pomlessTychoFiles;
  const unresolvedNotRun = analysis.unresolvedTestDirs.map(({ folder, file, raw }) => ({
    folder,
    file,
    reason: `sets <testSourceDirectory> to "${raw}", which setup cannot evaluate`,
  }));
  if (tychoTestFiles > 0) {
    if (tychoTestFiles > analysis.coveredUnitTestFiles) {
      const hasPomBundles = analysis.tychoBundles.length > 0;
      const count = hasPomBundles
        ? analysis.tychoBundles.length
        : analysis.pomlessTychoBundles.length;
      const sample = (hasPomBundles ? analysis.tychoBundles[0] : analysis.pomlessTychoBundles[0])!
        .folder;
      const detail = hasPomBundles
        ? `${count} eclipse-test-plugin ${count === 1 ? 'bundle' : 'bundles'}, such as "${sample}"`
        : `${count} pomless OSGi ${count === 1 ? 'bundle' : 'bundles'}, such as "${sample}"`;
      return {
        notRun: analysis.notRun,
        excludedModules: analysis.excludedModules,
        optionalProfileModules: analysis.optionalProfileModules,
        customTestDirs: analysis.customTestDirs,
        customKotlinDirs: analysis.customKotlinDirs,
        refusal:
          `This Maven project uses Eclipse Tycho (${detail}), which the standard Maven preset does not cover. ` +
          `Name its test command, for example \`${setupLine(maven, project.paths)}\`. ` +
          'For a folder below the repository root add --test-folder with its name.',
        runs: false,
      };
    }
    const tychoNotRun = [
      ...analysis.tychoBundles.map(({ folder, file }) => ({
        folder,
        file,
        reason:
          'uses Eclipse Tycho (eclipse-test-plugin), which the standard Maven preset does not cover',
      })),
      ...analysis.pomlessTychoBundles.map(({ folder, file }) => ({
        folder,
        file,
        reason: 'uses pomless Eclipse Tycho, which the standard Maven preset does not cover',
      })),
    ];
    return {
      notRun: distinctNotRun([
        ...analysis.notRun,
        ...tychoNotRun,
        ...unresolvedNotRun,
        ...(analysis.runs ? mavenGroupFilters(project) : []),
      ]),
      excludedModules: analysis.excludedModules,
      optionalProfileModules: analysis.optionalProfileModules,
      customTestDirs: analysis.customTestDirs,
      customKotlinDirs: analysis.customKotlinDirs,
      skipGpg: analysis.skipGpg,
      refusal: null as string | null,
      runs: analysis.runs,
    };
  }
  if (analysis.tychoPomless && analysis.coveredUnitTestFiles === 0) {
    return {
      notRun: analysis.notRun,
      excludedModules: analysis.excludedModules,
      optionalProfileModules: analysis.optionalProfileModules,
      customTestDirs: analysis.customTestDirs,
      customKotlinDirs: analysis.customKotlinDirs,
      refusal:
        'This Maven project uses Eclipse Tycho (pomless Tycho build with OSGi MANIFEST.MF bundles), which the standard Maven preset does not cover. ' +
        `Name its test command, for example \`${setupLine(maven, project.paths)}\`. ` +
        'For a folder below the repository root add --test-folder with its name.',
      runs: false,
    };
  }
  if (analysis.unresolvedTestDirs.length > 0 && analysis.coveredUnitTestFiles === 0 && !found) {
    const sample = analysis.unresolvedTestDirs[0]!;
    return {
      notRun: analysis.notRun,
      excludedModules: analysis.excludedModules,
      optionalProfileModules: analysis.optionalProfileModules,
      customTestDirs: analysis.customTestDirs,
      customKotlinDirs: analysis.customKotlinDirs,
      refusal:
        `Maven module "${sample.folder}" sets <testSourceDirectory> to "${sample.raw}" in "${sample.file}", which setup cannot evaluate. ` +
        `Name its test command, for example \`${setupLine(maven, project.paths)}\`. ` +
        'For a folder below the repository root add --test-folder with its name.',
      runs: false,
    };
  }
  const runs = analysis.runs || (found && analysis.notRun.length === 0);
  return {
    notRun: distinctNotRun([
      ...analysis.notRun,
      ...unresolvedNotRun,
      ...(runs ? mavenGroupFilters(project) : []),
    ]),
    excludedModules: analysis.excludedModules,
    optionalProfileModules: analysis.optionalProfileModules,
    customTestDirs: analysis.customTestDirs,
    customKotlinDirs: analysis.customKotlinDirs,
    refusal: null as string | null,
    failsafeOnly: analysis.failsafeOnly,
    skipGpg: analysis.skipGpg,
    runs,
  };
}

const stripXmlComments = (text: string) => text.replace(/<!--[\s\S]*?-->/gu, '');

function stripTomlComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let quote: string | null = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (quote !== null) {
          if (ch === '\\' && quote === '"') i += 1;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '#') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

const stripGradleComments = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');

const MAVEN_DOCKER_GROUP = /^(?:org\.testcontainers|io\.quarkus(?:\.platform)?)$/u;

function mavenDeclaresDockerTesting(raw: string): boolean {
  const xml = stripXmlComments(raw);
  for (const match of xml.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gu)) {
    const body = match[1]!;
    const groupId = /<groupId>\s*([^<\s]+)\s*<\/groupId>/u.exec(body)?.[1];
    const artifactId = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/u.exec(body)?.[1];
    if (groupId && MAVEN_DOCKER_GROUP.test(groupId)) return true;
    if (groupId === 'org.springframework.boot' && artifactId === 'spring-boot-testcontainers')
      return true;
  }
  for (const match of xml.matchAll(/<plugin\b[^>]*>([\s\S]*?)<\/plugin>/gu)) {
    const groupId = /<groupId>\s*([^<\s]+)\s*<\/groupId>/u.exec(match[1]!)?.[1];
    if (groupId && /^io\.quarkus(?:\.platform)?$/u.test(groupId)) return true;
  }
  return false;
}

const GRADLE_PLUGIN_QUARKUS =
  /\b(?:id|apply\s*\(?\s*plugin\s*[:=])\s*\(?\s*["']io\.quarkus(?:\.[^"']*)?["']/u;
const GRADLE_DEP_CALL =
  /\b(?:[A-Za-z0-9_]*(?:Implementation|Api|CompileOnly|RuntimeOnly|Compile|Runtime)|implementation|api|compileOnly|runtimeOnly|classpath|platform|enforcedPlatform|add)\b/gu;
const GRADLE_DOCKER_COORD =
  /["'](?:(?:org\.testcontainers|io\.quarkus(?:\.platform)?):[A-Za-z0-9_.-]+|org\.springframework\.boot:spring-boot-testcontainers)(?::[^"']*)?["']/u;
const GRADLE_DOCKER_GROUP_MAP =
  /\bgroup\s*[:=]\s*["'](?:org\.testcontainers|io\.quarkus(?:\.platform)?)["']/u;
const GRADLE_SPRING_TC_MAP =
  /\bgroup\s*[:=]\s*["']org\.springframework\.boot["'][\s\S]*?\bname\s*[:=]\s*["']spring-boot-testcontainers["']|\bname\s*[:=]\s*["']spring-boot-testcontainers["'][\s\S]*?\bgroup\s*[:=]\s*["']org\.springframework\.boot["']/u;

function gradleArgsSlice(source: string, afterCall: number): string {
  let i = afterCall;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
  if (source[i] === '(') {
    let depth = 1;
    const start = i + 1;
    i += 1;
    while (i < source.length && depth > 0) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') depth -= 1;
      i += 1;
    }
    return source.slice(start, depth === 0 ? i - 1 : i);
  }
  const lineEnd = source.indexOf('\n', i);
  return lineEnd === -1 ? source.slice(i) : source.slice(i, lineEnd);
}

function gradleScriptDeclaresDockerTesting(raw: string): boolean {
  const cleaned = stripGradleComments(raw);
  if (GRADLE_PLUGIN_QUARKUS.test(cleaned)) return true;
  for (const match of cleaned.matchAll(GRADLE_DEP_CALL)) {
    const args = gradleArgsSlice(cleaned, match.index! + match[0].length);
    if (
      GRADLE_DOCKER_COORD.test(args) ||
      GRADLE_DOCKER_GROUP_MAP.test(args) ||
      GRADLE_SPRING_TC_MAP.test(args)
    ) {
      return true;
    }
  }
  return false;
}

function gradleCatalogDeclaresDockerTesting(raw: string): boolean {
  let section = '';
  for (const rawLine of stripTomlComments(raw).split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      section = line;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const rhs = line.slice(eq + 1).trim();
    if (section === '[plugins]') {
      const id =
        /\bid\s*=\s*["']([^"']+)["']/u.exec(rhs)?.[1] ??
        /^["']([^"':]+):[^"']+["']$/u.exec(rhs)?.[1];
      if (id && /^io\.quarkus(?:\.|$)/u.test(id)) return true;
    } else if (section === '[libraries]') {
      const moduleCoord =
        /\bmodule\s*=\s*["']([^"']+)["']/u.exec(rhs)?.[1] ?? /^["']([^"']+)["']$/u.exec(rhs)?.[1];
      if (
        moduleCoord &&
        /^(?:(?:org\.testcontainers|io\.quarkus(?:\.platform)?):[A-Za-z0-9_.-]+|org\.springframework\.boot:spring-boot-testcontainers)(?::|$)/u.test(
          moduleCoord,
        )
      ) {
        return true;
      }
      const group = /\bgroup\s*=\s*["']([^"']+)["']/u.exec(rhs)?.[1];
      const name = /\bname\s*=\s*["']([^"']+)["']/u.exec(rhs)?.[1];
      if (group && MAVEN_DOCKER_GROUP.test(group)) return true;
      if (group === 'org.springframework.boot' && name === 'spring-boot-testcontainers')
        return true;
    }
  }
  return false;
}

/** Whether a Maven or Gradle project declares Testcontainers or Quarkus (Dev Services). */
function usesDockerTesting(project: PresetProject, tool: BuildTool): boolean {
  for (const path of project.paths) {
    if (/(?:^|\/)src\//u.test(path)) continue;
    const base = posix.basename(path);
    if (tool === maven) {
      if (base !== 'pom.xml') continue;
      const raw = project.read(path);
      if (raw !== null && mavenDeclaresDockerTesting(raw)) return true;
    } else {
      const isToml = /^gradle\/[^/]+\.versions\.toml$/u.test(path);
      if (!isToml && base !== 'build.gradle' && base !== 'build.gradle.kts') continue;
      const raw = project.read(path);
      if (raw === null) continue;
      if (isToml ? gradleCatalogDeclaresDockerTesting(raw) : gradleScriptDeclaresDockerTesting(raw))
        return true;
    }
  }
  return false;
}

export function commands(project: PresetProject): PresetAnswer {
  const tool = buildTool(project);
  if (typeof tool === 'string') return tool;
  if (tool === gradle && isAndroidOrMultiplatform(project)) {
    const wrapper = scriptOf(gradle, project.paths) && wrapperOf(gradle, project.paths);
    const answer = androidOrMultiplatformCommands(project, {
      tool: toolName(gradle, project.paths),
      ...(wrapper ? { wrapper } : {}),
      baseArgs: gradleBaseArgs,
    });
    if (
      typeof answer !== 'string' &&
      answer.commands.length > 0 &&
      !answer.environment.includes('DOCKER_HOST') &&
      usesDockerTesting(project, gradle)
    ) {
      return { ...answer, environment: [...answer.environment, 'DOCKER_HOST'] };
    }
    return answer;
  }
  const {
    notRun,
    excludedModules,
    gradleSplits = [],
    failsafeOnly,
    skipGpg = false,
    optionalProfileModules,
    customTestDirs,
    customKotlinDirs,
    refusal,
    runs,
  } = testsOf(project, tool);
  if (refusal !== null) return refusal;
  const left = notRun.length > 0 ? { notRun } : {};
  if (!runs) return { commands: [], environment: [], ...left };
  const wrapper = scriptOf(tool, project.paths) && wrapperOf(tool, project.paths);
  let reports: readonly ReportPlace[] = tool.reports;
  if (failsafeOnly) {
    reports = [
      { files: maven.reports[1].files },
      { files: maven.reports[0].files, optional: true },
    ];
  } else if (tool === gradle && excludedModules.length > 0) {
    reports = [
      { ...gradle.reports[0], modules: [...gradle.reports[0].modules, ...excludedModules] },
      gradle.reports[1],
    ];
  } else if (
    tool === maven &&
    (customTestDirs.length > 0 || excludedModules.length > 0 || optionalProfileModules.length > 0)
  ) {
    const customSurefire = customTestDirs.flatMap((dir) =>
      surefireNames.flatMap((name) => [
        `{module}/${dir}/**/${name}.java`,
        `{module}/${dir}/**/${name}.kt`,
      ]),
    );
    const customKotlin = customKotlinDirs.map((dir) => `{module}/${dir}/**/*.kt`);
    const optionalReports: ReportPlace[] = optionalProfileModules.slice(0, 29).map((folder) => ({
      files: `${folder}/target/surefire-reports/TEST-*.xml`,
      optional: true,
    }));
    reports = [
      {
        ...maven.reports[0],
        modules: [...maven.reports[0].modules, ...customSurefire, ...excludedModules],
      },
      maven.reports[1],
      {
        ...maven.reports[2],
        modules: [...maven.reports[2].modules, ...customKotlin, ...excludedModules],
      },
      ...optionalReports,
    ];
  }
  const executable = toolName(tool, project.paths);
  const mainArgs =
    tool === gradle && gradleSplits.length > 0
      ? [...tool.args, ...gradleSplits.flatMap((split) => ['-x', split.taskPath])]
      : tool === maven && skipGpg
        ? [...tool.args.slice(0, -2), '-Dgpg.skip=true', ...tool.args.slice(-2)]
        : tool.args;
  const taken = new Set<string>([tool.name]);
  const extraCommands: PresetCommand[] =
    tool === gradle
      ? gradleSplits.map((split) => ({
          name: splitCommandName(split, taken),
          tool: executable,
          ...(wrapper ? { wrapper } : {}),
          args: [...gradleBaseArgs, split.taskPath],
          format: 'junit-xml',
          reports: [
            {
              files:
                split.module === '.'
                  ? `build/test-results/${split.reportFolder}/TEST-*.xml`
                  : `${split.module}/build/test-results/${split.reportFolder}/TEST-*.xml`,
            },
          ],
        }))
      : [];
  return {
    commands: [
      {
        name: tool.name,
        tool: executable,
        ...(wrapper ? { wrapper } : {}),
        args: mainArgs,
        format: 'junit-xml',
        reports,
      },
      ...extraCommands,
    ],
    environment: usesDockerTesting(project, tool)
      ? [...tool.environment, 'DOCKER_HOST']
      : tool.environment,
    ...left,
  };
}
