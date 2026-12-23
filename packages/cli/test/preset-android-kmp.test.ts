// Android and Kotlin Multiplatform unit-test setup (`docs/technologies/java.md`, V1.66).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { requiredModules } from '../src/commands/patterns.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/java.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

type Files = Readonly<Record<string, string>>;

const project = (files: Files) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

function answerOf(files: Files) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', `expected an answer, got refusal: ${String(answer)}`);
  return answer;
}

function refusalOf(files: Files): string {
  const answer = commands(project(files));
  assert.ok(typeof answer === 'string', 'expected a refusal');
  return answer;
}

test('Android default debug/release project configures testDebugUnitTest and names androidTest', () => {
  const files: Files = {
    'settings.gradle': 'include ":app"',
    gradlew: '',
    'gradlew.bat': '',
    'gradle/wrapper/gradle-wrapper.jar': '',
    'app/build.gradle': [
      "apply plugin: 'com.android.application'",
      'android {',
      '  buildTypes {',
      '    release { minifyEnabled false }',
      '  }',
      '}',
    ].join('\n'),
    'app/src/main/AndroidManifest.xml': '<manifest/>',
    'app/src/test/java/org/example/ExampleUnitTest.java': '@Test public void adds() {}',
    'app/src/androidTest/java/org/example/ExampleInstrumentedTest.java':
      '@Test public void usesAppContext() {}',
  };
  const answer = answerOf(files);
  assert.equal(answer.commands.length, 1);
  const [command] = answer.commands;
  assert.equal(command!.tool, './gradlew');
  assert.deepEqual(command!.wrapper, ['gradle/wrapper/', 'gradlew', 'gradlew.bat']);
  assert.equal(command!.args!.at(-1), 'testDebugUnitTest');
  assert.ok(command!.args!.includes('-Pkotlin.project.persistent.dir={reports}'));
  assert.deepEqual(answer.environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
  ]);
  assert.ok(command!.reports !== 'stdout');
  assert.equal(
    command!.reports[0]!.files,
    '{module}/build/test-results/testDebugUnitTest/TEST-*.xml',
  );
  assert.deepEqual(requiredModules(command!.reports[0]!, Object.keys(files)), ['app']);
  assert.deepEqual(answer.notRun, [
    {
      folder: 'app',
      file: 'app/build.gradle',
      reason:
        'has device tests in "src/androidTest" (connectedAndroidTest needs a device or emulator and is not run)',
    },
  ]);
  for (const arg of command!.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
});

test('Android version catalog alias and mixed pure-JVM module run in one command with per-module reports', () => {
  const files: Files = {
    'settings.gradle.kts': 'include(":app", ":core:domain")',
    'build.gradle.kts': 'plugins { alias(libs.plugins.android.application) apply false }',
    'gradle/libs.versions.toml':
      '[plugins]\nandroid-application = { id = "com.android.application", version = "9.1.0" }\n',
    'app/build.gradle.kts': [
      'plugins { alias(libs.plugins.android.application) }',
      'android { buildTypes { getByName("debug") {} getByName("release") {} } }',
    ].join('\n'),
    'app/src/test/kotlin/example/AppTest.kt': '@Test fun works() {}',
    'core/domain/build.gradle.kts': 'plugins { kotlin("jvm") }',
    'core/domain/src/test/kotlin/example/DomainTest.kt': '@Test fun computes() {}',
  };
  const answer = answerOf(files);
  assert.equal(answer.commands.length, 1);
  const [command] = answer.commands;
  assert.deepEqual(command!.args!.slice(-2), ['testDebugUnitTest', ':core:domain:test']);
  assert.ok(command!.reports !== 'stdout');
  assert.equal(
    command!.reports[0]!.files,
    '{module}/build/test-results/testDebugUnitTest/TEST-*.xml',
  );
  assert.deepEqual(requiredModules(command!.reports[0]!, Object.keys(files)), ['app']);
  assert.equal(command!.reports[1]!.files, '{module}/build/test-results/test/TEST-*.xml');
  assert.deepEqual(requiredModules(command!.reports[1]!, Object.keys(files)), ['core/domain']);
});

test('Android project with productFlavors or custom buildTypes refuses naming choices and a copyable line', () => {
  const flavored: Files = {
    'settings.gradle.kts': 'include(":app")',
    'app/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'android {',
      '  flavorDimensions += "env"',
      '  productFlavors { create("demo") {} create("prod") {} }',
      '}',
    ].join('\n'),
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
  };
  const flavorRefusal = refusalOf(flavored);
  assert.match(flavorRefusal, /product flavors \(demo, prod\)/u);
  assert.match(flavorRefusal, /testDemoDebugUnitTest, testProdDebugUnitTest, test/u);
  assert.match(
    flavorRefusal,
    /`temrax init --test-command 'gradle .* testDemoDebugUnitTest' --test-reports '\*\*\/build\/test-results\/testDemoDebugUnitTest\/TEST-\*\.xml'.*--test-environment ANDROID_HOME/u,
  );
  assert.match(flavorRefusal, /connectedAndroidTest/u);
  assert.equal(JSON.stringify(flavorRefusal), `"${flavorRefusal}"`);

  const customType: Files = {
    'settings.gradle.kts': 'include(":app")',
    gradlew: '',
    'gradle/libs.versions.toml': '[plugins]\nandroid-app = "com.android.application:8.9.0"\n',
    'app/build.gradle.kts': [
      'plugins { alias(libs.plugins.android.app) }',
      'android { buildTypes { release {} create("benchmark") {} } }',
    ].join('\n'),
    'app/src/test/java/AppTest.java': '@Test void ok() {}',
  };
  const typeRefusal = refusalOf(customType);
  assert.match(typeRefusal, /custom build types \(benchmark\)/u);
  assert.match(typeRefusal, /testDebugUnitTest, testBenchmarkUnitTest, test/u);
  assert.match(typeRefusal, /\.\/gradlew .* testDebugUnitTest/u);
});

test('Android convention plugins in build-logic declaring flavors trigger variant refusal', () => {
  const files: Files = {
    'settings.gradle.kts': 'pluginManagement { includeBuild("build-logic") }\ninclude(":app")',
    'build-logic/convention/src/main/kotlin/Flavors.kt':
      'fun configureFlavors() { productFlavors { create("demo") {} } }',
    'app/build.gradle.kts': 'plugins { id("my.android.app") }',
    'app/src/main/AndroidManifest.xml': '<manifest/>',
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
  };
  const refusal = refusalOf(files);
  assert.match(refusal, /product flavors \(demo\)/u);
  assert.match(refusal, /testDemoDebugUnitTest/u);
});

test('Android project with only device tests or com.android.test returns no command and names notRun', () => {
  const files: Files = {
    'settings.gradle.kts': 'include(":app", ":macrobenchmark")',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }',
    'app/src/androidTest/kotlin/UiTest.kt': '@Test fun shows() {}',
    'macrobenchmark/build.gradle.kts': 'plugins { id("com.android.test") }',
    'macrobenchmark/src/main/kotlin/StartupBench.kt': '@Test fun starts() {}',
  };
  const answer = answerOf(files);
  assert.deepEqual(answer.commands, []);
  assert.equal(answer.notRun?.length, 2);
  assert.match(answer.notRun![0]!.reason, /connectedAndroidTest/u);
  assert.match(answer.notRun![1]!.reason, /com\.android\.test/u);
});

test('Kotlin Multiplatform configures jvmTest, testAndroidHostTest, and names non-JVM targets under notRun', () => {
  const files: Files = {
    'settings.gradle.kts': 'include(":shared")',
    'gradle/libs.versions.toml': [
      '[plugins]',
      'kotlinMultiplatform = { id = "org.jetbrains.kotlin.multiplatform", version = "2.3.0" }',
      'androidKmp = { id = "com.android.kotlin.multiplatform.library", version = "9.1.0" }',
    ].join('\n'),
    'shared/build.gradle.kts': [
      'plugins {',
      '  alias(libs.plugins.kotlinMultiplatform)',
      '  alias(libs.plugins.androidKmp)',
      '}',
      'kotlin {',
      '  jvm()',
      '  iosArm64()',
      '  androidLibrary {',
      '    withHostTest {}',
      '    withDeviceTest {}',
      '  }',
      '}',
    ].join('\n'),
    'shared/src/commonTest/kotlin/MathTest.kt': '@Test fun adds() {}',
    'shared/src/iosTest/kotlin/IosMathTest.kt': '@Test fun iosAdds() {}',
    'shared/src/androidDeviceTest/kotlin/DeviceTest.kt': '@Test fun onDevice() {}',
  };
  const answer = answerOf(files);
  assert.equal(answer.commands.length, 1);
  const [command] = answer.commands;
  assert.deepEqual(command!.args!.slice(-2), ['testAndroidHostTest', 'jvmTest']);
  assert.deepEqual(answer.environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
  ]);
  assert.ok(command!.reports !== 'stdout');
  assert.equal(
    command!.reports[0]!.files,
    '{module}/build/test-results/testAndroidHostTest/TEST-*.xml',
  );
  assert.deepEqual(requiredModules(command!.reports[0]!, Object.keys(files)), ['shared']);
  assert.equal(command!.reports[1]!.files, '{module}/build/test-results/jvmTest/TEST-*.xml');
  assert.deepEqual(requiredModules(command!.reports[1]!, Object.keys(files)), ['shared']);
  assert.deepEqual(
    answer.notRun?.map(({ folder, reason }) => [folder, reason]),
    [
      [
        'shared',
        'has device tests in "src/androidDeviceTest" (connectedAndroidTest needs a device or emulator and is not run)',
      ],
      [
        'shared',
        'has platform tests in "src/iosTest" that the unit test command does not run on every host',
      ],
    ],
  );
});

test('mixed repository: green Node root plus flavored Android subfolder refuses instead of silently skipping Android', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'mixed');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'mobile/settings.gradle.kts': 'include(":app")',
    'mobile/app/build.gradle.kts':
      'plugins { id("com.android.application") }\nandroid { productFlavors { create("free") {} } }',
    'mobile/app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
    'mobile/app/src/test/kotlin/OtherTest.kt': '@Test fun ok2() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /product flavors \(free\).*testFreeDebugUnitTest/u);
});

test('React Native layout: green Node root plus android/ without unit tests configures Node and names androidTest', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'react-native-app');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'android/settings.gradle': 'include ":app"',
    'android/app/build.gradle': "plugins { id 'com.android.application' }",
    'android/app/src/main/AndroidManifest.xml': '<manifest/>',
    'android/app/src/androidTest/java/example/DeviceTest.java': '@Test public void boots() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.passed);
  const answer = JSON.parse(lines.at(-1)!) as {
    commands?: readonly { name: string }[];
    notRun?: readonly { technology: string; folder: string; file: string; reason: string }[];
  };
  assert.deepEqual(answer.notRun, [
    {
      technology: 'Java or Kotlin',
      folder: 'android/app',
      file: 'android/app/build.gradle',
      reason:
        'has device tests in "src/androidTest" (connectedAndroidTest needs a device or emulator and is not run)',
    },
  ]);
});
