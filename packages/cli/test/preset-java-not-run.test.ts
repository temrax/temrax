// Tests that a Maven or Gradle build leaves out are named with the module and the reason, and the
// nearest build that does run them is not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands } from '../src/presets/java.ts';

type Files = Readonly<Record<string, string>>;

function answerOf(files: Files) {
  const answer = commands({ paths: Object.keys(files), read: (path) => files[path] ?? null });
  assert.ok(typeof answer !== 'string', 'expected an answer');
  return answer;
}
const notRun = (files: Files) =>
  (answerOf(files).notRun ?? []).map(({ folder, file, reason }) => [folder, file, reason]);

const it = '@Test void works() {}';
const plugin = (name: string, inside: string) =>
  `<plugin><artifactId>maven-${name}-plugin</artifactId>${inside}</plugin>`;
const config = (inside: string) => `<configuration>${inside}</configuration>`;
const child = (inside = '', relative = '') =>
  `<project><parent><artifactId>root</artifactId>${relative}</parent><artifactId>child</artifactId>${inside}</project>`;
const root = (inside = '') => `<project><artifactId>root</artifactId>${inside}</project>`;
const unit = { 'api/pom.xml': child(), 'api/src/test/java/InvoiceTest.java': it };

test('Maven: end-to-end tests behind a property of their own are named', () => {
  // The build of a real project with ten such tests, reduced to what decides.
  const e2e = (value: string) => ({
    'pom.xml': root(),
    ...unit,
    'e2e/pom.xml': child(
      `<properties><skipE2E>${value}</skipE2E></properties><build>` +
        plugin('surefire', config('<skip>true</skip>')) +
        plugin(
          'failsafe',
          config(
            '<skipTests>${skipE2E}</skipTests><includes><include>**/*E2ET.java</include></includes>',
          ),
        ) +
        '</build>',
    ),
    'e2e/src/test/java/AbstractE2ET.java': 'abstract class AbstractE2ET {}',
    'e2e/src/test/java/UploadE2ET.java': it,
  });
  const files = e2e('true');
  assert.deepEqual(notRun(files), [
    [
      'e2e',
      'e2e/pom.xml',
      'sets <skipE2E>true</skipE2E>, and maven-failsafe-plugin takes <skipTests> from it',
    ],
  ]);
  assert.equal(answerOf(files).commands.length, 1);
  assert.deepEqual(notRun(e2e('false')), []);
});

test('Maven: each switch counts for the tests of its plugin alone', () => {
  const both = { 'src/test/java/InvoiceTest.java': it, 'src/test/java/InvoiceIT.java': it };
  const named = (pom: string, files: Files = both) => notRun({ 'pom.xml': pom, ...files });
  const property = (name: string) => root(`<properties><${name}>true</${name}></properties>`);
  for (const name of ['skipTests', 'maven.test.skip', 'maven.test.skip.exec', 'skipITs'])
    assert.deepEqual(named(property(name)), [['.', 'pom.xml', `sets <${name}>true</${name}>`]]);
  // The switch of the integration tests leaves the unit tests alone.
  assert.deepEqual(named(property('skipITs'), { 'src/test/java/InvoiceTest.java': it }), []);
  const surefire = root(plugin('surefire', config('<skip>true</skip>')) + plugin('failsafe', ''));
  assert.deepEqual(named(surefire), [
    ['.', 'pom.xml', 'sets <skip>true</skip> for maven-surefire-plugin'],
  ]);
  assert.deepEqual(named(surefire, { 'src/test/java/InvoiceIT.java': it }), []);
  // A module without tests has nothing to name.
  assert.deepEqual(
    named(property('skipTests'), { 'src/test/java/Helper.java': 'class Helper {}' }),
    [],
  );
});

test('Maven: what does not apply is no reason', () => {
  const skip = '<properties><maven.test.skip>true</maven.test.skip></properties>';
  const tests = { 'src/test/java/InvoiceTest.java': it };
  for (const pom of [
    root(`<profiles><profile><id>quick</id>${skip}</profile></profiles>`),
    root(`<!-- ${skip} -->`),
    root('<properties><enforcer.skip>true</enforcer.skip></properties>'),
    root(plugin('jar', config('<skip>true</skip>'))),
    root(
      '<properties><skipTests>true</skipTests></properties>' +
        plugin('surefire', config('<skipTests>false</skipTests>')),
    ),
    root(plugin('surefire', config('<skip>${unknown}</skip>'))),
    root(plugin('surefire', config('<skip>${(not) a [name}</skip>'))),
    root('<properties><skipTests>${skipTests}</skipTests></properties>'),
  ])
    assert.deepEqual(notRun({ 'pom.xml': pom, ...tests }), [], pom);
  // A project in the test data of another one is no module.
  const sample = 'src/test/resources/sample/';
  assert.deepEqual(
    notRun({
      ...{ 'pom.xml': root(), ...tests },
      ...{ [sample + 'pom.xml']: root(skip), [sample + 'src/test/java/OldTest.java']: it },
    }),
    [],
  );
});

test('Maven: an execution counts when no other one is left to run', () => {
  const execution = (id: string, inside: string) =>
    `<execution><id>${id}</id>${inside}</execution>`;
  const off = config('<skip>true</skip>');
  const named = (name: string, ...executions: string[]) =>
    notRun({
      'pom.xml': root(plugin(name, `<executions>${executions.join('')}</executions>`)),
      'src/test/java/InvoiceTest.java': it,
      'src/test/java/InvoiceIT.java': it,
    }).length;
  assert.equal(named('failsafe', execution('verify', off)), 1);
  assert.equal(named('failsafe', execution('fast', ''), execution('slow', off)), 0);
  assert.equal(named('surefire', execution('default-test', off)), 1);
  assert.equal(named('surefire', execution('default-test', off), execution('unit', '')), 0);
  assert.equal(named('surefire', execution('slow', off)), 0);
});

test('Maven: a module inherits from the parent it names', () => {
  const skip = '<properties><skipTests>true</skipTests></properties>';
  const named = (files: Files) =>
    notRun({ 'api/src/test/java/InvoiceTest.java': it, ...files }).map(([, file]) => file);
  assert.deepEqual(named({ 'pom.xml': root(skip), 'api/pom.xml': child() }), ['pom.xml']);
  // Its own value comes first, and neither a parent from elsewhere nor none at all inherits.
  const on = '<properties><skipTests>false</skipTests></properties>';
  assert.deepEqual(named({ 'pom.xml': root(skip), 'api/pom.xml': child(on) }), []);
  assert.deepEqual(
    named({ 'pom.xml': root(skip), 'api/pom.xml': child('', '<relativePath/>') }),
    [],
  );
  assert.deepEqual(named({ 'pom.xml': root(skip), 'api/pom.xml': '<project/>' }), []);
  const other = child().replace('>root<', '>spring-boot-starter-parent<');
  assert.deepEqual(named({ 'pom.xml': root(skip), 'api/pom.xml': other }), []);
  // The parent may lie beside the module.
  const beside = child('', '<relativePath>../parent</relativePath>');
  assert.deepEqual(
    named({ 'pom.xml': '<project/>', 'parent/pom.xml': root(skip), 'api/pom.xml': beside }),
    ['parent/pom.xml'],
  );
});

test('Maven: with nothing left to run there is no command', () => {
  const pom = root('<properties><skipTests>true</skipTests></properties>');
  const files = { 'pom.xml': pom, 'src/test/java/InvoiceTest.java': it };
  assert.deepEqual(answerOf(files).commands, []);
  assert.equal(notRun(files).length, 1);
  assert.equal(answerOf({ ...files, 'pom.xml': root() }).commands.length, 1);
});

const gradle = {
  'settings.gradle': "include 'api'",
  'build.gradle': '',
  'api/build.gradle': '',
  'api/src/test/java/InvoiceTest.java': it,
};

test('Gradle: the tests of an included build are named, those of a module are not', () => {
  const tests = { 'codegen/src/functionalTest/java/PluginTest.java': it };
  const wired = (text: string, build = '') =>
    notRun({
      ...gradle,
      ...tests,
      'settings.gradle': `include 'api'\n${text}`,
      'build.gradle': build,
    });
  const expected = [
    [
      'codegen',
      'settings.gradle',
      'adds it with includeBuild, and check does not start the tests of an included build',
    ],
  ];
  assert.deepEqual(wired("pluginManagement {\n  includeBuild('codegen')\n}"), expected);
  assert.deepEqual(wired('includeBuild "./codegen/"'), expected);
  // The root can ask for them, and a build without tests has none to name.
  const asks = "tasks.named('check') { dependsOn gradle.includedBuild('codegen').task(':check') }";
  assert.deepEqual(wired("includeBuild('codegen')", asks), []);
  assert.deepEqual(
    notRun({ ...gradle, 'settings.gradle': "include 'api'\nincludeBuild('codegen')" }),
    [],
  );
  // A name with characters of a pattern, and a glob that looks like the start of a comment.
  const odd = { 'my build (1)/src/test/java/OddTest.java': it };
  const spaced = {
    ...gradle,
    ...odd,
    'settings.gradle': "include 'api'\nincludeBuild('my build (1)')",
  };
  assert.deepEqual(
    notRun(spaced).map(([folder]) => folder),
    ['my build (1)'],
  );
  const globs = `test { exclude '**/*Slow.class' }\n${asks}\njar { exclude '**/*.txt' }`;
  assert.deepEqual(wired("includeBuild('codegen')", globs), []);
  for (const text of ["// includeBuild('codegen')", "includeBuild('../codegen')"])
    assert.ok(wired(text).every(([, , reason]) => !reason!.includes('includeBuild')));
});

test('Gradle: a Cucumber task that check does not start is named', () => {
  const features = { 'e2e/src/test/resources/pay.feature': 'Feature: pay' };
  const runner = "plugins { id 'se.thinkcode.cucumber-runner' version '0.0.14' }\n";
  const named = (build: string, more: Files = {}) =>
    notRun({
      ...gradle,
      'settings.gradle': "include 'api', 'e2e'",
      ...features,
      'e2e/build.gradle': build,
      ...more,
    });
  const expected = [
    ['e2e', 'e2e/build.gradle', 'has a task of its own for Cucumber, and check does not start it'],
  ];
  assert.deepEqual(named(runner), expected);
  assert.deepEqual(
    named('tasks.register("cucumber", JavaExec) { mainClass = "io.cucumber.core.cli.Main" }'),
    expected,
  );
  // The build starts it with check, or JUnit starts the same features with the unit tests.
  assert.deepEqual(named(runner + "check.dependsOn('cucumber')"), []);
  const suite = '@Suite @IncludeEngines("cucumber") public class TestRunner {}';
  assert.deepEqual(named(runner, { 'e2e/src/test/java/TestRunner.java': suite }), []);
  assert.deepEqual(notRun({ ...gradle, 'e2e/build.gradle': runner }), []);
});

test('Gradle: a further test folder is named until the build adds it to check', () => {
  const tests = { 'api/src/integrationTest/java/ServerTest.java': it };
  const named = (files: Files) => notRun({ ...gradle, ...tests, ...files });
  const expected = [
    ['api', 'api/build.gradle', 'does not add the tests in "src/integrationTest" to check'],
  ];
  assert.deepEqual(named({}), expected);
  // The unit tests alone, or another module, do not start them.
  assert.deepEqual(named({ 'api/build.gradle': 'check.dependsOn("test")' }), expected);
  assert.deepEqual(named({ 'web/build.gradle': 'check.dependsOn("integrationTest")' }), expected);
  for (const files of [
    { 'api/build.gradle': "check.dependsOn 'integrationTest'" },
    {
      'api/build.gradle': 'tasks.check {\n  dependsOn(testing.suites.named("integrationTest"))\n}',
    },
    { 'build.gradle': 'subprojects { check.dependsOn "itTest" }' },
    { 'buildSrc/src/main/groovy/tests.gradle': 'check.dependsOn(tasks.integrationTest)' },
    { 'api/build.gradle': "plugins { id 'com.netflix.nebula.integtest' version '13' }" },
  ] as Files[])
    assert.deepEqual(named(files), [], JSON.stringify(files));
  const helpers = { 'api/src/testFixtures/java/FakeTest.java': it };
  assert.deepEqual(notRun({ ...gradle, ...helpers }), []);
});
