// The preset for Scala projects that build with sbt (`docs/technologies/scala.md`).
// sbt's built-in JUnitXmlReportPlugin writes JUnit XML by itself, so no new format reader is
// needed. Build files are read as text and never evaluated.
import type { ReportPlace } from '@temrax/schema/config';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

export const title = 'Scala';

const sbtMarker = 'build.sbt';
const millMarkers = ['build.mill', 'build.sc'] as const;
export const markers: readonly string[] = [sbtMarker, ...millMarkers];

const sbtEnvironment = ['JAVA_HOME', 'COURSIER_CACHE', 'SBT_IVY_HOME'] as const;
const sbt1BaseArgs = ['--batch', '--no-colors', '--supershell=false'] as const;
const sbt2BaseArgs = ['--server', '--batch', '--no-colors', '--supershell=false'] as const;
const sbtExtrasBaseArgs = ['-batch', '-no-colors', '-Dsbt.supershell=false'] as const;

const sbtExtrasBanner = /\bsbt-extras\b/u;
const singleDashBatchCase = /^\s*-batch\s*\)/mu;
const doubleDashBatch = /--batch\b/u;

const sbtTestFile = /(?:^|\/)src\/test\/(?:scala(?:-[^/]+)?\/.*\.scala|java\/.*\.java)$/u;
const sbtItFile = /^(?:(.*?)\/)?src\/it\/(?:scala(?:-[^/]+)?\/.*\.scala|java\/.*\.java)$/u;
const millTestFile =
  /(?:^|\/)(?:test\/src\/.*\.scala|src\/test\/.*\.scala|.*(?:Spec|Test|Suite)\.scala)$/u;
const sbtFile = /(?:^|\/)[^/]+\.sbt$|^project\/[^/]+\.scala$/u;
const competingBuild = /^(?:pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?)$/u;

const crossPlatformSign =
  /\b(?:crossProject|CrossProject|ScalaJSPlugin|ScalaNativePlugin|JSPlatform|NativePlatform)\b/u;
const disabledJunitReport = /\bdisablePlugins\s*\([^)]*\bJUnitXmlReportPlugin\b/u;
const skippedTests = /\b(?:Test\s*\/\s*skip|skip\s+in\s+Test)\s*:=\s*true\b/u;
const overriddenTestTask = /^\s*(?:Test\s*\/\s*)?test\s*:=/mu;

/** Strips Scala line and block comments so commented settings never trigger refusals. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

/** Reads `sbt.version` from `project/build.properties`, or `null` when absent. */
function sbtMajorVersion(project: PresetProject): number | null {
  const raw = project.read('project/build.properties');
  if (raw === null) return null;
  for (const line of raw.split('\n')) {
    const clean = line.replace(/#.*$/u, '').trim();
    const match = /^sbt\.version\s*=\s*(\d+)\./u.exec(clean);
    if (match) return Number(match[1]!);
  }
  return null;
}

/** Tracked root `./sbt` wrapper script as Git spells it, or `undefined`. */
const wrapperScript = (paths: readonly string[]) =>
  paths.includes('sbt') ? 'sbt' : paths.find((path) => path.toLowerCase() === 'sbt');

/** The wrapper script and its Windows twin, as far as Git tracks them. */
function wrapperFiles(paths: readonly string[]): readonly string[] {
  return [
    ...new Set(paths.filter((path) => path.toLowerCase().replace(/\.(?:cmd|bat)$/u, '') === 'sbt')),
  ].sort();
}

/** Whether the tracked `./sbt` wrapper is `sbt-extras` (single-dash flags, direct jar launch). */
function isSbtExtras(project: PresetProject, script: string | undefined): boolean {
  if (script === undefined) return false;
  const text = project.read(script);
  if (text === null) return false;
  const code = text.replace(/^\s*#.*$/gmu, '');
  if (doubleDashBatch.test(code)) return false;
  return sbtExtrasBanner.test(text) || singleDashBatchCase.test(code);
}

function setupLine(
  tool: string,
  args: readonly string[],
  reports: string,
  environment: readonly string[],
): string {
  const command = [tool, ...args].join(' ');
  const envFlags = environment.map((name) => ` --test-environment ${name}`).join('');
  return `temrax init --test-command '${command}' --test-reports '${reports}'${envFlags}`;
}

/** Integration tests under `src/it/` that `sbt test` does not run. */
function integrationTestsNotRun(paths: readonly string[]): readonly NotRun[] {
  const folders = new Set<string>();
  for (const path of paths) {
    const match = sbtItFile.exec(path);
    if (match) folders.add(match[1] ?? '.');
  }
  return [...folders].sort().map((folder) => ({
    folder,
    file: 'build.sbt',
    reason: 'has integration tests in "src/it" that sbt test does not run',
  }));
}

export function commands(project: PresetProject): PresetAnswer {
  const { paths, read } = project;
  const tracked = new Set(paths);
  const hasSbt = tracked.has(sbtMarker);

  if (!hasSbt) {
    const millTest = paths.find((path) => millTestFile.test(path));
    if (millTest === undefined) return { commands: [], environment: [] };
    const launcher = tracked.has('mill') ? read('mill') : null;
    const local = launcher?.startsWith('#!') && /\b(?:DEFAULT_)?MILL_VERSION\b/u.test(launcher);
    const line = setupLine(local ? './mill' : 'mill', ['__.test'], 'out/**/test-report.xml', [
      'JAVA_HOME',
    ]);
    return (
      `Found Scala tests in "${millTest}" with Mill (${millMarkers.find((m) => tracked.has(m))}). ` +
      'Temrax sets up sbt projects automatically, not Mill. ' +
      (local ? 'Check that ./mill is executable. ' : 'Install Mill if it is missing. ') +
      `If __.test writes JUnit XML at out/**/test-report.xml, run \`${line}\`. Otherwise give the actual report path with --test-reports.`
    );
  }

  const script = wrapperScript(paths);
  const tool = script === undefined ? 'sbt' : `./${script}`;
  const prerequisite = script === undefined ? 'Install sbt if it is missing. ' : '';
  const major = sbtMajorVersion(project);
  const isSbt2 = major !== null && major >= 2;
  const baseArgs = isSbtExtras(project, script)
    ? sbtExtrasBaseArgs
    : isSbt2
      ? sbt2BaseArgs
      : sbt1BaseArgs;
  const args = [...baseArgs, isSbt2 ? 'testFull' : 'test'];
  const everyReport = isSbt2
    ? 'target/out/**/test-reports/TEST-*.xml'
    : '**/target/test-reports/TEST-*.xml';

  if (paths.some((path) => competingBuild.test(path)))
    return (
      'This project has build.sbt alongside Maven or Gradle build files. Choose the build that counts. ' +
      `For sbt run \`${setupLine(tool, args, everyReport, sbtEnvironment)}\`. ` +
      'For a folder below the repository root add --test-folder with its name.'
    );

  const buildScripts = paths
    .filter((path) => sbtFile.test(path))
    .map((file) => ({ file, text: stripComments(read(file) ?? '') }));

  const cross = buildScripts.find(({ text }) => crossPlatformSign.test(text));
  if (cross !== undefined)
    return (
      `This sbt project configures cross-platform targets (Scala.js or Scala Native) in "${cross.file}", ` +
      'so module report folders and required runtimes depend on the platform. ' +
      prerequisite +
      `For JVM tests run \`${setupLine(tool, args, '**/target/**/test-reports/TEST-*.xml', sbtEnvironment)}\` ` +
      '(replace the task with your JVM aggregate task if needed).'
    );

  const noXml = buildScripts.find(({ text }) => disabledJunitReport.test(text));
  if (noXml !== undefined)
    return (
      `"${noXml.file}" disables JUnitXmlReportPlugin, so sbt will not write JUnit XML reports. ` +
      'Re-enable JUnitXmlReportPlugin or name your test command and reports with --test-command and --test-reports.'
    );

  const skipped = buildScripts.find(({ text }) => skippedTests.test(text));
  if (skipped !== undefined)
    return (
      `"${skipped.file}" sets Test / skip := true, so sbt test would skip tests. ` +
      `Run \`${setupLine(tool, args, everyReport, sbtEnvironment)}\` once tests are enabled or with the task that runs them.`
    );

  const overridden = buildScripts.find(({ text }) => overriddenTestTask.test(text));
  if (overridden !== undefined)
    return (
      `"${overridden.file}" overrides the sbt test task, so Temrax cannot verify that all suites run. ` +
      prerequisite +
      `Name the task that counts, for example \`${setupLine(tool, args, everyReport, sbtEnvironment)}\`.`
    );

  const notRun = integrationTestsNotRun(paths);
  const left = notRun.length > 0 ? { notRun } : {};
  if (!paths.some((path) => sbtTestFile.test(path)))
    return { commands: [], environment: [], ...left };

  const wrapper = wrapperScript(paths) !== undefined ? wrapperFiles(paths) : undefined;
  const reports: readonly ReportPlace[] = isSbt2
    ? [{ files: 'target/out/**/test-reports/TEST-*.xml' }]
    : [
        {
          files: '{module}/target/test-reports/TEST-*.xml',
          modules: [
            '{module}/src/test/scala/**/*.scala',
            '{module}/src/test/scala-*/**/*.scala',
            '{module}/src/test/java/**/*.java',
          ],
        },
      ];

  return {
    commands: [
      {
        name: 'sbt',
        tool,
        ...(wrapper ? { wrapper } : {}),
        args,
        format: 'junit-xml',
        reports,
      },
    ],
    environment: sbtEnvironment,
    ...left,
  };
}
