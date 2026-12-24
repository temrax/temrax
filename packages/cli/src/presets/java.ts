// The preset for Java and Kotlin projects that build with Maven or Gradle. Both tools write JUnit
// XML by themselves, one file per test class and one folder per module, so it needs no reader.
// It decides from tracked paths and small build files alone and starts no process.

import { androidOrMultiplatformCommands, isAndroidOrMultiplatform } from './java-android.ts';
import { gradleModuleCoverage } from './java-gradle-settings.ts';
import { gradleNotRun, mavenNotRun } from './java-not-run.ts';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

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

/** Single quotes, because a refusal is printed as JSON, which would escape double ones. */
function setupLine(tool: BuildTool, paths: readonly string[]): string {
  const command = [toolName(tool, paths), ...tool.args].join(' ');
  const environment = tool.environment.map((name) => ` --test-environment ${name}`).join('');
  return `temrax init --test-command '${command}' --test-reports '${tool.everyReport}'${environment}`;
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

/** The tests the build leaves out, and whether anything is left for a command. */
function testsOf(project: PresetProject, tool: BuildTool) {
  const isUnit = (path: string) => isUnitTest(project, tool, path);
  const found = project.paths.some(isUnit);
  if (tool === gradle) {
    const buildNotRun = gradleNotRun(project);
    const unaskedIncluded = new Set(
      buildNotRun
        .filter((entry) => entry.reason.includes('includeBuild'))
        .map((entry) => entry.folder),
    );
    const settings = gradleModuleCoverage(project, isUnit, unaskedIncluded);
    return {
      notRun: distinctNotRun([...buildNotRun, ...settings.notRun]),
      excludedModules: settings.excludedModules,
      runs: found && settings.runs,
    };
  }
  const { notRun, runs } = mavenNotRun(project, isUnit);
  return {
    notRun,
    excludedModules: [] as readonly string[],
    runs: found && (runs || notRun.length === 0),
  };
}

export function commands(project: PresetProject): PresetAnswer {
  const tool = buildTool(project);
  if (typeof tool === 'string') return tool;
  if (tool === gradle && isAndroidOrMultiplatform(project)) {
    const wrapper = scriptOf(gradle, project.paths) && wrapperOf(gradle, project.paths);
    return androidOrMultiplatformCommands(project, {
      tool: toolName(gradle, project.paths),
      ...(wrapper ? { wrapper } : {}),
      baseArgs: gradleBaseArgs,
    });
  }
  const { notRun, excludedModules, runs } = testsOf(project, tool);
  const left = notRun.length > 0 ? { notRun } : {};
  if (!runs) return { commands: [], environment: [], ...left };
  const wrapper = scriptOf(tool, project.paths) && wrapperOf(tool, project.paths);
  const reports =
    tool === gradle && excludedModules.length > 0
      ? [
          { ...gradle.reports[0], modules: [...gradle.reports[0].modules, ...excludedModules] },
          gradle.reports[1],
        ]
      : tool.reports;
  return {
    commands: [
      {
        name: tool.name,
        tool: toolName(tool, project.paths),
        ...(wrapper ? { wrapper } : {}),
        args: tool.args,
        format: 'junit-xml',
        reports,
      },
    ],
    environment: tool.environment,
    ...left,
  };
}
