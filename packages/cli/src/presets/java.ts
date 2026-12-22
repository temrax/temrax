// The preset for Java and Kotlin projects that build with Maven or Gradle. Both tools write JUnit
// XML by themselves, one file per test class and one folder per module, so it needs no reader.
// It decides from tracked paths and small build files alone and starts no process.

import type { PresetAnswer, PresetProject } from './types.ts';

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
        `{module}/src/test/kotlin/**/${name}.kt`,
      ]),
    },
    { files: '{module}/target/failsafe-reports/TEST-*.xml', optional: true },
  ],
  everyReport: '**/target/*-reports/TEST-*.xml',
  environment: ['JAVA_HOME', 'MAVEN_USER_HOME', 'MVNW_REPOURL'],
  testFile:
    /(?:^|\/)src\/test\/(?:java|kotlin)\/(?:.*\/)?(?:Test[^/]*|[^/]*(?:Test|Tests|TestCase))\.(?:java|kt)$/u,
} as const;

const gradle = {
  name: 'gradle',
  program: 'gradle',
  script: 'gradlew',
  wrapperFolder: 'gradle/wrapper/',
  args: [
    '--no-daemon',
    '--console=plain',
    '--continue',
    // The cache would put an old report back with a new file date and run nothing.
    '--no-build-cache',
    // As for Maven: no compiler process may outlive the build.
    '-Pkotlin.compiler.execution.strategy=in-process',
    // Kotlin leaves an empty `.kotlin/sessions` in the project. Git does not show it, and the next
    // run would find a changed checkout.
    '-Pkotlin.project.persistent.dir=build/kotlin-project',
    'check',
  ],
  reports: [
    {
      files: '{module}/build/test-results/test/TEST-*.xml',
      modules: [
        '{module}/src/test/java/**/*.java',
        '{module}/src/test/kotlin/**/*.kt',
        '{module}/src/test/groovy/**/*.groovy',
      ],
    },
    { files: '{module}/build/test-results/*/TEST-*.xml', optional: true },
  ],
  everyReport: '**/build/test-results/*/TEST-*.xml',
  environment: ['JAVA_HOME', 'GRADLE_USER_HOME'],
  testFile: /(?:^|\/)src\/test\/(?:java\/.*\.java|kotlin\/.*\.kt|groovy\/.*\.groovy)$/u,
} as const;

const gradleBuildFile = /(?:\.gradle|\.gradle\.kts)$|^gradle\/[^/]+\.versions\.toml$/u;
const androidManifest = /(?:^|\/)src\/[^/]+\/AndroidManifest\.xml$/u;
const multiplatformTest = /(?:^|\/)src\/(?:commonTest|jvmTest)\//u;

function isAndroid({ paths, read }: PresetProject): boolean {
  return paths.some(
    (path) =>
      androidManifest.test(path) ||
      (gradleBuildFile.test(path) && /\bcom\.android\./u.test(read(path) ?? '')),
  );
}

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

/** Single quotes, because a refusal is printed as JSON, which would escape double ones. */
function setupLine(tool: BuildTool, paths: readonly string[]): string {
  const command = [toolName(tool, paths), ...tool.args].join(' ');
  return `temrax init --test-command '${command}' --test-reports '${tool.everyReport}' --test-environment JAVA_HOME`;
}

const NAME_IT = 'Name its test command with --test-command and its reports with --test-reports.';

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
  if (isAndroid(project))
    return `This is an Android project. Temrax has no setup for it yet. ${NAME_IT}`;
  if (project.paths.some((path) => multiplatformTest.test(path)))
    return `This is a Kotlin Multiplatform project. Temrax has no setup for it yet. ${NAME_IT}`;
  return gradle;
}

export function commands(project: PresetProject): PresetAnswer {
  const tool = buildTool(project);
  if (typeof tool === 'string') return tool;
  if (!project.paths.some((path) => tool.testFile.test(path)))
    return { commands: [], environment: [] };
  const wrapper = scriptOf(tool, project.paths) && wrapperOf(tool, project.paths);
  return {
    commands: [
      {
        name: tool.name,
        tool: toolName(tool, project.paths),
        ...(wrapper ? { wrapper } : {}),
        args: tool.args,
        format: 'junit-xml',
        reports: tool.reports,
      },
    ],
    environment: tool.environment,
  };
}
