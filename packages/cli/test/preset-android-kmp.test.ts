// Android and Kotlin Multiplatform unit-test setup (`docs/technologies/java.md`, V1.66).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { requiredModules } from '../src/commands/patterns.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, javaSetupNotes } from '../src/presets/java.ts';
import { git } from './support/gate-world.ts';
import { asksForOne } from './support/ready-line.ts';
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

test('Android project with productFlavors or custom buildTypes and variant test folders refuses naming choices and a copyable line', () => {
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
    'app/src/testDemo/kotlin/DemoTest.kt': '@Test fun demo() {}',
  };
  const flavorRefusal = refusalOf(flavored);
  assert.match(flavorRefusal, /product flavors \(demo, prod\)/u);
  assert.match(
    flavorRefusal,
    /testDemoDebugUnitTest, testDemoReleaseUnitTest, testProdDebugUnitTest, testProdReleaseUnitTest, test/u,
  );
  assert.match(
    flavorRefusal,
    /`temrax init --test-command "gradle .* testDemoDebugUnitTest" --test-reports "\*\*\/build\/test-results\/testDemoDebugUnitTest\/TEST-\*\.xml".*--test-environment ANDROID_HOME/u,
  );
  assert.match(flavorRefusal, /--test-folder/u);
  assert.match(flavorRefusal, /connectedAndroidTest/u);
  assert.equal(JSON.stringify(flavorRefusal), `"${flavorRefusal.replaceAll('"', '\\"')}"`);

  const customType: Files = {
    'settings.gradle.kts': 'include(":app")',
    gradlew: '',
    'gradle/libs.versions.toml': '[plugins]\nandroid-app = "com.android.application:8.9.0"\n',
    'app/build.gradle.kts': [
      'plugins { alias(libs.plugins.android.app) }',
      'android { buildTypes { release {} create("benchmark") {} } }',
    ].join('\n'),
    'app/src/test/java/AppTest.java': '@Test void ok() {}',
    'app/src/testBenchmark/java/BenchTest.java': '@Test void bench() {}',
  };
  const typeRefusal = refusalOf(customType);
  assert.match(typeRefusal, /custom build types \(benchmark\)/u);
  assert.match(typeRefusal, /testDebugUnitTest, testReleaseUnitTest, testBenchmarkUnitTest, test/u);
  assert.match(typeRefusal, /\.\/gradlew .* testDebugUnitTest/u);
  assert.match(typeRefusal, /--test-folder/u);
});

test('Android convention plugins in build-logic declaring flavors trigger variant refusal when variant tests exist', () => {
  const files: Files = {
    'settings.gradle.kts': 'pluginManagement { includeBuild("build-logic") }\ninclude(":app")',
    'build-logic/convention/src/main/kotlin/Flavors.kt':
      'fun configureFlavors() { productFlavors { create("demo") {} } }',
    'app/build.gradle.kts': 'plugins { id("my.android.app") }',
    'app/src/main/AndroidManifest.xml': '<manifest/>',
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
    'app/src/testDemo/kotlin/DemoTest.kt': '@Test fun demo() {}',
  };
  const refusal = refusalOf(files);
  assert.match(refusal, /product flavors \(demo\)/u);
  assert.match(refusal, /testDemoDebugUnitTest/u);
});

test('V1.114 C6: flavored Android projects without variant test folders run test, and untested flavored modules never block KMP or other Android modules', () => {
  // 2dust/v2rayNG shape: productFlavors with unit tests ONLY in src/test.
  const v2rayNG: Files = {
    'settings.gradle.kts': 'include(":app")',
    gradlew: '',
    'app/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'android {',
      '  flavorDimensions.add("distribution")',
      '  productFlavors { create("fdroid") {} create("playstore") {} }',
      '}',
    ].join('\n'),
    'app/src/test/java/com/v2ray/ang/UtilsTest.kt': '@Test fun ok() {}',
  };
  const v2Answer = answerOf(v2rayNG);
  assert.equal(v2Answer.commands.length, 1);
  assert.equal(v2Answer.commands[0]!.args!.at(-1), 'test');
  assert.ok(v2Answer.commands[0]!.reports !== 'stdout');
  assert.equal(v2Answer.commands[0]!.reports[0]!.files, '{module}/build/test-results/*/TEST-*.xml');
  assert.deepEqual(requiredModules(v2Answer.commands[0]!.reports[0]!, Object.keys(v2rayNG)), [
    'app',
  ]);

  // gkd-kit/gkd shape: flavored Android app has NO unit tests; KMP library has androidHostTest + jvmTest.
  const gkd: Files = {
    'settings.gradle.kts': 'include(":gkd-android", ":gkd-app")',
    'gkd-android/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'android { productFlavors { create("gkd") {} create("play") {} } }',
    ].join('\n'),
    'gkd-app/build.gradle.kts': [
      'plugins {',
      '  id("org.jetbrains.kotlin.multiplatform")',
      '  id("com.android.kotlin.multiplatform.library")',
      '}',
      'kotlin { android { withHostTest {} }; jvm() }',
    ].join('\n'),
    'gkd-app/src/commonTest/kotlin/QueryTest.kt': '@Test fun ok() {}',
    'gkd-app/src/androidHostTest/kotlin/DumpTest.kt': '@Test fun ok() {}',
  };
  const gkdAnswer = answerOf(gkd);
  assert.deepEqual(gkdAnswer.commands[0]!.args!.slice(-2), ['testAndroidHostTest', 'jvmTest']);

  // team-spotube/spotube shape: KMP + androidApplication module with flavors and commonTest + jvm().
  const spotube: Files = {
    'settings.gradle.kts': 'include(":composeApp")',
    'composeApp/build.gradle.kts': [
      'plugins {',
      '  id("org.jetbrains.kotlin.multiplatform")',
      '  id("com.android.application")',
      '}',
      'kotlin { androidTarget {}; jvm() }',
      'android { productFlavors { create("nightly") {} create("stable") {} } }',
    ].join('\n'),
    'composeApp/src/commonTest/kotlin/QueueTest.kt': '@Test fun ok() {}',
  };
  const spotubeAnswer = answerOf(spotube);
  assert.deepEqual(spotubeAnswer.commands[0]!.args!.at(-1), 'jvmTest');

  // react-native shape: flavored benchmark module has NO unit tests; unflavored ReactAndroid has src/test.
  const reactNative: Files = {
    'settings.gradle.kts': 'include(":ReactAndroid", ":bench")',
    'bench/build.gradle.kts':
      'plugins { id("com.android.application") }\nandroid { productFlavors { create("hermes") {} create("jsc") {} } buildTypes { create("benchmark") {} } }',
    'ReactAndroid/build.gradle.kts': 'plugins { id("com.android.library") }',
    'ReactAndroid/src/test/java/BridgeTest.java': '@Test void ok() {}',
  };
  const rnAnswer = answerOf(reactNative);
  assert.equal(rnAnswer.commands[0]!.args!.at(-1), 'testDebugUnitTest');

  // komikku-app/anikku shape: custom buildTypes on a tested Android app refuse with testReleaseUnitTest
  // even when tests sit only in src/test (so setup never runs 6 build types unasked).
  const anikku: Files = {
    'settings.gradle.kts': 'include(":app")',
    gradlew: '',
    'app/build.gradle.kts': [
      'plugins { id("com.android.application") }',
      'android { buildTypes { release {} create("preview") {} create("benchmark") {} } }',
    ].join('\n'),
    'app/src/test/java/AppTest.kt': '@Test fun ok() {}',
  };
  const anikkuRefusal = refusalOf(anikku);
  assert.match(anikkuRefusal, /custom build types \(benchmark, preview\)/u);
  assert.match(anikkuRefusal, /testDebugUnitTest, testReleaseUnitTest, testBenchmarkUnitTest/u);

  // Kashif-E/Kamera shape: custom buildType on untested Android sample + precompiled build-logic
  // convention plugin declaring KMP jvm("desktop") with src/desktopTest.
  const kamera: Files = {
    'settings.gradle.kts':
      'pluginManagement { includeBuild("build-logic") }\ninclude(":Sample", ":cameraK")',
    gradlew: '',
    'build-logic/src/main/kotlin/camerak.kmp-library.gradle.kts':
      'plugins { id("org.jetbrains.kotlin.multiplatform") }\nkotlin { jvm("desktop") }',
    'Sample/build.gradle.kts':
      'plugins { id("com.android.application") }\nandroid { buildTypes { create("benchmark") {} } }',
    'cameraK/build.gradle.kts': 'plugins { id("camerak.kmp-library") }',
    'cameraK/src/desktopTest/kotlin/DesktopCameraTest.kt': '@Test fun ok() {}',
  };
  const kameraAnswer = answerOf(kamera);
  assert.equal(kameraAnswer.commands[0]!.args!.at(-1), 'desktopTest');

  // READING-597 M1: flavors or custom buildTypes in an external script applied via `apply from:`
  // must still be seen so setup never emits non-existent `testDebugUnitTest`.
  const applyFromFlavors: Files = {
    'settings.gradle': "include ':app'",
    'flavors.gradle': "android { flavorDimensions 'store'; productFlavors { fdroid {}; play {} } }",
    'app/build.gradle':
      'plugins { id "com.android.application" }\napply from: "$rootDir/flavors.gradle"\n',
    'app/src/test/java/x/ATest.kt': '@Test fun ok() {}',
  };
  const applyFromAnswer = answerOf(applyFromFlavors);
  assert.equal(applyFromAnswer.commands[0]!.args!.at(-1), 'test');
  assert.notEqual(applyFromAnswer.commands[0]!.args!.at(-1), 'testDebugUnitTest');

  const applyFromCustomType: Files = {
    ...applyFromFlavors,
    'flavors.gradle':
      "android { flavorDimensions 'store'; productFlavors { fdroid {}; play {} }; buildTypes { staging {} } }",
  };
  const applyFromRefusal = refusalOf(applyFromCustomType);
  assert.match(applyFromRefusal, /product flavors \(fdroid, play\)/u);
  assert.match(applyFromRefusal, /custom build types \(staging\)/u);

  // READING-597 M1: an unreadable or dynamic `apply from:` script means "unknown" and refuses
  // naming the script expression / file path instead of guessing testDebugUnitTest.
  const dynamicApply: Files = {
    'settings.gradle': "include ':app'",
    'app/build.gradle':
      'plugins { id "com.android.application" }\napply from: project.ext.sharedScript\n',
    'app/src/test/java/x/ATest.kt': '@Test fun ok() {}',
  };
  const dynamicRefusal = refusalOf(dynamicApply);
  assert.match(dynamicRefusal, /project\.ext\.sharedScript/u);
  assert.match(dynamicRefusal, /app\/build\.gradle/u);

  const unreadableApplied = commands({
    paths: Object.keys(applyFromFlavors).sort(),
    read: (path) => (path === 'flavors.gradle' ? null : (applyFromFlavors[path] ?? null)),
  });
  assert.ok(typeof unreadableApplied === 'string');
  assert.match(unreadableApplied, /"flavors\.gradle"/u);

  // READING-597 P2 (Genymobile/scrcpy shape): `$project.rootDir`, `${project.rootDir}`,
  // `$rootProject.rootDir`, and `${rootProject.rootDir}` resolve tracked scripts without refusing.
  for (const expr of [
    '"$project.rootDir/config/android-checkstyle.gradle"',
    '"${project.rootDir}/config/android-checkstyle.gradle"',
    '"$rootProject.rootDir/config/android-checkstyle.gradle"',
    '"${rootProject.rootDir}/config/android-checkstyle.gradle"',
  ]) {
    const scrcpy: Files = {
      'settings.gradle': "include ':server'",
      'config/android-checkstyle.gradle': 'apply plugin: "checkstyle"\n',
      'server/build.gradle': `plugins { id "com.android.application" }\napply from: ${expr}\n`,
      'server/src/test/java/x/ServerTest.java': '@Test void ok() {}',
    };
    assert.equal(answerOf(scrcpy).commands[0]!.args!.at(-1), 'testDebugUnitTest', expr);
  }

  // READING-597 S4: `init` prints a note explaining that `test` runs every variant and reports
  // each test class once per variant (plus the Android worktree note when local.properties is untracked).
  const s4Notes = javaSetupNotes(
    applyFromAnswer.commands,
    Object.keys(applyFromFlavors),
    (path) => applyFromFlavors[path] ?? null,
  );
  assert.equal(s4Notes.length, 2);
  assert.match(s4Notes[0]!, /every Android variant/u);
  assert.match(s4Notes[0]!, /--test-command/u);
  assert.match(s4Notes[1]!, /ANDROID_HOME.*local\.properties/u);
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

test('mixed repository: green Node root plus flavored Android subfolder with variant tests refuses instead of silently skipping Android', async (t) => {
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
    'mobile/app/src/testFree/kotlin/FreeTest.kt': '@Test fun free() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /product flavors \(free\).*testFreeDebugUnitTest/u);
  asksForOne(answer.message);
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

test('V1.143: Gradle includeBuild listed in notRun is excluded from report modules, and dynamic includeBuild refuses', () => {
  // mockito/mockito shape: mixed Android + pure-JVM Gradle build with pluginManagement
  // includeBuild("build-logic") whose nested convention subproject holds tests.
  const mockitoShape: Files = {
    'settings.gradle.kts': [
      'pluginManagement {',
      '  includeBuild("build-logic")',
      '}',
      'include(":mockito-core", ":mockito-integration-tests:android-tests")',
    ].join('\n'),
    gradlew: '',
    'build-logic/conventions/src/main/kotlin/mockito.test-conventions.gradle.kts':
      'plugins { id("java") }',
    'build-logic/conventions/src/test/kotlin/JUnitCompatibilityTest.kt': '@Test fun ok() {}',
    'mockito-core/build.gradle.kts': 'plugins { id("java-library") }',
    'mockito-core/src/test/java/org/mockito/CoreTest.java': '@Test void ok() {}',
    'mockito-integration-tests/android-tests/build.gradle.kts':
      'plugins { id("com.android.application") }',
    'mockito-integration-tests/android-tests/src/test/java/org/mockito/AndroidUnitTest.java':
      '@Test void ok() {}',
    'mockito-integration-tests/android-tests/src/androidTest/java/org/mockito/DeviceTest.java':
      '@Test void device() {}',
  };
  const answer = answerOf(mockitoShape);
  assert.equal(answer.commands.length, 1);
  const [cmd] = answer.commands;
  assert.ok(cmd!.reports !== 'stdout');
  assert.equal(cmd!.reports[0]!.files, '{module}/build/test-results/testDebugUnitTest/TEST-*.xml');
  assert.equal(cmd!.reports[1]!.files, '{module}/build/test-results/test/TEST-*.xml');
  assert.ok(cmd!.reports[0]!.modules?.includes('!build-logic'));
  assert.ok(cmd!.reports[1]!.modules?.includes('!build-logic'));
  assert.deepEqual(requiredModules(cmd!.reports[0]!, Object.keys(mockitoShape)), [
    'mockito-integration-tests/android-tests',
  ]);
  assert.deepEqual(requiredModules(cmd!.reports[1]!, Object.keys(mockitoShape)), ['mockito-core']);
  assert.ok(
    answer.notRun?.some(
      (entry) =>
        entry.folder === 'build-logic' &&
        entry.file === 'settings.gradle.kts' &&
        entry.reason.includes('includeBuild'),
    ),
  );

  // buildSrc tests run under `test`, never `testDebugUnitTest`: exclude buildSrc from
  // testDebugUnitTest while keeping it required for `test/TEST-*.xml`.
  const withBuildSrc: Files = {
    'settings.gradle.kts': 'include(":app", ":core")',
    'buildSrc/src/test/kotlin/ConventionTest.kt': '@Test fun ok() {}',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }',
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
    'core/build.gradle.kts': 'plugins { kotlin("jvm") }',
    'core/src/test/kotlin/CoreTest.kt': '@Test fun ok() {}',
  };
  const buildSrcAnswer = answerOf(withBuildSrc);
  const [buildSrcCmd] = buildSrcAnswer.commands;
  assert.ok(buildSrcCmd!.reports !== 'stdout');
  assert.deepEqual(requiredModules(buildSrcCmd!.reports[0]!, Object.keys(withBuildSrc)), ['app']);
  assert.deepEqual(requiredModules(buildSrcCmd!.reports[1]!, Object.keys(withBuildSrc)), [
    'buildSrc',
    'core',
  ]);
  assert.ok(!buildSrcAnswer.notRun?.some((entry) => entry.folder === 'buildSrc'));

  // READING-635 Point 1: Android-only project with buildSrc tests excludes buildSrc from
  // testDebugUnitTest AND names buildSrc under notRun instead of dropping it silently.
  const androidOnlyWithBuildSrc: Files = {
    'settings.gradle.kts': 'include(":app")',
    'buildSrc/build.gradle.kts': 'plugins { `kotlin-dsl` }',
    'buildSrc/src/test/kotlin/ConventionTest.kt': '@Test fun ok() {}',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }',
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
  };
  const androidBuildSrcAnswer = answerOf(androidOnlyWithBuildSrc);
  assert.ok(androidBuildSrcAnswer.commands[0]!.reports !== 'stdout');
  assert.deepEqual(
    requiredModules(
      androidBuildSrcAnswer.commands[0]!.reports[0]!,
      Object.keys(androidOnlyWithBuildSrc),
    ),
    ['app'],
  );
  assert.ok(
    androidBuildSrcAnswer.notRun?.some(
      (entry) =>
        entry.folder === 'buildSrc' &&
        entry.file === 'buildSrc/build.gradle.kts' &&
        entry.reason.includes('testDebugUnitTest'),
    ),
    JSON.stringify(androidBuildSrcAnswer.notRun),
  );

  // READING-635 Should 1: `includeBuild(file("build-logic"))` literal form is parsed like `includeBuild("build-logic")`.
  const fileLiteralIncludeBuild: Files = {
    ...mockitoShape,
    'settings.gradle.kts':
      'pluginManagement { includeBuild(file("build-logic")) }\ninclude(":mockito-core", ":mockito-integration-tests:android-tests")',
  };
  const fileLiteralAnswer = answerOf(fileLiteralIncludeBuild);
  assert.equal(fileLiteralAnswer.commands.length, 1);
  assert.ok(fileLiteralAnswer.commands[0]!.reports !== 'stdout');
  assert.ok(fileLiteralAnswer.commands[0]!.reports[0]!.modules?.includes('!build-logic'));
  assert.ok(fileLiteralAnswer.notRun?.some((entry) => entry.folder === 'build-logic'));

  // READING-635 Should 1: dynamic `includeBuild(name)` whose build holds NO tests (every tested
  // folder is declared in settings.gradle) keeps setting up cleanly like main instead of refusing.
  const dynamicWithoutTests: Files = {
    'settings.gradle.kts': 'pluginManagement { includeBuild(extraBuild) }\ninclude(":app")',
    'build-logic/conventions/src/main/kotlin/Plugin.kt': 'class Plugin',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }',
    'app/src/test/kotlin/AppTest.kt': '@Test fun ok() {}',
  };
  const dynamicNoTestsAnswer = answerOf(dynamicWithoutTests);
  assert.equal(dynamicNoTestsAnswer.commands.length, 1);
  assert.ok(dynamicNoTestsAnswer.commands[0]!.reports !== 'stdout');
  assert.deepEqual(
    requiredModules(
      dynamicNoTestsAnswer.commands[0]!.reports[0]!,
      Object.keys(dynamicWithoutTests),
    ),
    ['app'],
  );

  // Refusal twin 1: dynamic includeBuild expression with unaccounted tests cannot be resolved
  // statically and must refuse.
  for (const line of ['includeBuild(extraBuild)', 'includeBuild("$logicDir")']) {
    const dynamicTwin: Files = {
      ...mockitoShape,
      'settings.gradle.kts': `pluginManagement { ${line} }\ninclude(":mockito-core", ":mockito-integration-tests:android-tests")`,
    };
    const refusal = refusalOf(dynamicTwin);
    assert.match(refusal, /dynamic includeBuild/u, line);
    assert.match(refusal, /settings\.gradle\.kts/u, line);
    assert.match(refusal, /--test-command/u, line);
    assert.match(refusal, /--test-folder/u, line);
  }

  // Refusal twin 2: when only the unrun includeBuild (and device tests) hold tests, no command is emitted.
  const onlyIncludedTests: Files = {
    'settings.gradle.kts': 'pluginManagement { includeBuild("build-logic") }\ninclude(":app")',
    'build-logic/conventions/src/test/kotlin/JUnitCompatibilityTest.kt': '@Test fun ok() {}',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }',
    'app/src/androidTest/java/DeviceTest.java': '@Test void device() {}',
  };
  const emptyAnswer = answerOf(onlyIncludedTests);
  assert.deepEqual(emptyAnswer.commands, []);
  assert.ok(emptyAnswer.notRun?.some((entry) => entry.folder === 'build-logic'));

  // Literal prose mentioning includeBuild inside a string does not trigger a false dynamic refusal.
  const proseInSettings: Files = {
    ...mockitoShape,
    'settings.gradle.kts': [
      'pluginManagement { includeBuild("build-logic") }',
      'println("note about includeBuild usage")',
      'include(":mockito-core", ":mockito-integration-tests:android-tests")',
    ].join('\n'),
  };
  assert.equal(answerOf(proseInSettings).commands.length, 1);

  // Wired includeBuild (asked in build.gradle.kts -> not in notRun) is NOT silently excluded.
  const wiredIncluded: Files = {
    ...mockitoShape,
    'build.gradle.kts':
      'tasks.named("check") { dependsOn(gradle.includedBuild("build-logic").task(":check")) }',
  };
  const wiredAnswer = answerOf(wiredIncluded);
  assert.ok(wiredAnswer.commands[0]!.reports !== 'stdout');
  assert.ok(
    requiredModules(wiredAnswer.commands[0]!.reports[1]!, Object.keys(wiredIncluded)).includes(
      'build-logic/conventions',
    ),
  );
});
