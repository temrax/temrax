// The preset for Java and Kotlin projects that build with Maven or Gradle. Both tools write JUnit
// XML by themselves, one file per test class and one folder per module, so it needs no reader.
// It decides from tracked paths and small build files alone and starts no process.

export interface PresetProject {
  /** The tracked files below the project folder, relative to it, with `/`. */
  readonly paths: readonly string[];
  /** The text of a small tracked file. */
  read(path: string): string;
}

export interface PresetReport {
  readonly files: string;
  readonly modules?: readonly string[];
  readonly optional?: true;
}

export interface PresetCommand {
  readonly name: string;
  readonly tool: string;
  readonly wrapper?: readonly string[];
  readonly args: readonly string[];
  readonly format: 'junit-xml';
  readonly reports: readonly PresetReport[];
}

export type PresetAnswer =
  | { readonly commands: readonly PresetCommand[]; readonly environment: readonly string[] }
  | { readonly refusal: string };

export const title = 'Java or Kotlin with Maven or Gradle';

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
  wrapper: ['.mvn/wrapper/', 'mvnw', 'mvnw.cmd'],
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
  wrapper: ['gradle/wrapper/', 'gradlew', 'gradlew.bat'],
  args: [
    '--no-daemon',
    '--console=plain',
    '--continue',
    // The cache would put an old report back with a new file date and run nothing.
    '--no-build-cache',
    // As for Maven: no compiler process may outlive the build.
    '-Pkotlin.compiler.execution.strategy=in-process',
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
      (gradleBuildFile.test(path) && /\bcom\.android\./u.test(read(path))),
  );
}

type BuildTool = typeof maven | typeof gradle;

const isWrapped = (tool: BuildTool, paths: readonly string[]) => paths.includes(tool.script);
const toolName = (tool: BuildTool, paths: readonly string[]) =>
  isWrapped(tool, paths) ? `./${tool.script}` : tool.program;

/** Single quotes, because a refusal is printed as JSON, which would escape double ones. */
function setupLine(tool: BuildTool, paths: readonly string[]): string {
  const command = [toolName(tool, paths), ...tool.args].join(' ');
  return `temrax init --test-command '${command}' --test-reports '${tool.everyReport}' --test-environment JAVA_HOME`;
}

function buildTool(project: PresetProject): BuildTool | string {
  const tracked = new Set(project.paths);
  const usesGradle = gradleMarkers.some((name) => tracked.has(name));
  if (tracked.has(mavenMarker) && usesGradle)
    return (
      'This project has build files for Maven and for Gradle. Choose the build that counts. ' +
      `For Maven run \`${setupLine(maven, project.paths)}\`, ` +
      `for Gradle run \`${setupLine(gradle, project.paths)}\`.`
    );
  if (!usesGradle) return maven;
  if (isAndroid(project))
    return 'This is an Android project. Temrax has no setup for Android tests yet.';
  if (project.paths.some((path) => multiplatformTest.test(path)))
    return 'This is a Kotlin Multiplatform project. Name its test command and its reports.';
  return gradle;
}

export function commands(project: PresetProject): PresetAnswer {
  const tool = buildTool(project);
  if (typeof tool === 'string') return { refusal: tool };
  if (!project.paths.some((path) => tool.testFile.test(path)))
    return {
      refusal: 'No test below src/test was found. A project without tests cannot be verified.',
    };
  return {
    commands: [
      {
        name: tool.name,
        tool: toolName(tool, project.paths),
        ...(isWrapped(tool, project.paths) ? { wrapper: tool.wrapper } : {}),
        args: tool.args,
        format: 'junit-xml',
        reports: tool.reports,
      },
    ],
    environment: tool.environment,
  };
}
