import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands, markers } from '../src/presets/java.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files),
  read: (path: string) => files[path]!,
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
  assert.ok('commands' in answer, 'expected a command');
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment };
}
function refusalOf(files: Readonly<Record<string, string>>) {
  const answer = commands(project(files));
  assert.ok('refusal' in answer, 'expected a refusal');
  return answer.refusal;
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
    command.reports.map(({ files, optional }) => [files, optional ?? false]),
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
    'check',
  ]);
  assert.deepEqual(
    command.reports.map(({ files, optional }) => [files, optional ?? false]),
    [
      ['{module}/build/test-results/test/TEST-*.xml', false],
      ['{module}/build/test-results/*/TEST-*.xml', true],
    ],
  );
});

test('a tracked wrapper is the tool, with all of its files named', () => {
  const maven = commandOf({ ...mavenFiles, mvnw: '' });
  assert.equal(maven.tool, './mvnw');
  assert.deepEqual(maven.wrapper, ['.mvn/wrapper/', 'mvnw', 'mvnw.cmd']);
  const gradle = commandOf({ ...gradleFiles, gradlew: '' });
  assert.equal(gradle.tool, './gradlew');
  assert.deepEqual(gradle.wrapper, ['gradle/wrapper/', 'gradlew', 'gradlew.bat']);
});

test('no argument holds a character that the Windows command interpreter changes', () => {
  for (const files of [mavenFiles, gradleFiles])
    for (const argument of commandOf(files).args) assert.doesNotMatch(argument, /["%!^&|<>]/u);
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
      "--no-build-cache -Pkotlin.compiler.execution.strategy=in-process check' " +
      "--test-reports '**/build/test-results/*/TEST-*.xml' --test-environment JAVA_HOME",
  ]);
  // The refusal reaches the user inside JSON and must survive a copy from there.
  assert.equal(JSON.stringify(refusal), `"${refusal}"`);
});

test('an Android project is refused, by its plugin, its catalog or its manifest', () => {
  const signs: readonly Readonly<Record<string, string>>[] = [
    { 'app/build.gradle': "plugins { id 'com.android.application' }" },
    { 'gradle/libs.versions.toml': 'android = { id = "com.android.library", version = "9.0.0" }' },
    { 'app/src/main/AndroidManifest.xml': '' },
  ];
  for (const sign of signs) assert.match(refusalOf({ ...gradleFiles, ...sign }), /Android/u);
});

test('a Kotlin Multiplatform project is refused', () => {
  assert.match(
    refusalOf({ ...gradleFiles, 'shared/src/commonTest/kotlin/ATest.kt': '' }),
    /Multiplatform/u,
  );
});

test('a project without unit tests is refused', () => {
  assert.match(refusalOf({ 'pom.xml': '', 'src/main/java/A.java': '' }), /No test/u);
  assert.match(refusalOf({ 'pom.xml': '', 'src/test/java/OrderIT.java': '' }), /No test/u);
  assert.match(refusalOf({ 'build.gradle': '', 'src/test/resources/a.json': '' }), /No test/u);
});
