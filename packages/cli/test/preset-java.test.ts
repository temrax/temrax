// The preset for Java and Kotlin: what it answers for tracked files, and what the base decides for
// real reports of Maven 3.10.3 and Gradle 9.9.4 (`docs/technologies/java.md`).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { requiredModules } from '../src/commands/patterns.ts';
import { checkCommands } from '../src/commands/setup.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, javaSetupNotes, markers } from '../src/presets/java.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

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
      ['{module}/target/*-reports/TEST-*.xml', false],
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
    '-Pkotlin.project.persistent.dir={reports}',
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

/** The folders that must have a report, for each place of the command. */
const requiredBy = (files: Readonly<Record<string, string>>) =>
  placesOf(commandOf(files)).map((place) => requiredModules(place, Object.keys(files)));

test('a module needs a report wherever the build finds its Kotlin tests', () => {
  const taxTest = 'class TaxTest { @Test fun rounds() {} }';
  const billing = { 'billing/src/test/java/InvoiceTest.java': '' };
  // Surefire looks at the class, so a file of any name can hold a test.
  const maven = { 'pom.xml': '', ...billing, 'tax/src/test/kotlin/Checks.kt': taxTest };
  assert.deepEqual(requiredBy(maven), [['billing'], [], ['tax']]);
  assert.deepEqual(requiredBy({ 'pom.xml': '', ...billing, 'tax/src/test/java/TaxTest.kt': '' }), [
    ['billing', 'tax'],
    [],
    ['tax'],
  ]);
  const gradle = { 'build.gradle': '', ...billing, 'tax/src/test/java/Checks.kt': taxTest };
  assert.deepEqual(requiredBy(gradle), [['billing', 'tax'], []]);
  // Such a file alone is enough for a command.
  for (const build of ['pom.xml', 'build.gradle'])
    for (const folder of ['java', 'kotlin'])
      assert.ok(commandOf({ [build]: '', [`src/test/${folder}/Checks.kt`]: taxTest }));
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
    'temrax init --test-command "mvn --batch-mode --no-transfer-progress --fail-at-end ' +
      '-Dkotlin.compiler.daemon=false -Dmaven.build.cache.enabled=false clean verify" ' +
      '--test-reports "**/target/*-reports/TEST-*.xml" --test-environment JAVA_HOME ' +
      '--test-environment MAVEN_USER_HOME --test-environment MVNW_REPOURL',
    'temrax init --test-command "./gradlew --no-daemon --console=plain --continue ' +
      '--no-build-cache -Pkotlin.compiler.execution.strategy=in-process ' +
      '-Pkotlin.project.persistent.dir={reports} check" ' +
      '--test-reports "**/build/test-results/*/TEST-*.xml" --test-environment JAVA_HOME ' +
      '--test-environment GRADLE_USER_HOME',
  ]);
  assert.match(refusal, /--test-folder/u);
  assert.equal(JSON.stringify(refusal), `"${refusal.replaceAll('"', '\\"')}"`);
});

test('an Android project configures unit tests by plugin, catalog, or manifest', () => {
  const withTests = { 'app/src/test/java/AppTest.java': '' };
  const signs: readonly Readonly<Record<string, string>>[] = [
    { 'app/build.gradle': "plugins { id 'com.android.application' }", ...withTests },
    {
      'gradle/libs.versions.toml':
        '[plugins]\nandroid = { id = "com.android.library", version = "9.0.0" }',
      'app/build.gradle.kts': 'plugins { alias(libs.plugins.android) }',
      ...withTests,
    },
    { 'app/src/main/AndroidManifest.xml': '', ...withTests },
  ];
  for (const sign of signs) {
    const command = commandOf({ ...gradleFiles, ...sign });
    assert.ok(command.args!.includes('testDebugUnitTest'));
    assert.ok(command.environment.includes('ANDROID_HOME'));
  }
});

test('a Kotlin Multiplatform project configures jvmTest when declared or refuses when opaque', () => {
  const configured = commandOf({
    'settings.gradle.kts': 'include("shared")',
    'shared/build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm() }',
    'shared/src/commonTest/kotlin/ATest.kt': '',
  });
  assert.equal(configured.args!.at(-1), 'jvmTest');

  const opaqueSigns: readonly Readonly<Record<string, string>>[] = [
    { 'shared/src/commonTest/kotlin/ATest.kt': '' },
    {
      'shared/build.gradle': "apply plugin: 'org.jetbrains.kotlin.multiplatform'",
      'shared/src/commonTest/kotlin/ATest.kt': '',
    },
  ];
  for (const sign of opaqueSigns)
    assert.match(
      refusalOf({ ...gradleFiles, ...sign }),
      /Multiplatform.*jvmTest.*allTests.*--test-command.*--test-reports/u,
    );
});

test('a library of Android or a plugin in a comment does not stop a JVM build', () => {
  const texts = [
    "dependencies { implementation 'com.android.tools:sdklib:31.0.0' }",
    'plugins {\n  // id("com.android.application")\n  java\n}',
    '/*\n * kotlin("multiplatform")\n */\nplugins { java }',
  ];
  for (const text of texts)
    assert.equal(commandOf({ ...gradleFiles, 'billing/build.gradle.kts': text }).tool, 'gradle');
});

test('a project without unit tests gets no command', () => {
  const untested: readonly Readonly<Record<string, string>>[] = [
    { 'pom.xml': '', 'src/main/java/A.java': '' },
    { 'pom.xml': '', 'src/test/java/OrderIT.java': '' },
    { 'pom.xml': '', 'src/test/kotlin/OrderIT.kt': 'class OrderIT' },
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

test('a module with tests but without a report is no proof', () => {
  // Maven ran with the unit tests switched off: exit code 0 and only an integration test.
  const { failed, problems } = judged('maven-module-without-report', mavenFiles);
  assert.deepEqual(failed, []);
  // No unit test report at all, none of billing, none of tax, and tax has none of either plugin.
  assert.equal(problems.length, 4);
  assert.match(problems.join(' '), /No report at.*"!billing".*"!tax"/u);
  // The same reports prove a project whose module without a report has no tests.
  const { 'tax/src/test/kotlin/example/tax/VatTest.kt': _, ...withoutTax } = mavenFiles;
  assert.deepEqual(judged('maven-green', withoutTax).problems, []);
});

test('Gradle excludes modules omitted from static settings.gradle(.kts) and names conditional or dynamic ones', () => {
  // Real resilience4j v2.4.0 shape: static settings.gradle omits legacy modules that still hold src/test/.
  const resilience4j: Readonly<Record<string, string>> = {
    'settings.gradle': [
      "rootProject.name = 'resilience4j'",
      "include 'resilience4j-core'",
      "include 'resilience4j-retry'",
      "include ':platform:plugin'",
      "include ':custom'",
      "project(':custom').projectDir = file('nested/custom-dir')",
      "// include 'resilience4j-spring'",
    ].join('\n'),
    'build.gradle': '',
    'resilience4j-core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'resilience4j-retry/src/test/java/RetryTest.java': '@Test void ok() {}',
    'platform/plugin/src/test/java/PluginTest.java': '@Test void ok() {}',
    'nested/custom-dir/src/test/java/CustomTest.java': '@Test void ok() {}',
    'buildSrc/src/test/groovy/ConventionTest.groovy': 'class ConventionTest {}',
    'resilience4j-spring/src/test/java/SpringTest.java': '@Test void ok() {}',
    'resilience4j-spring-boot2/src/test/java/Boot2Test.java': '@Test void ok() {}',
    'resilience4j-spring-cloud2/src/test/java/Cloud2Test.java': '@Test void ok() {}',
  };
  const r4jAnswer = commands(project(resilience4j));
  assert.ok(typeof r4jAnswer !== 'string');
  assert.equal(r4jAnswer.commands.length, 1);
  assert.deepEqual(requiredBy(resilience4j), [
    ['buildSrc', 'nested/custom-dir', 'platform/plugin', 'resilience4j-core', 'resilience4j-retry'],
    [],
  ]);
  assert.deepEqual(r4jAnswer.notRun, [
    {
      folder: 'resilience4j-spring',
      file: 'settings.gradle',
      reason: 'does not include this module',
    },
    {
      folder: 'resilience4j-spring-boot2',
      file: 'settings.gradle',
      reason: 'does not include this module',
    },
    {
      folder: 'resilience4j-spring-cloud2',
      file: 'settings.gradle',
      reason: 'does not include this module',
    },
  ]);

  // Kotlin settings.gradle.kts with multi-line include and File(rootDir, ...) remapping.
  const kts: Readonly<Record<string, string>> = {
    'settings.gradle.kts': [
      'include(',
      '  ":core",',
      '  ":remapped",',
      ')',
      'project(":remapped").projectDir = File(rootDir, "modules/remapped")',
    ].join('\n'),
    'core/src/test/kotlin/CoreTest.kt': '',
    'modules/remapped/src/test/kotlin/RemappedTest.kt': '',
    'retired/src/test/kotlin/RetiredTest.kt': '',
  };
  const ktsAnswer = commands(project(kts));
  assert.ok(typeof ktsAnswer !== 'string');
  assert.deepEqual(requiredBy(kts), [['core', 'modules/remapped'], []]);
  assert.deepEqual(ktsAnswer.notRun, [
    { folder: 'retired', file: 'settings.gradle.kts', reason: 'does not include this module' },
  ]);

  // When every test folder is omitted by static settings.gradle, no command is emitted.
  const allOmitted = commands(
    project({
      'settings.gradle': "include 'api'",
      'legacy/src/test/java/LegacyTest.java': '@Test void ok() {}',
    }),
  );
  assert.ok(typeof allOmitted !== 'string');
  assert.deepEqual(allOmitted.commands, []);
  assert.deepEqual(allOmitted.notRun, [
    { folder: 'legacy', file: 'settings.gradle', reason: 'does not include this module' },
  ]);

  // Conditional includes are excluded from required modules AND explicitly named in notRun;
  // when a conditional module DOES run and fails, judgeReports still catches its red XML.
  const conditional: Readonly<Record<string, string>> = {
    'settings.gradle': [
      'if (providers.environmentVariable("CI").present)',
      '  println("ci")',
      "include 'billing'",
      'if (JavaVersion.current() < JavaVersion.VERSION_21) {',
      "  include 'tax'",
      '}',
      "if (providers.environmentVariable('EXTRA').present) include 'extra'",
    ].join('\n'),
    'billing/src/test/java/example/billing/InvoiceTest.java': '',
    'tax/src/test/kotlin/example/tax/VatTest.kt': '',
    'extra/src/test/java/ExtraTest.java': '',
  };
  const condAnswer = commands(project(conditional));
  assert.ok(typeof condAnswer !== 'string');
  assert.deepEqual(requiredBy(conditional), [['billing'], []]);
  assert.deepEqual(condAnswer.notRun, [
    {
      folder: 'extra',
      file: 'settings.gradle',
      reason: 'includes this module only conditionally, so it may not run',
    },
    {
      folder: 'tax',
      file: 'settings.gradle',
      reason: 'includes this module only conditionally, so it may not run',
    },
  ]);
  // If tax DID run and failed (gradle-red-exit-0), judgeReports still fails on its XML report.
  assert.deepEqual(judged('gradle-red-exit-0', conditional).failed, [
    'example.billing.InvoiceTest multiplies()',
  ]);

  // Dynamic settings.gradle (loops / variables / apply from) NEVER silently leaves out modules.
  for (const [label, script] of [
    ['each loop', 'file(\'modules\').listFiles().each { include ":${it.name}" }'],
    ['apply from', "apply from: 'modules.gradle'"],
    ['variable include', 'def mods = ["billing", "tax"]\ninclude(mods)'],
    ['dynamic projectDir', 'include(":billing")\nproject(":billing").projectDir = file(customDir)'],
  ] as const) {
    const dynFiles: Readonly<Record<string, string>> = {
      'settings.gradle': script,
      'billing/src/test/java/BillingTest.java': '',
      'tax/src/test/java/TaxTest.java': '',
    };
    const dynAnswer = commands(project(dynFiles));
    assert.ok(typeof dynAnswer !== 'string', label);
    assert.deepEqual(requiredBy(dynFiles), [['billing', 'tax'], []], label);
    assert.equal(dynAnswer.notRun, undefined, label);
  }

  // An unasked includeBuild with unit tests is excluded from required modules without duplicating notRun.
  const withIncludeBuild: Readonly<Record<string, string>> = {
    'settings.gradle': "include 'billing'\nincludeBuild('codegen')",
    'billing/src/test/java/BillingTest.java': '@Test void ok() {}',
    'codegen/src/test/java/PluginTest.java': '@Test void ok() {}',
  };
  const ibAnswer = commands(project(withIncludeBuild));
  assert.ok(typeof ibAnswer !== 'string');
  assert.deepEqual(requiredBy(withIncludeBuild), [['billing'], []]);
  assert.deepEqual(ibAnswer.notRun, [
    {
      folder: 'codegen',
      file: 'settings.gradle',
      reason: 'adds it with includeBuild, and check does not start the tests of an included build',
    },
  ]);
});

test('V1.114 Maven: inherited <testSourceDirectory>, root <modules> omission, and Eclipse Tycho bundles', () => {
  // google/guava shape: parent sets <testSourceDirectory>test</testSourceDirectory>, child inherits,
  // and android/ sibling build is omitted from root <modules>.
  const guava: Readonly<Record<string, string>> = {
    'pom.xml': [
      '<project><artifactId>guava-parent</artifactId>',
      '<modules><module>guava</module><module>guava-tests</module></modules>',
      '<build><testSourceDirectory>test</testSourceDirectory></build></project>',
    ].join('\n'),
    'guava/pom.xml':
      '<project><parent><artifactId>guava-parent</artifactId></parent><artifactId>guava</artifactId></project>',
    'guava-tests/pom.xml':
      '<project><parent><artifactId>guava-parent</artifactId></parent><artifactId>guava-tests</artifactId></project>',
    'guava-tests/test/com/google/common/ListsTest.java': '@Test void ok() {}',
    'android/pom.xml':
      '<project><artifactId>guava-android-parent</artifactId><build><testSourceDirectory>test</testSourceDirectory></build></project>',
    'android/guava-tests/pom.xml':
      '<project><parent><artifactId>guava-android-parent</artifactId></parent><artifactId>guava-tests</artifactId></project>',
    'android/guava-tests/test/com/google/common/ListsTest.java': '@Test void ok() {}',
  };
  const guavaAnswer = commands(project(guava));
  assert.ok(typeof guavaAnswer !== 'string');
  assert.equal(guavaAnswer.commands.length, 1);
  assert.deepEqual(requiredBy(guava), [['guava-tests'], [], []]);
  assert.deepEqual(guavaAnswer.notRun, [
    { folder: 'android/guava-tests', file: 'pom.xml', reason: 'does not include this module' },
  ]);

  // Custom <testSourceDirectory> on one module never falsely requires a sibling module that uses
  // the default directory and happens to hold a plain `test/` folder.
  const noLeak: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>root</artifactId></project>',
    'custom/pom.xml':
      '<project><artifactId>custom</artifactId><build><testSourceDirectory>${project.basedir}/custom-tests</testSourceDirectory></build></project>',
    'custom/custom-tests/CustomTest.java': '@Test void ok() {}',
    'other/pom.xml': '<project><artifactId>other</artifactId></project>',
    'other/src/test/java/OtherTest.java': '@Test void ok() {}',
    'other/custom-tests/FixtureTest.java': '',
  };
  assert.deepEqual(requiredBy(noLeak), [['custom', 'other'], [], []]);

  // dbeaver/dbeaver shape: Eclipse Tycho test bundles (eclipse-test-plugin) dominate profile-only
  // standard Maven tests -> refuses cleanly instead of silently ignoring 488 Tycho classes.
  const dbeaver: Readonly<Record<string, string>> = {
    'pom.xml': [
      '<project><artifactId>dbeaver</artifactId>',
      '<modules><module>plugins</module></modules>',
      '<profiles><profile><id>eclipse-babel</id><modules><module>tools/babel</module></modules></profile></profiles>',
      '</project>',
    ].join('\n'),
    'tools/babel/pom.xml': '<project><artifactId>babel</artifactId></project>',
    'tools/babel/src/test/java/BabelTest.java': '@Test void ok() {}',
    'test/pom.xml': [
      '<project><artifactId>test-parent</artifactId><modules><module>org.jkiss.dbeaver.model.test</module></modules>',
      '<build><plugins><plugin><artifactId>tycho-surefire-plugin</artifactId></plugin></plugins></build></project>',
    ].join('\n'),
    'test/org.jkiss.dbeaver.model.test/pom.xml':
      '<project><artifactId>model.test</artifactId><packaging>eclipse-test-plugin</packaging></project>',
    'test/org.jkiss.dbeaver.model.test/src/ModelTest.java': '@Test void ok() {}',
    'test/org.jkiss.dbeaver.model.test/src/SqlTest.java': '@Test void ok() {}',
  };
  const dbeaverRefusal = refusalOf(dbeaver);
  assert.match(
    dbeaverRefusal,
    /Eclipse Tycho \(1 eclipse-test-plugin bundle, such as "test\/org\.jkiss\.dbeaver\.model\.test"\)/u,
  );
  assert.match(dbeaverRefusal, /--test-command/u);
  assert.match(dbeaverRefusal, /--test-folder/u);

  // READING-597 M2: `<module>core/pom.xml</module>` is treated as folder `core`, an
  // `<activeByDefault>true</activeByDefault>` profile module counts as required (matching main),
  // an activation-conditioned profile module is named with unknown activation + optional reports,
  // and a manual profile module is named with its profile id + optional reports.
  const profileAndXml: Readonly<Record<string, string>> = {
    'pom.xml': [
      '<project><artifactId>root</artifactId>',
      '<modules><module>core/pom.xml</module></modules>',
      '<profiles>',
      '<profile><id>default-on</id><activation><activeByDefault>true</activeByDefault></activation><modules><module>extras</module></modules></profile>',
      '<profile><id>jdk17</id><activation><jdk>17</jdk></activation><modules><module>jdk17-mod</module></modules></profile>',
      '<profile><id>manual-only</id><modules><module>manual-mod</module></modules></profile>',
      '</profiles>',
      '</project>',
    ].join('\n'),
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'extras/pom.xml': '<project><artifactId>extras</artifactId></project>',
    'extras/src/test/java/BarTest.java': '@Test void ok() {}',
    'jdk17-mod/pom.xml': '<project><artifactId>jdk17-mod</artifactId></project>',
    'jdk17-mod/src/test/java/JdkTest.java': '@Test void ok() {}',
    'manual-mod/pom.xml': '<project><artifactId>manual-mod</artifactId></project>',
    'manual-mod/src/test/java/ManualTest.java': '@Test void ok() {}',
  };
  const profileAnswer = commands(project(profileAndXml));
  assert.ok(typeof profileAnswer !== 'string');
  assert.deepEqual(profileAnswer.notRun, [
    {
      folder: 'jdk17-mod',
      file: 'pom.xml',
      reason: 'is in profile "jdk17" whose activation cannot be determined from pom.xml',
    },
    { folder: 'manual-mod', file: 'pom.xml', reason: 'is in profile "manual-only"' },
  ]);
  const profileCmd = profileAnswer.commands[0]!;
  assert.ok(profileCmd.reports !== 'stdout');
  assert.ok(
    profileCmd.reports.some(
      (place) =>
        place.files === 'jdk17-mod/target/surefire-reports/TEST-*.xml' && place.optional === true,
    ),
  );
  assert.ok(
    profileCmd.reports.some(
      (place) =>
        place.files === 'manual-mod/target/surefire-reports/TEST-*.xml' && place.optional === true,
    ),
  );
  assert.deepEqual(requiredBy(profileAndXml).slice(0, 3), [['core', 'extras'], [], []]);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: profileAnswer.commands } },
      }),
    ),
  );

  // READING-597 S2: pomless Tycho (`.mvn/extensions.xml` with `tycho-build` + MANIFEST.MF) refuses
  // with the Tycho message instead of "no test".
  const pomlessTycho: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>tycho-root</artifactId></project>',
    '.mvn/extensions.xml':
      '<extensions><extension><groupId>org.eclipse.tycho</groupId><artifactId>tycho-build</artifactId></extension></extensions>',
    'bundles/demo.tests/META-INF/MANIFEST.MF': 'Bundle-SymbolicName: demo.tests\n',
    'bundles/demo.tests/src/DemoTest.java': '@Test void ok() {}',
  };
  assert.match(refusalOf(pomlessTycho), /Eclipse Tycho.*pomless/u);

  // Rule 1 counterpart: a side eclipse-test-plugin bundle beside a larger standard Maven suite
  // sets up Maven and names the Tycho bundle under notRun.
  const sideTycho: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>root</artifactId></project>',
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/OneTest.java': '@Test void ok() {}',
    'core/src/test/java/TwoTest.java': '@Test void ok() {}',
    'ide/pom.xml':
      '<project><artifactId>ide</artifactId><packaging>eclipse-test-plugin</packaging></project>',
    'ide/src/IdeTest.java': '@Test void ok() {}',
  };
  const sideAnswer = commands(project(sideTycho));
  assert.ok(typeof sideAnswer !== 'string');
  assert.equal(sideAnswer.commands.length, 1);
  assert.deepEqual(sideAnswer.notRun, [
    {
      folder: 'ide',
      file: 'ide/pom.xml',
      reason:
        'uses Eclipse Tycho (eclipse-test-plugin), which the standard Maven preset does not cover',
    },
  ]);
});

test('Gradle settings safety guards: unknown plugins/blocks (F1), schema limits/chars (F2), parent-of-running-child (F3), dotted/setProjectDir/regex (F4), and capped notes (F7)', () => {
  // F1: hiero-consensus-node (unknown settings plugin + unknown top-level block) and
  // gradle-project-setup-howto (unknown settings plugin) stay dynamic and keep all modules required.
  const hiero: Readonly<Record<string, string>> = {
    'settings.gradle.kts': [
      'plugins { id("org.hiero.gradle.build") }',
      'javaModules { directory("hedera-node") { group = "com.hedera" } }',
    ].join('\n'),
    'hedera-node/app/src/test/java/AppTest.java': '@Test void ok() {}',
    'platform-sdk/core/src/test/java/CoreTest.java': '@Test void ok() {}',
  };
  const hieroAnswer = commands(project(hiero));
  assert.ok(typeof hieroAnswer !== 'string');
  assert.equal(hieroAnswer.commands.length, 1);
  assert.equal(hieroAnswer.notRun, undefined);
  assert.deepEqual(requiredBy(hiero), [['hedera-node/app', 'platform-sdk/core'], []]);

  const howto: Readonly<Record<string, string>> = {
    'settings.gradle.kts': [
      'pluginManagement { includeBuild("gradle/plugins") }',
      'plugins { id("org.example.gradle.build") }',
    ].join('\n'),
    'engine/javarca-engine/src/test/java/EngineTest.java': '@Test void ok() {}',
    'renderer/renderer-lwjgl/src/test/java/RenderTest.java': '@Test void ok() {}',
  };
  const howtoAnswer = commands(project(howto));
  assert.ok(typeof howtoAnswer !== 'string');
  assert.equal(howtoAnswer.commands.length, 1);
  assert.equal(howtoAnswer.notRun, undefined);
  assert.deepEqual(requiredBy(howto), [['engine/javarca-engine', 'renderer/renderer-lwjgl'], []]);

  // Unknown top-level DSL block alone (without an unknown plugin) also forces dynamic.
  const unknownBlock: Readonly<Record<string, string>> = {
    'settings.gradle.kts': 'micronautBuild { importMicronautCatalog() }\ninclude(":core")',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'extra/src/test/java/ExtraTest.java': '@Test void ok() {}',
  };
  const unknownBlockAnswer = commands(project(unknownBlock));
  assert.ok(typeof unknownBlockAnswer !== 'string');
  assert.equal(unknownBlockAnswer.notRun, undefined);
  assert.deepEqual(requiredBy(unknownBlock), [['core', 'extra'], []]);

  // Safe settings plugin (foojay / develocity) still allows static exclusions.
  const safePlugin: Readonly<Record<string, string>> = {
    'settings.gradle.kts': [
      'plugins { id("org.gradle.toolchains.foojay-resolver-convention") version "0.9.0" }',
      'include(":core")',
    ].join('\n'),
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'retired/src/test/java/RetiredTest.java': '@Test void ok() {}',
  };
  const safeAnswer = commands(project(safePlugin));
  assert.ok(typeof safeAnswer !== 'string');
  assert.deepEqual(requiredBy(safePlugin), [['core'], []]);
  assert.deepEqual(safeAnswer.notRun, [
    { folder: 'retired', file: 'settings.gradle.kts', reason: 'does not include this module' },
  ]);

  // F2: >60 omitted modules OR invalid schema chars (`[old]`, `a{b}`) stay required instead of
  // failing config-v10 schema validation, and surface a capped note (F7: at most 5 + "and N more").
  const seventy: Record<string, string> = {
    'settings.gradle': "include 'core'",
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
  };
  for (let i = 1; i <= 70; i += 1) {
    seventy[`demo/m${String(i).padStart(2, '0')}/src/test/java/DemoTest.java`] =
      '@Test void ok() {}';
  }
  const seventyAnswer = commands(project(seventy));
  assert.ok(typeof seventyAnswer !== 'string');
  const seventyCmd = seventyAnswer.commands[0]!;
  assert.ok(seventyCmd.reports !== 'stdout');
  assert.ok((seventyCmd.reports[0]!.modules?.length ?? 0) <= 64);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: seventyAnswer.commands } },
      }),
    ),
  );
  const seventyNotes = javaSetupNotes(
    seventyAnswer.commands,
    Object.keys(seventy),
    (p) => seventy[p] ?? null,
  );
  assert.equal(seventyNotes.length, 1);
  assert.match(seventyNotes[0]!, /and 65 more/u);

  const badChars: Readonly<Record<string, string>> = {
    'settings.gradle': "include 'core'",
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'tools/[old]/src/test/java/OldTest.java': '@Test void ok() {}',
    'tools/a{b}/src/test/java/BraceTest.java': '@Test void ok() {}',
    'legacy/src/test/java/LegacyTest.java': '@Test void ok() {}',
  };
  const badCharsAnswer = commands(project(badChars));
  assert.ok(typeof badCharsAnswer !== 'string');
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: badCharsAnswer.commands } },
      }),
    ),
  );
  assert.deepEqual(requiredBy(badChars), [['core', 'tools/[old]', 'tools/a{b}'], []]);
  assert.deepEqual(badCharsAnswer.notRun, [
    { folder: 'legacy', file: 'settings.gradle', reason: 'does not include this module' },
  ]);
  const badNotes = javaSetupNotes(
    badCharsAnswer.commands,
    Object.keys(badChars),
    (p) => badChars[p] ?? null,
  );
  assert.equal(badNotes.length, 1);
  assert.match(badNotes[0]!, /tools\/\[old\].*tools\/a\{b\}/u);

  // F3: `"!x"` is never emitted when an included child `x/y` runs below it.
  const parentChild: Readonly<Record<string, string>> = {
    'settings.gradle': "include ':y'\nproject(':y').projectDir = file('x/y')",
    'x/src/test/java/ParentTest.java': '@Test void ok() {}',
    'x/y/src/test/java/ChildTest.java': '@Test void ok() {}',
  };
  const pcAnswer = commands(project(parentChild));
  assert.ok(typeof pcAnswer !== 'string');
  assert.deepEqual(requiredBy(parentChild), [['x', 'x/y'], []]);

  // F4: `setProjectDir`, dotted `include`, `apply plugin:`, implicit-parent `projectDir`, and
  // unclosed regex parens in `if (...)` all fall back safely to dynamic.
  for (const [label, script] of [
    ['setProjectDir', "include(':a')\nproject(':a').setProjectDir(file('x'))"],
    ['this.include', "this.include(':a')"],
    ['getSettings().include', "getSettings().include(':a')"],
    ['apply plugin', 'apply plugin: MySettingsPlugin'],
    ['implicit parent projectDir', "include(':a:b')\nproject(':a').projectDir = file('x')"],
    ['slashy regex with unmatched paren', "if (name ==~ /a(b/) {}\ninclude(':a')"],
  ] as const) {
    const files: Readonly<Record<string, string>> = {
      'settings.gradle': script,
      'a/src/test/java/ATest.java': '@Test void ok() {}',
      'x/src/test/java/XTest.java': '@Test void ok() {}',
    };
    const res = commands(project(files));
    assert.ok(typeof res !== 'string', label);
    assert.equal(res.notRun, undefined, label);
    assert.deepEqual(requiredBy(files), [['a', 'x'], []], label);
  }

  // F4 implicit parent `:a` stays required when `:a:b` remaps projectDir to `mods/b`.
  const remappedChild: Readonly<Record<string, string>> = {
    'settings.gradle': "include(':a:b')\nproject(':a:b').projectDir = file('mods/b')",
    'a/src/test/java/ParentTest.java': '@Test void ok() {}',
    'mods/b/src/test/java/ChildTest.java': '@Test void ok() {}',
    'unused/src/test/java/UnusedTest.java': '@Test void ok() {}',
  };
  assert.deepEqual(requiredBy(remappedChild), [['a', 'mods/b'], []]);

  // F7: dynamic note caps at 5 folders + "and N more".
  const manyDynamic: Record<string, string> = {
    'settings.gradle': 'plugins { id("org.hiero.gradle.build") }',
  };
  for (let i = 1; i <= 8; i += 1) {
    manyDynamic[`mod-${i}/src/test/java/MTest.java`] = '@Test void ok() {}';
  }
  const dynCmd = commandOf(manyDynamic);
  const dynNotes = javaSetupNotes(
    [dynCmd],
    Object.keys(manyDynamic),
    (p) => manyDynamic[p] ?? null,
  );
  assert.equal(dynNotes.length, 1);
  assert.match(dynNotes[0]!, /"mod-1", "mod-2", "mod-3", "mod-4", "mod-5" and 3 more/u);
});

test('V1.125 S2: Maven resolves <testSourceDirectory> properties, names unresolved properties, and handles mixed pomless Tycho', () => {
  // Resolved property in own POM and inherited chained property from parent POM.
  const resolvedProp: Readonly<Record<string, string>> = {
    'pom.xml': [
      '<project><artifactId>root</artifactId>',
      '<properties><tests.root>src/custom</tests.root><tests.leaf>java</tests.leaf></properties>',
      '<modules><module>a</module><module>b</module></modules>',
      '</project>',
    ].join('\n'),
    'a/pom.xml': [
      '<project>',
      '<parent><artifactId>root</artifactId><relativePath>../pom.xml</relativePath></parent>',
      '<artifactId>a</artifactId>',
      '<properties><a.tests>custom-tests</a.tests></properties>',
      '<build><testSourceDirectory>${project.basedir}/${a.tests}</testSourceDirectory></build>',
      '</project>',
    ].join('\n'),
    'a/custom-tests/AlphaTest.java': '@Test void ok() {}',
    'b/pom.xml': [
      '<project>',
      '<parent><artifactId>root</artifactId><relativePath>../pom.xml</relativePath></parent>',
      '<artifactId>b</artifactId>',
      '<build><testSourceDirectory>${tests.root}/${tests.leaf}</testSourceDirectory></build>',
      '</project>',
    ].join('\n'),
    'b/src/custom/java/BetaTest.java': '@Test void ok() {}',
  };
  const resolvedAnswer = commands(project(resolvedProp));
  assert.ok(typeof resolvedAnswer !== 'string');
  assert.equal(resolvedAnswer.commands.length, 1);
  assert.equal(resolvedAnswer.notRun, undefined);
  assert.deepEqual(requiredBy(resolvedProp), [['a', 'b'], [], []]);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: resolvedAnswer.commands } },
      }),
    ),
  );

  // Unresolvable property alone refuses clearly instead of claiming "no test".
  const soloUnresolved: Readonly<Record<string, string>> = {
    'pom.xml': [
      '<project><artifactId>solo</artifactId>',
      '<build><testSourceDirectory>${external.tests.dir}</testSourceDirectory></build>',
      '</project>',
    ].join('\n'),
    'alt/SoloTest.java': '@Test void ok() {}',
  };
  const soloMsg = refusalOf(soloUnresolved);
  assert.match(soloMsg, /<testSourceDirectory> to "\$\{external\.tests\.dir\}"/u);
  assert.match(soloMsg, /--test-command/u);

  // Unresolvable property on a side module beside a covered standard module -> Maven runs and
  // names the side module under notRun.
  const mixedUnresolved: Readonly<Record<string, string>> = {
    'pom.xml':
      '<project><artifactId>root</artifactId><modules><module>core</module><module>extra</module></modules></project>',
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'extra/pom.xml':
      '<project><artifactId>extra</artifactId><build><testSourceDirectory>${cli.tests.dir}</testSourceDirectory></build></project>',
    'extra/other/ExtraTest.java': '@Test void ok() {}',
  };
  const mixedAnswer = commands(project(mixedUnresolved));
  assert.ok(typeof mixedAnswer !== 'string');
  assert.equal(mixedAnswer.commands.length, 1);
  assert.deepEqual(mixedAnswer.notRun, [
    {
      folder: 'extra',
      file: 'extra/pom.xml',
      reason: 'sets <testSourceDirectory> to "${cli.tests.dir}", which setup cannot evaluate',
    },
  ]);

  // Mixed Maven + smaller pomless Tycho bundle -> sets up Maven and names pomless bundle in notRun.
  const sidePomless: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>root</artifactId></project>',
    '.mvn/extensions.xml':
      '<extensions><extension><groupId>org.eclipse.tycho</groupId><artifactId>tycho-build</artifactId></extension></extensions>',
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/OneTest.java': '@Test void ok() {}',
    'core/src/test/java/TwoTest.java': '@Test void ok() {}',
    'bundles/ui.tests/META-INF/MANIFEST.MF': 'Bundle-SymbolicName: ui.tests\n',
    'bundles/ui.tests/src/UiTest.java': '@Test void ok() {}',
  };
  const sidePomlessAnswer = commands(project(sidePomless));
  assert.ok(typeof sidePomlessAnswer !== 'string');
  assert.equal(sidePomlessAnswer.commands.length, 1);
  assert.deepEqual(sidePomlessAnswer.notRun, [
    {
      folder: 'bundles/ui.tests',
      file: 'bundles/ui.tests/META-INF/MANIFEST.MF',
      reason: 'uses pomless Eclipse Tycho, which the standard Maven preset does not cover',
    },
  ]);

  // Larger pomless Tycho suite beside 1 standard Maven test -> refuses naming the pomless bundle.
  const majorPomless: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>root</artifactId></project>',
    '.mvn/extensions.xml':
      '<extensions><extension><groupId>org.eclipse.tycho</groupId><artifactId>tycho-build</artifactId></extension></extensions>',
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'bundles/ui.tests/META-INF/MANIFEST.MF': 'Bundle-SymbolicName: ui.tests\n',
    'bundles/ui.tests/src/OneTest.java': '@Test void ok() {}',
    'bundles/ui.tests/src/TwoTest.java': '@Test void ok() {}',
  };
  assert.match(
    refusalOf(majorPomless),
    /Eclipse Tycho \(1 pomless OSGi bundle, such as "bundles\/ui\.tests"\)/u,
  );

  // Commented-out tycho-build in .mvn/extensions.xml does not trigger a false Tycho refusal or notRun.
  const commentedTycho: Readonly<Record<string, string>> = {
    'pom.xml': '<project><artifactId>root</artifactId></project>',
    '.mvn/extensions.xml': '<!-- <artifactId>tycho-build</artifactId> --><extensions/>',
    'bundles/lib/META-INF/MANIFEST.MF': 'Bundle-SymbolicName: lib\n',
    'bundles/lib/src/LibTest.java': '@Test void ok() {}',
    'core/pom.xml': '<project><artifactId>core</artifactId></project>',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
  };
  const commentedAnswer = commands(project(commentedTycho));
  assert.ok(typeof commentedAnswer !== 'string');
  assert.equal(commentedAnswer.notRun, undefined);
});

test('V1.159 Gradle: splits colliding test XML tasks, keeps non-colliding twins single, and refuses unsafe layouts', () => {
  const rxjavaBuild = [
    'test {',
    '  useJUnitPlatform()',
    '}',
    "tasks.register('testNG', Test) {",
    '  useTestNG()',
    '  reports {',
    '    html.required = true',
    '    junitXml.required = true',
    '    junitXml.outputLocation = file("${buildDir}/test-results/test")',
    '  }',
    '}',
    'check.dependsOn testNG',
  ].join('\n');
  const rxjavaFiles: Readonly<Record<string, string>> = {
    'settings.gradle': "rootProject.name = 'rxjava'",
    'build.gradle': rxjavaBuild,
    gradlew: '',
    'gradle/wrapper/gradle-wrapper.properties': '',
    'src/test/java/io/reactivex/SampleTest.java': '@Test void ok() {}',
  };
  const rxjavaAnswer = commands(project(rxjavaFiles));
  assert.ok(typeof rxjavaAnswer !== 'string', String(rxjavaAnswer));
  assert.equal(rxjavaAnswer.commands.length, 2);
  const [mainCmd, ngCmd] = rxjavaAnswer.commands;
  assert.equal(mainCmd!.name, 'gradle');
  assert.equal(mainCmd!.tool, './gradlew');
  assert.deepEqual(mainCmd!.wrapper, ['gradle/wrapper/', 'gradlew']);
  assert.deepEqual(mainCmd!.args?.slice(-3), ['check', '-x', 'testNG']);
  assert.equal(ngCmd!.name, 'gradle-testng');
  assert.equal(ngCmd!.tool, './gradlew');
  assert.deepEqual(ngCmd!.wrapper, ['gradle/wrapper/', 'gradlew']);
  assert.equal(ngCmd!.args?.at(-1), 'testNG');
  assert.deepEqual(ngCmd!.reports, [{ files: 'build/test-results/test/TEST-*.xml' }]);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: { stack: { adapter: 'command', commands: rxjavaAnswer.commands } },
      }),
    ),
  );

  // Non-colliding twins stay one single `check` command.
  const nonCollidingBuilds: readonly [string, string][] = [
    [
      'default testNG folder',
      "tasks.register('testNG', Test) { useTestNG() }\ncheck.dependsOn testNG",
    ],
    [
      'explicit separate folder and disabled html',
      [
        'test { reports.html { required = false } }',
        "tasks.register('testNG', Test) {",
        '  reports {',
        '    html.required = false',
        '    junitXml.outputLocation = file("${buildDir}/test-results/testNG")',
        '  }',
        '}',
        'check.dependsOn testNG',
      ].join('\n'),
    ],
    [
      'dynamic per-task name in withType',
      [
        "tasks.register('testNG', Test) { useTestNG() }",
        'check.dependsOn testNG',
        'tasks.withType(Test) { reports { junitXml.outputLocation = file("${buildDir}/test-results/${name}") } }',
      ].join('\n'),
    ],
    [
      'unwired colliding task not attached to check',
      'tasks.register(\'manualNg\', Test) { reports { junitXml.outputLocation = file("${buildDir}/test-results/test") } }',
    ],
    [
      'commented-out collision and disabled xml',
      [
        "tasks.register('testNG', Test) {",
        '  // reports { junitXml.outputLocation = file("${buildDir}/test-results/test") }',
        '  /* junitXml.required = false */',
        '}',
        'check.dependsOn testNG',
      ].join('\n'),
    ],
  ];
  for (const [label, build] of nonCollidingBuilds) {
    const single = commandOf({
      'settings.gradle': "rootProject.name = 'demo'",
      'build.gradle': build,
      'src/test/java/DemoTest.java': '@Test void ok() {}',
    });
    assert.equal(single.args?.at(-1), 'check', label);
  }

  // Kotlin DSL collision via `layout.buildDirectory.dir` and via task reference (`mustRunAfter` stays splittable).
  for (const [label, kts] of [
    [
      'layout.buildDirectory.dir',
      [
        'tasks.register<Test>("testNG") {',
        '  mustRunAfter(tasks.test)',
        '  reports { junitXml.outputLocation.set(layout.buildDirectory.dir("test-results/test")) }',
        '}',
        'tasks.named("check") { dependsOn("testNG") }',
      ].join('\n'),
    ],
    [
      'task outputLocation reference',
      [
        'val testNG by tasks.registering(Test::class) {',
        '  reports { junitXml.outputLocation.set(tasks.test.get().reports.junitXml.outputLocation) }',
        '}',
        'tasks.check { dependsOn(testNG) }',
      ].join('\n'),
    ],
    [
      'Kotlin tasks { register<Test> } without tasks. prefix',
      [
        'tasks {',
        '  register<Test>("testNG") {',
        '    reports { junitXml.outputLocation.set(layout.buildDirectory.get().dir("test-results/test")) }',
        '  }',
        '  check { dependsOn("testNG") }',
        '}',
      ].join('\n'),
    ],
    [
      'multi-line check.dependsOn and test.dependsOn wiring',
      [
        "tasks.register('testNG', Test) {",
        '  reports.junitXml.outputLocation = file("$buildDir/test-results/test")',
        '}',
        'check.dependsOn(',
        "  'testNG'",
        ')',
      ].join('\n'),
    ],
    [
      'test.dependsOn wiring into check via test task',
      [
        "tasks.register('testNG', Test) {",
        '  reports.junitXml.outputLocation = file("$buildDir/test-results/test")',
        '}',
        "test.dependsOn('testNG')",
      ].join('\n'),
    ],
  ] as const) {
    const ktsAnswer = commands(
      project({
        'settings.gradle.kts': 'rootProject.name = "demo"',
        'build.gradle.kts': kts,
        'src/test/kotlin/DemoTest.kt': 'class DemoTest { @Test fun ok() {} }',
      }),
    );
    assert.ok(typeof ktsAnswer !== 'string', `${label}: ${String(ktsAnswer)}`);
    assert.equal(ktsAnswer.commands.length, 2, label);
    assert.deepEqual(ktsAnswer.commands[0]!.args?.slice(-3), ['check', '-x', 'testNG'], label);
    assert.equal(ktsAnswer.commands[1]!.args?.at(-1), 'testNG', label);
  }

  // Applied Gradle script collision splits cleanly too.
  const appliedAnswer = commands(
    project({
      'settings.gradle': "rootProject.name = 'demo'",
      'build.gradle': "apply from: 'gradle/testng.gradle'",
      'gradle/testng.gradle': rxjavaBuild,
      'src/test/java/DemoTest.java': '@Test void ok() {}',
    }),
  );
  assert.ok(typeof appliedAnswer !== 'string');
  assert.equal(appliedAnswer.commands.length, 2);

  // Submodule collision uses fully qualified Gradle task path `:extra:testNG`.
  const subAnswer = commands(
    project({
      'settings.gradle': "include 'core', 'extra'",
      'core/build.gradle': '',
      'core/src/test/java/CoreTest.java': '@Test void ok() {}',
      'extra/build.gradle': rxjavaBuild,
      'extra/src/test/java/ExtraTest.java': '@Test void ok() {}',
    }),
  );
  assert.ok(typeof subAnswer !== 'string', String(subAnswer));
  assert.equal(subAnswer.commands.length, 2);
  assert.deepEqual(subAnswer.commands[0]!.args?.slice(-3), ['check', '-x', ':extra:testNG']);
  assert.equal(subAnswer.commands[1]!.args?.at(-1), ':extra:testNG');
  assert.deepEqual(subAnswer.commands[1]!.reports, [
    { files: 'extra/build/test-results/test/TEST-*.xml' },
  ]);

  // Excluded submodule with disabled XML or collision does not block the active build.
  const excludedSub = commandOf({
    'settings.gradle': "include 'core'",
    'core/build.gradle': '',
    'core/src/test/java/CoreTest.java': '@Test void ok() {}',
    'retired/build.gradle': 'test { reports { junitXml.required = false } }',
    'retired/src/test/java/RetiredTest.java': '@Test void ok() {}',
  });
  assert.equal(excludedSub.args?.at(-1), 'check');

  // Refusals: disabled XML, dynamic XML toggle, unresolved/moved location, or unsplittable collision.
  const refusals: readonly [string, Readonly<Record<string, string>>, RegExp][] = [
    [
      'junitXml disabled on test',
      {
        'build.gradle': 'test { reports { junitXml.required = false } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'junitXml disabled on colliding testNG (never split a disabled task)',
      {
        'build.gradle': [
          "tasks.register('testNG', Test) {",
          '  reports {',
          '    junitXml.required = false',
          '    junitXml.outputLocation = file("${buildDir}/test-results/test")',
          '  }',
          '}',
          'check.dependsOn testNG',
        ].join('\n'),
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /Gradle task "testNG".*disables JUnit XML reports/u,
    ],
    [
      'junitXml disabled via withType(Test)',
      {
        'build.gradle': 'tasks.withType(Test) { reports { junitXml.enabled = false } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'dynamic junitXml.required',
      {
        'build.gradle': 'test { reports { junitXml.required = project.hasProperty("xml") } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /sets junitXml\.required dynamically/u,
    ],
    [
      'outside build/test-results/<task>',
      {
        'build.gradle': 'test { reports { junitXml.outputLocation = file("${buildDir}/xml") } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /cannot map to build\/test-results\/<task>/u,
    ],
    [
      'test task moved away from build/test-results/test',
      {
        'build.gradle':
          'test { reports { junitXml.outputLocation = file("${buildDir}/test-results/custom") } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /instead of "build\/test-results\/test"/u,
    ],
    [
      'colliding task dependsOn test (cannot isolate by running alone)',
      {
        'build.gradle': [
          "tasks.register('testNG', Test) {",
          '  dependsOn test',
          '  reports { junitXml.outputLocation = file("${buildDir}/test-results/test") }',
          '}',
          'check.dependsOn testNG',
        ].join('\n'),
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /both write JUnit XML reports to "build\/test-results\/test" and cannot be split safely/u,
    ],
    [
      'colliding task multi-line dependsOn(test) (cannot isolate)',
      {
        'build.gradle': [
          "tasks.register('testNG', Test) {",
          '  dependsOn(',
          "    'test'",
          '  )',
          '  reports.junitXml.outputLocation = file("$buildDir/test-results/test")',
          '}',
          "check.dependsOn('testNG')",
        ].join('\n'),
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /both write JUnit XML reports to "build\/test-results\/test" and cannot be split safely/u,
    ],
    [
      'Kotlin tasks.withType<Test>().configureEach disabling junitXml',
      {
        'build.gradle.kts':
          'plugins { java }\ntasks.withType<Test>().configureEach { reports.junitXml.required.set(false) }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'Kotlin tasks.named<Test>("test").configure disabling junitXml',
      {
        'build.gradle.kts':
          'plugins { java }\ntasks.named<Test>("test").configure { reports.junitXml.required.set(false) }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'Groovy test { reports.junitXml { required = false } }',
      {
        'build.gradle': 'plugins { id "java" }\ntest { reports.junitXml { required = false } }',
        'src/test/java/ATest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'colliding task inside subprojects block',
      {
        'settings.gradle': "include 'a', 'b'",
        'build.gradle': `subprojects {\n${rxjavaBuild}\n}`,
        'a/src/test/java/ATest.java': '@Test void ok() {}',
        'b/src/test/java/BTest.java': '@Test void ok() {}',
      },
      /cannot be split safely/u,
    ],
    [
      'junitXml disabled via root subprojects block affecting submodules',
      {
        'settings.gradle': "include 'core'",
        'build.gradle':
          'subprojects { tasks.withType(Test) { reports.junitXml.required = false } }',
        'core/src/test/java/CoreTest.java': '@Test void ok() {}',
      },
      /disables JUnit XML reports/u,
    ],
    [
      'colliding submodule with projectDir remap in settings.gradle',
      {
        'settings.gradle': "include ':custom'\nproject(':custom').projectDir = file('extra')",
        'extra/build.gradle': rxjavaBuild,
        'extra/src/test/java/ExtraTest.java': '@Test void ok() {}',
      },
      /cannot be split safely/u,
    ],
    [
      'colliding submodule with dynamic settings.gradle',
      {
        'settings.gradle': "apply from: 'mods.gradle'",
        'extra/build.gradle': rxjavaBuild,
        'extra/src/test/java/ExtraTest.java': '@Test void ok() {}',
      },
      /cannot be split safely/u,
    ],
  ];
  for (const [label, files, pattern] of refusals) {
    const msg = refusalOf(files);
    assert.match(msg, pattern, `${label}: ${msg}`);
    assert.match(msg, /--test-command/u, label);
    const cmdLine = /(?<=`)temrax init [^`]+(?=`)/u.exec(msg)?.[0];
    assert.ok(cmdLine, label);
    assert.equal(JSON.stringify(cmdLine), `"${cmdLine.replaceAll('"', '\\"')}"`, label);
  }
});

test('V1.192: forwards DOCKER_HOST when Maven or Gradle declares Testcontainers or Quarkus, and leaves plain projects unchanged', async (t) => {
  const mavenWithTc = commands(
    project({
      'pom.xml':
        '<project><dependencies><dependency><groupId>org.testcontainers</groupId><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof mavenWithTc, 'string');
  const tcAnswer = mavenWithTc as Exclude<typeof mavenWithTc, string>;
  assert.deepEqual(tcAnswer.environment, [
    'JAVA_HOME',
    'MAVEN_USER_HOME',
    'MVNW_REPOURL',
    'DOCKER_HOST',
  ]);
  assert.doesNotThrow(() =>
    checkCommands(
      JSON.stringify({
        schemaVersion: 10,
        evidence: {
          stack: {
            adapter: 'command',
            commands: tcAnswer.commands,
            environment: tcAnswer.environment,
          },
        },
      }),
    ),
  );

  const mavenWithSpringTc = commands(
    project({
      'pom.xml':
        '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-testcontainers</artifactId></dependency></dependencies></project>',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof mavenWithSpringTc, 'string');
  assert.ok(
    (mavenWithSpringTc as Exclude<typeof mavenWithSpringTc, string>).environment.includes(
      'DOCKER_HOST',
    ),
  );

  const mavenWithQuarkus = commands(
    project({
      'pom.xml':
        '<project><dependencyManagement><dependencies><dependency><groupId>io.quarkus.platform</groupId><artifactId>quarkus-bom</artifactId></dependency></dependencies></dependencyManagement></project>',
      'src/test/java/GreetingResourceTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof mavenWithQuarkus, 'string');
  assert.ok(
    (mavenWithQuarkus as Exclude<typeof mavenWithQuarkus, string>).environment.includes(
      'DOCKER_HOST',
    ),
  );

  const gradleWithTc = commands(
    project({
      'build.gradle.kts':
        'plugins { java }\ndependencies {\n  testImplementation(\n    "org.testcontainers:junit-jupiter:1.20.4"\n  )\n}',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof gradleWithTc, 'string');
  assert.deepEqual((gradleWithTc as Exclude<typeof gradleWithTc, string>).environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
    'DOCKER_HOST',
  ]);

  const gradleGroovyMap = commands(
    project({
      'build.gradle':
        "plugins { id 'java' }\ndependencies { testImplementation group: 'org.testcontainers', name: 'junit-jupiter' }",
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof gradleGroovyMap, 'string');
  assert.ok(
    (gradleGroovyMap as Exclude<typeof gradleGroovyMap, string>).environment.includes(
      'DOCKER_HOST',
    ),
  );

  const gradleCatalogQuarkus = commands(
    project({
      'settings.gradle.kts': 'rootProject.name = "demo"',
      'build.gradle.kts': 'plugins { java }',
      'gradle/libs.versions.toml':
        '[plugins]\nquarkus = { id = "io.quarkus", version = "3.18.4" }\n',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof gradleCatalogQuarkus, 'string');
  assert.ok(
    (gradleCatalogQuarkus as Exclude<typeof gradleCatalogQuarkus, string>).environment.includes(
      'DOCKER_HOST',
    ),
  );

  const gradleCatalogSpringTc = commands(
    project({
      'settings.gradle.kts': 'rootProject.name = "demo"',
      'build.gradle.kts': 'plugins { java }',
      'gradle/libs.versions.toml':
        '[libraries]\nspring-tc = { group = "org.springframework.boot", name = "spring-boot-testcontainers" }\n',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof gradleCatalogSpringTc, 'string');
  assert.ok(
    (gradleCatalogSpringTc as Exclude<typeof gradleCatalogSpringTc, string>).environment.includes(
      'DOCKER_HOST',
    ),
  );

  // Android host unit tests and KMP jvmTest also receive DOCKER_HOST when declaring Testcontainers.
  const androidWithTc = commands(
    project({
      'settings.gradle.kts': 'include(":lib")',
      'lib/build.gradle.kts': [
        'plugins { id("com.android.library") }',
        'dependencies { testImplementation("org.testcontainers:junit-jupiter:1.20.4") }',
      ].join('\n'),
      'lib/src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof androidWithTc, 'string');
  assert.deepEqual((androidWithTc as Exclude<typeof androidWithTc, string>).environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'DOCKER_HOST',
  ]);

  const kmpWithTc = commands(
    project({
      'settings.gradle.kts': 'rootProject.name = "shared"',
      'build.gradle.kts': [
        'plugins { kotlin("multiplatform") }',
        'kotlin {',
        '  jvm()',
        '  sourceSets {',
        '    jvmTest.dependencies { implementation("org.testcontainers:junit-jupiter:1.20.4") }',
        '  }',
        '}',
      ].join('\n'),
      'src/jvmTest/kotlin/AppTest.kt': '@Test fun ok() {}',
    }),
  );
  assert.notEqual(typeof kmpWithTc, 'string');
  assert.deepEqual((kmpWithTc as Exclude<typeof kmpWithTc, string>).environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
    'DOCKER_HOST',
  ]);

  // Negative controls: plain builds, commented declarations (including trailing TOML comments),
  // bare artifact names under another groupId, Gradle description text, and test-fixture pom.xml must not add DOCKER_HOST.
  const plainMaven = commands(
    project({
      'pom.xml':
        '<project><description>org.testcontainers</description><!-- <dependency><groupId>org.testcontainers</groupId><artifactId>junit-jupiter</artifactId></dependency> --><dependencies><dependency><groupId>org.example</groupId><artifactId>testcontainers</artifactId></dependency><dependency><groupId>com.example</groupId><artifactId>spring-boot-testcontainers</artifactId></dependency><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>',
      'src/test/resources/fixture/pom.xml':
        '<project><dependencies><dependency><groupId>org.testcontainers</groupId><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>',
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof plainMaven, 'string');
  assert.deepEqual((plainMaven as Exclude<typeof plainMaven, string>).environment, [
    'JAVA_HOME',
    'MAVEN_USER_HOME',
    'MVNW_REPOURL',
  ]);

  const plainGradle = commands(
    project({
      'build.gradle.kts':
        'plugins { java }\ndescription = "org.testcontainers"\nval note = "org.testcontainers:junit-jupiter:1.20.4"\n// testImplementation("org.testcontainers:junit-jupiter:1.20.4")\n/* io.quarkus */',
      'gradle/libs.versions.toml': [
        '[versions]',
        'note = "org.testcontainers:junit-jupiter:1.20.4"',
        '[libraries]',
        'other = { group = "org.example", name = "spring-boot-testcontainers" }',
        'comment = "plain"# quarkus = { id = "io.quarkus", version = "3.18.4" }',
        '# testcontainers = "org.testcontainers:junit-jupiter:1.20.4"',
      ].join('\n'),
      'src/test/java/AppTest.java': '@Test void ok() {}',
    }),
  );
  assert.notEqual(typeof plainGradle, 'string');
  assert.deepEqual((plainGradle as Exclude<typeof plainGradle, string>).environment, [
    'JAVA_HOME',
    'GRADLE_USER_HOME',
  ]);

  // End-to-end `temrax init` writes DOCKER_HOST into temrax.config.json for a Testcontainers Maven repo.
  const created = makeHost(t);
  const folder = join(created.root, 'spring-tc-init');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'pom.xml':
      '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-testcontainers</artifactId></dependency></dependencies></project>',
    'src/test/java/AppTest.java': '@Test void ok() {}',
  });
  assert.equal(await run(['init', '--repository', folder], created.host), EXIT.passed);
  const written = JSON.parse(readFileSync(join(folder, 'temrax.config.json'), 'utf8')) as {
    evidence: { stack: { environment: string[] } };
  };
  assert.ok(
    written.evidence.stack.environment.includes('DOCKER_HOST'),
    JSON.stringify(written.evidence.stack.environment),
  );
});

test('V1.192: javaSetupNotes warns about ANDROID_HOME for separate worktrees on Android projects without tracked local.properties', async (t) => {
  const androidFiles: Record<string, string> = {
    'settings.gradle.kts': 'include(":app")',
    'gradle/libs.versions.toml':
      '[plugins]\nandroid-application = { id = "com.android.application", version = "8.7.3" }\n',
    'app/build.gradle.kts': 'plugins { alias(libs.plugins.android.application) }',
    'app/src/main/AndroidManifest.xml': '<manifest />',
    'app/src/test/java/CalcTest.kt': 'class CalcTest',
    gradlew: '#!/bin/sh\n',
    'gradlew.bat': '@echo off\r\n',
  };
  const gradleCmd = [
    {
      name: 'gradle',
      tool: './gradlew',
      args: ['testDebugUnitTest'],
      format: 'junit-xml' as const,
      reports: [{ files: '{module}/build/test-results/testDebugUnitTest/TEST-*.xml' }],
    },
  ];
  const androidNotes = javaSetupNotes(
    gradleCmd,
    Object.keys(androidFiles),
    (p) => androidFiles[p] ?? null,
  );
  assert.ok(
    androidNotes.some((n) => n.includes('ANDROID_HOME') && n.includes('local.properties')),
    `expected Android worktree note, got: ${JSON.stringify(androidNotes)}`,
  );

  // Negative control 1: tracked local.properties suppresses the note.
  const trackedLocal: Record<string, string> = {
    ...androidFiles,
    'local.properties': 'sdk.dir=/opt/android\n',
  };
  const trackedNotes = javaSetupNotes(
    gradleCmd,
    Object.keys(trackedLocal),
    (p) => trackedLocal[p] ?? null,
  );
  assert.ok(
    !trackedNotes.some((n) => n.includes('local.properties')),
    `expected no Android note when local.properties is tracked: ${JSON.stringify(trackedNotes)}`,
  );

  // Negative control 2: plain Kotlin/JVM Gradle project with commented Android plugin,
  // unused catalog entry, root `apply false`, and a test-fixture AndroidManifest.xml emits no Android note.
  const plainFiles: Record<string, string> = {
    'settings.gradle.kts': 'include(":app")',
    'build.gradle.kts': 'plugins { id("com.android.application") version "8.7.3" apply false }\n',
    'app/build.gradle.kts': 'plugins { kotlin("jvm") }\n// id("com.android.application")',
    'gradle/libs.versions.toml':
      '[plugins]\nandroid = { id = "com.android.application", version = "8.7.3" }\n',
    'app/src/test/resources/fixture/src/main/AndroidManifest.xml': '<manifest />',
    'app/src/test/kotlin/AppTest.kt': 'class AppTest',
    gradlew: '#!/bin/sh\n',
    'gradlew.bat': '@echo off\r\n',
  };
  const plainNotes = javaSetupNotes(
    gradleCmd,
    Object.keys(plainFiles),
    (p) => plainFiles[p] ?? null,
  );
  assert.ok(
    !plainNotes.some((n) => n.includes('local.properties')),
    `expected no Android note on plain Kotlin Gradle project: ${JSON.stringify(plainNotes)}`,
  );

  // End-to-end `temrax init` prints the ANDROID_HOME worktree note on an Android project without local.properties.
  const created = makeHost(t);
  const shown: string[] = [];
  const host = {
    ...created.host,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
    }),
  };
  const folder = join(created.root, 'android-init-note');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    ...androidFiles,
    'gradle/wrapper/gradle-wrapper.jar': '',
  });
  assert.equal(await run(['init', '--repository', folder], host), EXIT.passed);
  assert.match(shown.join('\n'), /ANDROID_HOME.*local\.properties/u);
});

test('Android preset resolves binary Kotlin Plugin<Project> convention plugins in included builds', () => {
  // 1. FileNavigator shape: binary convention plugins registered in build-logic/convention/build.gradle.kts
  //    applying Android plugins via catalog plugin keys ("android-library", "android-application"),
  //    while a pure JVM sibling module keeps its :test task.
  const fileNavigator = commandOf({
    'settings.gradle.kts':
      'pluginManagement { includeBuild("build-logic") }\ninclude(":app", ":modules:database", ":modules:jvm-core")\n',
    'gradle/libs.versions.toml': [
      '[plugins]',
      'android-application = { id = "com.android.application", version = "9.0.0" }',
      'android-library = { id = "com.android.library", version = "9.0.0" }',
      'filenavigator-application = { id = "filenavigator.application" }',
      'filenavigator-library = { id = "filenavigator.library" }',
      'kotlin-jvm = { id = "org.jetbrains.kotlin.jvm", version = "2.1.0" }',
    ].join('\n'),
    'build-logic/settings.gradle.kts': 'include(":convention")\n',
    'build-logic/convention/build.gradle.kts': [
      'gradlePlugin {',
      '  plugins {',
      '    register("library") {',
      '      id = "filenavigator.library"',
      '      implementationClass = "LibraryConventionPlugin"',
      '    }',
      '    register("application") {',
      '      id = "filenavigator.application"',
      '      implementationClass = "ApplicationConventionPlugin"',
      '    }',
      '  }',
      '}',
    ].join('\n'),
    'build-logic/convention/src/main/kotlin/LibraryConventionPlugin.kt': [
      'import org.gradle.api.Plugin',
      'import org.gradle.api.Project',
      'class LibraryConventionPlugin : Plugin<Project> {',
      '  override fun apply(target: Project) {',
      '    with(target) { pluginManager.applyPlugins("android-library", catalog = catalog) }',
      '  }',
      '}',
    ].join('\n'),
    'build-logic/convention/src/main/kotlin/ApplicationConventionPlugin.kt': [
      'import org.gradle.api.Plugin',
      'import org.gradle.api.Project',
      'class ApplicationConventionPlugin : Plugin<Project> {',
      '  override fun apply(target: Project) {',
      '    with(target) { pluginManager.applyPlugins("android-application", catalog = catalog) }',
      '  }',
      '}',
    ].join('\n'),
    'app/build.gradle.kts': 'plugins { alias(libs.plugins.filenavigator.application) }\n',
    'app/src/test/kotlin/AppTest.kt': 'class AppTest',
    'modules/database/build.gradle.kts': 'plugins { alias(libs.plugins.filenavigator.library) }\n',
    'modules/database/src/test/kotlin/DbTest.kt': 'class DbTest',
    'modules/jvm-core/build.gradle.kts': 'plugins { alias(libs.plugins.kotlin.jvm) }\n',
    'modules/jvm-core/src/test/kotlin/CoreTest.kt': 'class CoreTest',
  });
  const args = fileNavigator.args ?? [];
  assert.ok(args.includes('testDebugUnitTest'), JSON.stringify(args));
  assert.ok(args.includes(':modules:jvm-core:test'), JSON.stringify(args));
  assert.ok(!args.includes(':modules:database:test'), JSON.stringify(args));
  assert.ok(!args.includes(':app:test'), JSON.stringify(args));
  const reports = placesOf(fileNavigator);
  assert.ok(!reports[0]!.modules?.includes('!modules/database'), JSON.stringify(reports[0]));
  assert.ok(reports[0]!.modules?.includes('!modules/jvm-core'), JSON.stringify(reports[0]));

  // 2. Now-in-Android shape: catalog-derived plugin ID in gradlePlugin { plugins { register } }
  //    and packaged implementationClass applying "com.android.library" directly, with no AndroidManifest.xml.
  const niaLib = commandOf({
    'settings.gradle.kts': 'pluginManagement { includeBuild("build-logic") }\ninclude(":core")\n',
    'gradle/libs.versions.toml': [
      '[plugins]',
      'acme-android-library = { id = "acme.android.library" }',
    ].join('\n'),
    'build-logic/convention/build.gradle.kts': [
      'gradlePlugin {',
      '  plugins {',
      '    register("androidLibrary") {',
      '      id = libs.plugins.acme.android.library.get().pluginId',
      '      implementationClass = "com.acme.AndroidLibraryConventionPlugin"',
      '    }',
      '  }',
      '}',
    ].join('\n'),
    'build-logic/convention/src/main/kotlin/com/acme/AndroidLibraryConventionPlugin.kt': [
      'package com.acme',
      'import org.gradle.api.Plugin',
      'import org.gradle.api.Project',
      'class AndroidLibraryConventionPlugin : Plugin<Project> {',
      '  override fun apply(target: Project) {',
      '    target.pluginManager.apply("com.android.library")',
      '  }',
      '}',
    ].join('\n'),
    'core/build.gradle.kts': 'plugins { alias(libs.plugins.acme.android.library) }\n',
    'core/src/test/kotlin/CoreTest.kt': 'class CoreTest',
  });
  assert.ok((niaLib.args ?? []).includes('testDebugUnitTest'), JSON.stringify(niaLib.args));
  assert.ok(niaLib.environment.includes('ANDROID_HOME'));

  // 3. Negative twin: a read-only plugin lookup (`target.plugins.findPlugin("com.android.library")`)
  //    in a convention plugin is NOT plugin application, so a java-library module keeps `:lib:test`.
  const lookupOnly = commandOf({
    'settings.gradle.kts':
      'pluginManagement { includeBuild("build-logic") }\ninclude(":app", ":lib")\n',
    'build-logic/settings.gradle.kts': 'include(":convention")\n',
    'build-logic/convention/build.gradle.kts': [
      'gradlePlugin {',
      '  plugins {',
      '    register("lib") {',
      '      id = "acme.lib"',
      '      implementationClass = "Convention"',
      '    }',
      '  }',
      '}',
    ].join('\n'),
    'build-logic/convention/src/main/kotlin/Convention.kt': [
      'import org.gradle.api.Plugin',
      'import org.gradle.api.Project',
      'class Convention : Plugin<Project> {',
      '  override fun apply(target: Project) {',
      '    val hasAndroid = target.plugins.findPlugin("com.android.library")',
      '  }',
      '}',
    ].join('\n'),
    'app/build.gradle.kts': 'plugins { id("com.android.application") }\n',
    'app/src/test/kotlin/AppTest.kt': 'class AppTest',
    'lib/build.gradle.kts': 'plugins { id("java-library"); id("acme.lib") }\n',
    'lib/src/test/java/LibTest.java': 'class LibTest {}',
  });
  assert.ok((lookupOnly.args ?? []).includes(':lib:test'), JSON.stringify(lookupOnly.args));
  assert.ok(placesOf(lookupOnly)[0]!.modules?.includes('!lib'));
});
