// The preset for Java and Kotlin: what it answers for tracked files, and what the base decides for
// real reports of Maven 3.10.3 and Gradle 9.9.4 (`docs/technologies/java.md`).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { requiredModules } from '../src/commands/patterns.ts';
import { commands, markers } from '../src/presets/java.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files),
  read: (path: string) => files[path] ?? null,
});
const mavenFiles = {
  'pom.xml': '<project/>',
  'billing/pom.xml': '<project/>',
  'billing/src/test/java/example/billing/InvoiceTest.java': '',
  'tax/pom.xml': '<project/>',
  'tax/src/test/kotlin/example/tax/VatTest.kt': '',
};
const gradleFiles = {
  'settings.gradle.kts': 'include("billing", "tax")',
  'build.gradle.kts': 'plugins { kotlin("jvm") version "2.5.0" apply false }',
  'billing/build.gradle.kts': 'plugins { java }',
  'billing/src/test/java/example/billing/InvoiceTest.java': '',
};

function commandOf(files: Readonly<Record<string, string>>) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', 'expected a command');
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment };
}
const placesOf = ({ reports }: Pick<ReturnType<typeof commandOf>, 'reports'>) => {
  assert.ok(reports !== 'stdout');
  return reports;
};
function refusalOf(files: Readonly<Record<string, string>>) {
  const answer = commands(project(files));
  assert.ok(typeof answer === 'string', 'expected a refusal');
  return answer;
}

test('a Maven project runs every module anew and leaves no compiler process', () => {
  const command = commandOf(mavenFiles);
  assert.equal(command.tool, 'mvn');
  assert.equal(command.wrapper, undefined);
  assert.deepEqual(command.args, [
    '--batch-mode',
    '--no-transfer-progress',
    '--fail-at-end',
    '-Dkotlin.compiler.daemon=false',
    '-Dmaven.build.cache.enabled=false',
    'clean',
    'verify',
  ]);
  assert.deepEqual(
    placesOf(command).map(({ files, optional }) => [files, optional ?? false]),
    [
      ['{module}/target/surefire-reports/TEST-*.xml', false],
      ['{module}/target/failsafe-reports/TEST-*.xml', true],
    ],
  );
  assert.deepEqual(command.environment, ['JAVA_HOME', 'MAVEN_USER_HOME', 'MVNW_REPOURL']);
});

test('a Gradle project takes no result from the build cache and leaves no process', () => {
  const command = commandOf(gradleFiles);
  assert.equal(command.tool, 'gradle');
  assert.deepEqual(command.args, [
    '--no-daemon',
    '--console=plain',
    '--continue',
    '--no-build-cache',
    '-Pkotlin.compiler.execution.strategy=in-process',
    '-Pkotlin.project.persistent.dir=build/kotlin-project',
    'check',
  ]);
  assert.deepEqual(
    placesOf(command).map(({ files, optional }) => [files, optional ?? false]),
    [
      ['{module}/build/test-results/test/TEST-*.xml', false],
      ['{module}/build/test-results/*/TEST-*.xml', true],
    ],
  );
});

test('a tracked wrapper is the tool, with its tracked files as Git spells them', () => {
  const wrapperOf = (files: Readonly<Record<string, string>>) => {
    const { tool, wrapper } = commandOf(files);
    return [tool, wrapper];
  };
  const mavenFolder = { '.mvn/wrapper/maven-wrapper.properties': '', '.mvn/jvm.config': '' };
  assert.deepEqual(wrapperOf({ ...mavenFiles, ...mavenFolder, mvnw: '', 'mvnw.cmd': '' }), [
    './mvnw',
    ['.mvn/wrapper/', 'mvnw', 'mvnw.cmd'],
  ]);
  const gradleFolder = {
    'gradle/wrapper/gradle-wrapper.jar': '',
    'gradle/wrapper/gradle-wrapper.properties': '',
    'gradle/libs.versions.toml': '',
  };
  assert.deepEqual(wrapperOf({ ...gradleFiles, ...gradleFolder, gradlew: '', 'gradlew.BAT': '' }), [
    './gradlew',
    ['gradle/wrapper/', 'gradlew', 'gradlew.BAT'],
  ]);
  // Only what Git tracks, and no wrapper of another folder.
  assert.deepEqual(wrapperOf({ ...mavenFiles, mvnw: '' }), ['./mvnw', ['mvnw']]);
  assert.deepEqual(wrapperOf({ ...mavenFiles, 'old/mvnw': '' }), ['mvn', undefined]);
});

test('no argument holds a character that the Windows command interpreter changes', () => {
  for (const files of [mavenFiles, gradleFiles])
    for (const argument of commandOf(files).args!) assert.doesNotMatch(argument, /["%!^&|<>]/u);
});

test('every marker alone recognizes the project', () => {
  const source = { 'src/test/java/ATest.java': '' };
  for (const marker of markers) assert.ok(commandOf({ [marker]: '', ...source }));
});

test('Maven and Gradle side by side are refused with one ready line for each', () => {
  const refusal = refusalOf({ ...mavenFiles, ...gradleFiles, gradlew: '' });
  assert.deepEqual(refusal.match(/(?<=`)temrax init [^`]+(?=`)/gu), [
    "temrax init --test-command 'mvn --batch-mode --no-transfer-progress --fail-at-end " +
      "-Dkotlin.compiler.daemon=false -Dmaven.build.cache.enabled=false clean verify' " +
      "--test-reports '**/target/*-reports/TEST-*.xml' --test-environment JAVA_HOME",
    "temrax init --test-command './gradlew --no-daemon --console=plain --continue " +
      '--no-build-cache -Pkotlin.compiler.execution.strategy=in-process ' +
      "-Pkotlin.project.persistent.dir=build/kotlin-project check' " +
      "--test-reports '**/build/test-results/*/TEST-*.xml' --test-environment JAVA_HOME",
  ]);
  assert.match(refusal, /--test-folder/u);
  // The refusal reaches the user inside JSON and must survive a copy from there.
  assert.equal(JSON.stringify(refusal), `"${refusal}"`);
});

test('an Android project is refused, by its plugin, its catalog or its manifest', () => {
  const signs: readonly Readonly<Record<string, string>>[] = [
    { 'app/build.gradle': "plugins { id 'com.android.application' }" },
    { 'gradle/libs.versions.toml': 'android = { id = "com.android.library", version = "9.0.0" }' },
    { 'app/src/main/AndroidManifest.xml': '' },
  ];
  for (const sign of signs)
    assert.match(
      refusalOf({ ...gradleFiles, ...sign }),
      /Android.*--test-command.*--test-reports/u,
    );
});

test('a Kotlin Multiplatform project is refused', () => {
  assert.match(
    refusalOf({ ...gradleFiles, 'shared/src/commonTest/kotlin/ATest.kt': '' }),
    /Multiplatform.*--test-command.*--test-reports/u,
  );
});

test('a project without unit tests gets no command', () => {
  const untested: readonly Readonly<Record<string, string>>[] = [
    { 'pom.xml': '', 'src/main/java/A.java': '' },
    { 'pom.xml': '', 'src/test/java/OrderIT.java': '' },
    { 'build.gradle': '', 'src/test/resources/a.json': '' },
  ];
  for (const files of untested)
    assert.deepEqual(commands(project(files)), { commands: [], environment: [] });
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'java');

/** Judges the saved reports of one run as if its command had just written them. */
function judged(run: string, files: Readonly<Record<string, string>>) {
  const output = run.startsWith('maven') ? 'target' : 'build/test-results';
  const reports = readdirSync(join(saved, run), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.xml'))
    .map((name) => {
      const [module, ...rest] = name.replaceAll('\\', '/').split('/');
      return {
        path: [module, output, ...rest].join('/'),
        bytes: readFileSync(join(saved, run, name)),
      };
    });
  const command = commandOf(files);
  const { failed, passed, skipped, flaky, problems } = judgeReports(
    {
      ...{ schemaVersion: 1, kind: 'command-reports', command: command.name },
      ...{ refusal: null, problems: [], exit: 0 },
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: placesOf(command).map((place) =>
        expectedReports(place, requiredModules(place, Object.keys(files))),
      ),
      reports: reports.map(({ path, bytes }) => ({
        ...{ path, size: bytes.length },
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    },
    junitXml,
    (index) => reports[index]!.bytes,
  );
  return { passed, skipped, failed, flaky, problems };
}

test('real reports: green only when every module with tests ran and nothing failed', () => {
  const clean = { failed: [], flaky: [], problems: [] };
  const withTax = { ...gradleFiles, 'tax/src/test/kotlin/example/tax/VatTest.kt': '' };
  assert.deepEqual(judged('maven-green', mavenFiles), { ...clean, passed: 7, skipped: 1 });
  assert.deepEqual(judged('gradle-green', withTax), { ...clean, passed: 7, skipped: 1 });
  // The project repeats a red test itself and passes: green, and the answer names the test.
  assert.deepEqual(judged('maven-flaky', mavenFiles), {
    ...{ ...clean, passed: 8, skipped: 1 },
    flaky: ['example.billing.FlakyTest second'],
  });
  // The project ignores test failures, so the exit code was 0. The failed case decides.
  assert.deepEqual(judged('maven-red-exit-0', mavenFiles).failed, [
    'example.billing.InvoiceTest multiplies',
  ]);
  assert.deepEqual(judged('gradle-red-exit-0', withTax).failed, [
    'example.billing.InvoiceTest multiplies()',
  ]);
});

test('a module with tests but without a report is no proof until it is taken out', () => {
  // Maven ran with the unit tests switched off: exit code 0 and only an integration test.
  const { failed, problems } = judged('maven-module-without-report', mavenFiles);
  assert.deepEqual(failed, []);
  assert.equal(problems.length, 3);
  assert.match(problems.join(' '), /No report at.*"!billing".*"!tax"/u);
  // The same reports prove a project whose module without a report has no tests.
  const { 'tax/src/test/kotlin/example/tax/VatTest.kt': _, ...withoutTax } = mavenFiles;
  assert.deepEqual(judged('maven-green', withoutTax).problems, []);
});
