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

const build = (plugins: string) => `<build><plugins>${plugins}</plugins></build>`;
const failsafe = (goals: string, settings = '') =>
  plugin(
    'failsafe',
    `<executions><execution><goals>${goals}</goals>${settings}</execution></executions>`,
  );
const verify = '<goal>integration-test</goal><goal>verify</goal>';

test('Maven names integration classes without a matching execution', () => {
  const tests = {
    'src/test/java/CartTest.java': it,
    'src/test/java/shop/CartIT.java': `package shop; class CartIT { ${it} }`,
  };
  const files = (xml: string) => ({ 'pom.xml': root(xml), ...tests });
  const active = build(failsafe(verify));
  const commands = answerOf({ 'pom.xml': root(), 'src/test/java/CartTest.java': it }).commands;
  assert.deepEqual(notRun(files(active)), []);
  assert.deepEqual(answerOf(files(active)).commands, commands);
  const activation = '<activation><activeByDefault>true</activeByDefault></activation>';
  assert.deepEqual(
    notRun(files(`<profiles><profile>${activation}${active}</profile></profiles>`)),
    [],
  );
  for (const xml of [
    '',
    build(plugin('failsafe', '')),
    build(failsafe('<goal>verify</goal>')),
    build(failsafe(verify, '<phase>install</phase>')),
    build(failsafe(verify, config('<includes><include>**/OtherIT.java</include></includes>'))),
    build(failsafe(verify, config('<excludes><exclude>**/CartIT.java</exclude></excludes>'))),
    `<!-- ${active} -->`,
    `<profiles><profile>${active}</profile></profiles>`,
    `<build><pluginManagement><plugins>${failsafe(verify)}</plugins></pluginManagement></build>`,
  ]) {
    const missing = notRun(files(xml));
    assert.equal(missing.length, 1, xml);
    assert.deepEqual(missing[0]!.slice(0, 2), ['.', 'pom.xml']);
    assert.match(missing[0]![2]!, /CartIT.*Failsafe/u);
    assert.deepEqual(answerOf(files(xml)).commands, commands);
  }
  const include = config(
    '<includes><include>**/*IT.java</include><include>**/*Test.java</include></includes>',
  );
  assert.deepEqual(notRun(files(build(plugin('surefire', include)))), []);
  assert.deepEqual(
    notRun({ ...files(''), 'src/test/java/shop/CartIT.java': '// class CartIT { @Test }' }),
    [],
  );
});

test('Maven accepts integration tests alone and requires their reports', () => {
  const tests = {
    'api/pom.xml': child(),
    'api/src/test/java/ITCart.java': `class ITCart { ${it} }`,
    'api/src/test/kotlin/OrderITCase.kt': 'class OrderITCase { @Test fun works() {} }',
  };
  const files = (xml: string) => ({
    'pom.xml': root('<modules><module>api</module></modules>' + build(xml)),
    ...tests,
  });
  const active = files(failsafe(verify, '<phase>verify</phase>'));
  const answer = answerOf(active);
  assert.equal(answer.commands.length, 1);
  assert.deepEqual(notRun(active), []);
  const command = answer.commands[0]!;
  assert.equal(command.tool, 'mvn');
  assert.deepEqual(command.args, answerOf({ ...active, ...unit }).commands[0]!.args);
  assert.ok(command.reports !== 'stdout');
  assert.ok(
    command.reports.some(
      ({ files, optional }) => files.includes('/failsafe-reports/') && !optional,
    ),
  );
  assert.ok(
    !command.reports.some(
      ({ files, optional }) => files.includes('/surefire-reports/') && !optional,
    ),
  );
  for (const xml of [
    '',
    plugin('failsafe', ''),
    failsafe(verify, '<inherited>false</inherited>'),
    failsafe(verify, '<phase>${unknown}</phase>'),
    failsafe(verify, config('<skipITs>true</skipITs>')),
  ]) {
    assert.deepEqual(answerOf(files(xml)).commands, []);
    assert.ok(notRun(files(xml)).length > 0);
  }
});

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

test('Gradle names excluded JUnit tags only in the affected tests', () => {
  const sources = {
    'settings.gradle': "include 'api'",
    'build.gradle': '',
    'api/src/test/java/InvoiceTest.java': it,
    'api/src/test/kotlin/CartTest.kt':
      '@Tag("integration") class CartTest { @Test fun works() {} }',
    'api/src/test/java/OtherTest.java': `/* @Tag("slow") */ class OtherTest { ${it} }`,
  };
  const exclusion = 'tasks.test { useJUnitPlatform { excludeTags("slow", "integration") } }';
  const kotlin = { ...sources, 'api/build.gradle.kts': exclusion };
  const missing = notRun(kotlin);
  assert.equal(missing.length, 1);
  assert.deepEqual(missing[0]!.slice(0, 2), ['api', 'api/build.gradle.kts']);
  assert.match(missing[0]![2]!, /integration.*excludeTags/u);
  assert.deepEqual(answerOf(kotlin).commands, answerOf(sources).commands);
  const groovy = "test { useJUnitPlatform { excludeTags 'integration' } }";
  const shared = {
    ...gradle,
    'api/src/test/java/InvoiceTest.java': `class InvoiceTest { @org.junit.jupiter.api.Tag("integration") ${it} }`,
    'build.gradle': `subprojects { ${groovy} }`,
  };
  assert.deepEqual(
    notRun(shared).map(([folder, file]) => [folder, file]),
    [['api', 'build.gradle']],
  );
  for (const text of [
    exclusion.replace('integration', 'fast'),
    exclusion.replace('tasks.test', 'tasks.integrationTest'),
    `plugins { java } // ${exclusion}`,
  ])
    assert.deepEqual(notRun({ ...sources, 'api/build.gradle': text }), []);
  // V1.362: includeTags on `test` leaves out untagged tests (InvoiceTest / OtherTest) and is named.
  assert.deepEqual(
    notRun({ ...sources, 'api/build.gradle': exclusion.replace('excludeTags', 'includeTags') }),
    [
      [
        'api',
        'api/build.gradle',
        'filters tests through JUnit includeTags ("slow", "integration")',
      ],
    ],
  );
  assert.deepEqual(notRun({ ...sources, 'build.gradle': groovy }), []);
  const all = exclusion.replace('tasks.test', 'tasks.withType<Test>().configureEach');
  assert.deepEqual(notRun({ ...sources, 'api/build.gradle.kts': all }), missing);
  const extra = `${exclusion}\ntasks.register<Test>("slowTest") { useJUnitPlatform { includeTags("integration") } }`;
  assert.deepEqual(notRun({ ...sources, 'api/build.gradle.kts': extra }), missing);
  assert.deepEqual(
    notRun({ ...sources, 'api/build.gradle.kts': extra + '\ncheck.dependsOn("slowTest")' }),
    [],
  );
  const dynamic = exclusion.replace('"slow", "integration"', 'excluded');
  assert.match(
    notRun({ ...sources, 'api/build.gradle.kts': dynamic })[0]![2]!,
    /check excludeTags/u,
  );
});

test('V1.362: Gradle names JUnit includeTags directly and stays quiet without an active includeTags filter', () => {
  const twoTags = {
    'settings.gradle.kts': 'rootProject.name = "demo"\n',
    'src/test/java/UnitTest.java': `@Tag("fast") class UnitTest { ${it} }`,
    'src/test/java/SlowTest.java': `@Tag("slow") class SlowTest { ${it} }`,
  };
  const includeFast = 'tasks.test { useJUnitPlatform { includeTags("fast") } }';

  // Named: includeTags("fast") on test names the filter without counting classes or methods.
  assert.deepEqual(notRun({ ...twoTags, 'build.gradle.kts': includeFast }), [
    ['.', 'build.gradle.kts', 'filters tests through JUnit includeTags ("fast")'],
  ]);

  // Named: mixed method-level tags inside one class also name the filter.
  assert.deepEqual(
    notRun({
      'settings.gradle.kts': 'rootProject.name = "demo"\n',
      'build.gradle.kts': includeFast,
      'src/test/java/TwoTest.java':
        'class TwoTest { @Test @Tag("fast") void first() {} @Test @Tag("slow") void second() {} }',
    }),
    [['.', 'build.gradle.kts', 'filters tests through JUnit includeTags ("fast")']],
  );

  // Named: dynamic/unresolved includeTags expression -> plain "JUnit includeTags filter".
  assert.deepEqual(
    notRun({
      ...twoTags,
      'build.gradle.kts': 'tasks.test { useJUnitPlatform { includeTags(selectedTag) } }',
    }),
    [['.', 'build.gradle.kts', 'filters tests through JUnit includeTags filter']],
  );

  // Named: mixed expression + literal in one script emits one generic line; separate script keeps its own plain tags.
  assert.deepEqual(
    notRun({
      ...twoTags,
      'build.gradle.kts':
        'tasks.test { useJUnitPlatform { includeTags(System.getProperty("tag", "slow"), "fast") } }',
      'more.gradle.kts': 'tasks.test { useJUnitPlatform { includeTags("slow") } }',
    }),
    [
      ['.', 'build.gradle.kts', 'filters tests through JUnit includeTags filter'],
      ['.', 'more.gradle.kts', 'filters tests through JUnit includeTags ("slow")'],
    ],
  );

  // Named by file (not module): root subprojects block names root file, applied script names its own folder and file.
  assert.deepEqual(
    notRun({
      ...gradle,
      'build.gradle.kts': `subprojects { ${includeFast} }`,
    }),
    [['.', 'build.gradle.kts', 'filters tests through JUnit includeTags ("fast")']],
  );
  assert.deepEqual(
    notRun({
      ...gradle,
      'build.gradle': 'subprojects { apply from: "$rootDir/gradle/tests.gradle" }',
      'gradle/tests.gradle': includeFast,
    }),
    [['gradle', 'gradle/tests.gradle', 'filters tests through JUnit includeTags ("fast")']],
  );

  // Named: Groovy paren-less includeTags keeps plain literal tags.
  assert.deepEqual(
    notRun({
      ...twoTags,
      'build.gradle': "tasks.test { useJUnitPlatform { includeTags 'fast', 'unit' } }",
    }),
    [['.', 'build.gradle', 'filters tests through JUnit includeTags ("fast", "unit")']],
  );

  // Twin (nothing to name): no includeTags filter on test, string literals, and fixture scripts under src/test/ are ignored.
  assert.deepEqual(
    notRun({
      ...twoTags,
      'build.gradle.kts': 'tasks.test { useJUnitPlatform(); println("includeTags (fast)") }',
      'src/test/resources/fixture/build.gradle': includeFast,
    }),
    [],
  );

  // Twin (nothing to name): includeTags only on an extra task, not on `test` or `withType(Test)`.
  assert.deepEqual(
    notRun({
      ...twoTags,
      'build.gradle.kts':
        'tasks.register<Test>("smokeTest") { useJUnitPlatform { includeTags("fast") } }',
    }),
    [],
  );
});

test('V1.363: Maven names non-empty Surefire/Failsafe groups and excludedGroups without changing existing filters', () => {
  const mavenFiles = (xml: string) => ({
    'pom.xml': xml,
    'src/test/java/shop/CartTest.java': `package shop; class CartTest { ${it} }`,
  });

  // Named: Surefire excludedGroups and groups (with XML entity decoding), and Failsafe groups.
  assert.deepEqual(
    notRun(
      mavenFiles(root(build(plugin('surefire', config('<excludedGroups>slow</excludedGroups>'))))),
    ),
    [['.', 'pom.xml', 'filters tests through Maven Surefire <excludedGroups> (slow)']],
  );
  assert.deepEqual(
    notRun(
      mavenFiles(root(build(plugin('surefire', config('<groups>fast &amp; !slow</groups>'))))),
    ),
    [['.', 'pom.xml', 'filters tests through Maven Surefire <groups> (fast & !slow)']],
  );
  assert.deepEqual(
    notRun(mavenFiles(root(build(plugin('failsafe', config('<groups>integration</groups>')))))),
    [['.', 'pom.xml', 'filters tests through Maven Failsafe <groups> (integration)']],
  );
  // Opening tags with XML attributes (e.g. combine.self="override") are still recognized.
  assert.deepEqual(
    notRun(
      mavenFiles(
        root(
          build(
            plugin(
              'surefire',
              '<configuration combine.self="override"><groups combine.self="override">fast</groups></configuration>',
            ),
          ),
        ),
      ),
    ),
    [['.', 'pom.xml', 'filters tests through Maven Surefire <groups> (fast)']],
  );

  // Quiet twins: empty tags, comments, <properties>, <profiles>, and non-test plugins.
  for (const xml of [
    root(build(plugin('surefire', config('<trimStackTrace>false</trimStackTrace>')))),
    root(build(plugin('surefire', config('<excludedGroups></excludedGroups><groups>  </groups>')))),
    root(build(plugin('surefire', config('<!-- <excludedGroups>slow</excludedGroups> -->')))),
    root(
      '<properties><groups>fast</groups><excludedGroups>slow</excludedGroups></properties>' +
        build(plugin('surefire', '')),
    ),
    root(
      build(plugin('surefire', '')) +
        '<profiles><profile><id>fast</id>' +
        build(plugin('surefire', config('<excludedGroups>slow</excludedGroups>'))) +
        '</profile></profiles>',
    ),
    root(
      build(
        '<plugin><artifactId>maven-compiler-plugin</artifactId><configuration><groups>fast</groups></configuration></plugin>' +
          plugin('surefire', ''),
      ),
    ),
  ]) {
    assert.deepEqual(notRun(mavenFiles(xml)), [], xml);
  }
});

test('V1.363: Gradle names direct exclude/include and filter tests-matching calls while staying quiet on empty filter blocks, sub-blocks, and extra tasks', () => {
  const groovy = (body: string) => ({
    'settings.gradle': "rootProject.name = 'shop'\n",
    'build.gradle': `plugins { id 'java' }\ntest {\n  useJUnitPlatform()\n  ${body}\n}\n`,
    'src/test/java/CartTest.java': `class CartTest { ${it} }`,
  });
  const kotlin = (body: string) => ({
    'settings.gradle.kts': 'rootProject.name = "shop"\n',
    'build.gradle.kts': `plugins { java }\ntasks.test {\n  useJUnitPlatform()\n  ${body}\n}\n`,
    'src/test/java/CartTest.java': `class CartTest { ${it} }`,
  });

  // Named: Groovy and Kotlin exclude/include and filter { excludeTestsMatching / includeTestsMatching }.
  assert.deepEqual(notRun(groovy("exclude '**/ExtraTest*'")), [
    ['.', 'build.gradle', 'filters tests through Gradle exclude ("**/ExtraTest*")'],
  ]);
  assert.deepEqual(notRun(kotlin('exclude("**/ExtraTest*")')), [
    ['.', 'build.gradle.kts', 'filters tests through Gradle exclude ("**/ExtraTest*")'],
  ]);
  assert.deepEqual(notRun(kotlin('include("**/FastTest*")')), [
    ['.', 'build.gradle.kts', 'filters tests through Gradle include ("**/FastTest*")'],
  ]);
  assert.deepEqual(notRun(kotlin('filter { excludeTestsMatching("*ExtraTest") }')), [
    ['.', 'build.gradle.kts', 'filters tests through Gradle excludeTestsMatching ("*ExtraTest")'],
  ]);
  assert.deepEqual(notRun(groovy("filter { includeTestsMatching '*CartTest' }")), [
    ['.', 'build.gradle', 'filters tests through Gradle includeTestsMatching ("*CartTest")'],
  ]);
  assert.deepEqual(notRun(kotlin('exclude(dynamicPattern)')), [
    ['.', 'build.gradle.kts', 'filters tests through Gradle exclude filter'],
  ]);
  // Closure-based dynamic exclude/include filters name the filter kind.
  assert.deepEqual(
    notRun(groovy('exclude { element -> element.name.endsWith("SlowTest.class") }')),
    [['.', 'build.gradle', 'filters tests through Gradle exclude filter']],
  );
  assert.deepEqual(notRun(kotlin('include { it.name.contains("Fast") }')), [
    ['.', 'build.gradle.kts', 'filters tests through Gradle include filter'],
  ]);
  assert.deepEqual(
    notRun({
      'settings.gradle.kts': 'rootProject.name = "shop"\n',
      'build.gradle.kts':
        'tasks.withType<Test>().configureEach { useJUnitPlatform(); exclude("**/Slow*") }',
      'src/test/java/CartTest.java': `class CartTest { ${it} }`,
    }),
    [['.', 'build.gradle.kts', 'filters tests through Gradle exclude ("**/Slow*")']],
  );

  // Quiet twins: filter block without pattern, variable references before )/,/=, deeper sub-blocks, fileTree.exclude, and extra tasks.
  assert.deepEqual(notRun(kotlin('filter { isFailOnNoMatchingTests = false }')), []);
  assert.deepEqual(
    notRun(kotlin('val include = true\n  println(include)\n  listOf(include, false)')),
    [],
  );
  assert.deepEqual(
    notRun(
      kotlin(
        'doFirst { fileTree("libs") { exclude("*.tmp") }; filter { excludeTestsMatching("*Ignored") } }\n' +
          'filter { isFailOnNoMatchingTests = false; also { excludeTestsMatching("*Nested") } }',
      ),
    ),
    [],
  );
  assert.deepEqual(
    notRun({
      'settings.gradle.kts': 'rootProject.name = "shop"\n',
      'build.gradle.kts':
        'tasks.register<Test>("smokeTest") { exclude("**/Extra*"); filter { includeTestsMatching("*Fast") } }',
      'src/test/java/CartTest.java': `class CartTest { ${it} }`,
    }),
    [],
  );
});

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
  assert.deepEqual(wired("includeBuild('codegen')", globs), [
    ['.', 'build.gradle', 'filters tests through Gradle exclude ("**/*Slow.class")'],
  ]);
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

test('Maven reports the unit class missed by an integration-only Surefire selection', () => {
  const missing = (more: string) =>
    notRun({
      'pom.xml': root(
        build(
          plugin(
            'surefire',
            config('<includes><include>**/*IT.java</include>' + more + '</includes>'),
          ),
        ),
      ),
      'src/test/java/shop/CartTest.java': 'package shop; class CartTest { @Test void works() {} }',
      'src/test/java/shop/CartIT.java': 'package shop; class CartIT { @Test void works() {} }',
    });
  assert.deepEqual(missing('<include>**/*Test.java</include>'), []);
  assert.match(missing('')[0]?.[2] ?? '', /CartTest.*Surefire/u);
});

test('A wired Gradle task must select both the tag and its class', () => {
  const missing = (excluded: string) =>
    notRun({
      'settings.gradle': '',
      'src/test/java/shop/CartTest.java':
        'package shop; @Tag("integration") class CartTest { @Test void works() {} }',
      'build.gradle.kts': [
        'tasks.test { useJUnitPlatform { excludeTags("integration") } }',
        'tasks.register<Test>("slowTest") { useJUnitPlatform { includeTags("integration") }; exclude("' +
          excluded +
          '") }',
        'check.dependsOn("slowTest")',
      ].join('\n'),
    });
  assert.deepEqual(missing('**/OtherTest.class'), []);
  assert.match(missing('**/CartTest.class')[0]?.[2] ?? '', /integration.*excludeTags/u);
});

test('Maven evaluates Surefire %regex filters, JUnit Suite entry points, and negated default profile properties', () => {
  // 1. Surefire %regex includes/excludes (Guava shape): keeps unit tests selected while naming excluded classes.
  const guavaShape = answerOf({
    'pom.xml': root(
      '<properties><test.include>%regex[.*.class]</test.include></properties>' +
        '<modules><module>guava-tests</module></modules>' +
        '<build><pluginManagement><plugins>' +
        plugin(
          'surefire',
          config(
            '<includes><include>${test.include}</include></includes>' +
              '<excludes><exclude>%regex[.*PackageSanityTest.class]</exclude><exclude>%regex[.*Tester.class]</exclude></excludes>',
          ),
        ) +
        '</plugins></pluginManagement></build>',
    ),
    'guava-tests/pom.xml': child(
      '<build><testSourceDirectory>test</testSourceDirectory><plugins>' +
        plugin('surefire', '') +
        '</plugins></build>',
    ),
    'guava-tests/test/com/example/AsciiTest.java':
      'package com.example; class AsciiTest { @Test void ok() {} }',
    'guava-tests/test/com/example/PackageSanityTest.java':
      'package com.example; class PackageSanityTest { @Test void sanity() {} }',
  });
  assert.equal(guavaShape.commands.length, 1);
  assert.deepEqual(
    (guavaShape.notRun ?? []).map(({ folder, reason }) => [folder, reason]),
    [['guava-tests', 'shows no execution for PackageSanityTest — check the Surefire filters']],
  );

  // %regex[...] matches compiled .class paths only, never raw .java source extensions.
  const javaExtensionRegex = answerOf({
    'pom.xml': root(
      build(
        plugin(
          'surefire',
          config('<includes><include>%regex[.*CartTest.java]</include></includes>'),
        ),
      ),
    ),
    'src/test/java/shop/CartTest.java': 'package shop; class CartTest { @Test void works() {} }',
  });
  assert.deepEqual(javaExtensionRegex.commands, []);
  assert.match(javaExtensionRegex.notRun?.[0]?.reason ?? '', /CartTest.*Surefire/u);

  // 2. JUnit 3 TestSuite chains and JUnit 5 @Suite entry points credit ONLY referenced classes,
  //    refuse empty suites, and still report unreferenced unit tests under notRun.
  const jodaShape = answerOf({
    'pom.xml': root(
      build(
        plugin(
          'surefire',
          config('<includes><include>**/TestAllPackages.java</include></includes>'),
        ),
      ),
    ),
    'src/test/java/org/example/TestAllPackages.java': [
      'package org.example;',
      'public class TestAllPackages extends TestCase {',
      '  public static Test suite() {',
      '    TestSuite suite = new TestSuite();',
      '    suite.addTest(org.example.sub.TestAll.suite());',
      '    return suite;',
      '  }',
      '}',
    ].join('\n'),
    'src/test/java/org/example/sub/TestAll.java': [
      'package org.example.sub;',
      'public class TestAll extends TestCase {',
      '  public static Test suite() {',
      '    TestSuite suite = new TestSuite();',
      '    suite.addTestSuite(TestDateTime.class);',
      '    return suite;',
      '  }',
      '}',
    ].join('\n'),
    'src/test/java/org/example/sub/TestDateTime.java':
      'package org.example.sub; public class TestDateTime extends TestCase { public void testNow() {} }',
  });
  assert.equal(jodaShape.commands.length, 1);
  assert.deepEqual(jodaShape.notRun ?? [], []);

  const emptySuiteRefusal = answerOf({
    'pom.xml': root(
      build(
        plugin(
          'surefire',
          config('<includes><include>**/TestAllPackages.java</include></includes>'),
        ),
      ),
    ),
    'src/test/java/org/example/TestAllPackages.java':
      'package org.example; public class TestAllPackages extends TestCase { public static Test suite() { return new TestSuite(); } }',
    'src/test/java/org/example/TestDateTime.java':
      'package org.example; public class TestDateTime extends TestCase { public void testNow() {} }',
  });
  assert.deepEqual(emptySuiteRefusal.commands, []);
  assert.match(emptySuiteRefusal.notRun?.[0]?.reason ?? '', /TestDateTime.*Surefire/u);

  const suiteAnnotationShape = answerOf({
    'pom.xml': root(
      build(plugin('surefire', config('<includes><include>**/*Suite.java</include></includes>'))),
    ),
    'src/test/java/org/example/EurekaClientSuite.java':
      'package org.example; @Suite @SelectClasses({ EurekaClientTests.class }) class EurekaClientSuite {}',
    'src/test/java/org/example/EurekaClientTests.java':
      'package org.example; class EurekaClientTests { @Test void ok() {} }',
  });
  assert.equal(suiteAnnotationShape.commands.length, 1);
  assert.deepEqual(suiteAnnotationShape.notRun ?? [], []);

  const partialSuiteAnnotation = answerOf({
    'pom.xml': root(
      build(plugin('surefire', config('<includes><include>**/*Suite.java</include></includes>'))),
    ),
    'src/test/java/org/example/ShopSuite.java':
      'package org.example; @Suite @SelectClasses({ CartTest.class }) class ShopSuite {}',
    'src/test/java/org/example/CartTest.java':
      'package org.example; class CartTest { @Test void ok() {} }',
    'src/test/java/org/example/BillTest.java':
      'package org.example; class BillTest { @Test void ok() {} }',
  });
  assert.equal(partialSuiteAnnotation.commands.length, 1);
  assert.deepEqual(
    (partialSuiteAnnotation.notRun ?? []).map(({ reason }) => reason),
    ['shows no execution for BillTest — check the Surefire filters'],
  );

  const nonSuiteInclude = notRun({
    'pom.xml': root(
      build(
        plugin('surefire', config('<includes><include>**/OnlyOneTest.java</include></includes>')),
      ),
    ),
    'src/test/java/org/example/OnlyOneTest.java':
      'package org.example; class OnlyOneTest { @Test void ok() {} }',
    'src/test/java/org/example/OtherTest.java':
      'package org.example; class OtherTest { @Test void ok() {} }',
  });
  assert.match(nonSuiteInclude[0]?.[2] ?? '', /OtherTest.*Surefire/u);

  // 3. Negated default property profile activation (!skipDocker, S3Mock shape): in Maven,
  //    <activation><property> inspects CLI -D properties only (never pom.xml <properties> like
  //    <skipDocker>false</skipDocker>), while positive properties or Temrax's own -D flags do not activate.
  const s3Mock = (
    propBlock = '',
    activationProp = '!skipDocker',
    extraFiles: Record<string, string> = {},
  ) =>
    answerOf({
      'pom.xml': root(
        `${propBlock}<modules><module>server</module><module>integration-tests</module><module>testsupport</module></modules>`,
      ),
      'server/pom.xml': child(),
      'server/src/test/java/ServerTest.java': it,
      'integration-tests/pom.xml': child(
        `<profiles><profile><id>run-integration-tests</id><activation><property><name>${activationProp}</name></property></activation>${build(failsafe(verify))}</profile></profiles>`,
      ),
      'integration-tests/src/test/java/shop/BucketIT.java': `package shop; class BucketIT { ${it} }`,
      'testsupport/pom.xml': child(
        `<profiles><profile><id>build-testcontainers</id><activation><property><name>${activationProp}</name></property></activation><modules><module>testcontainers</module></modules></profile></profiles>`,
      ),
      'testsupport/testcontainers/pom.xml': child('', '<relativePath>../pom.xml</relativePath>'),
      'testsupport/testcontainers/src/test/java/ContainerTest.java': it,
      ...extraFiles,
    });
  assert.deepEqual(s3Mock().notRun ?? [], []);
  assert.deepEqual(
    s3Mock('<properties><skipDocker>false</skipDocker></properties>').notRun ?? [],
    [],
  );
  assert.deepEqual(
    s3Mock('<properties><skipDocker>false</skipDocker></properties>', '!skipDocker', {
      '.mvn/maven.config': '-T 1C\n',
    }).notRun ?? [],
    [],
  );
  assert.ok(
    s3Mock('<properties><skipDocker>false</skipDocker></properties>', '!skipDocker', {
      '.mvn/maven.config': '-DskipDocker=true\n',
    }).notRun?.some((e) => /BucketIT/u.test(e.reason)),
  );
  assert.ok(
    s3Mock('', '!maven.build.cache.enabled').notRun?.some((e) => /BucketIT/u.test(e.reason)),
  );
  assert.ok(s3Mock('', 'runITs').notRun?.some((e) => /BucketIT/u.test(e.reason)));
});

test('standalone nested Maven subprojects missing from root <modules> are excluded and named in notRun', () => {
  // AI-IAM shape: root pom.xml has no <modules>, while mcp-gateway/pom.xml is an independent
  // Maven project with tests. Root mvn clean verify never builds mcp-gateway, so Surefire report
  // patterns must exclude !mcp-gateway and list it in notRun.
  const aiIam = answerOf({
    'pom.xml': root(),
    'src/test/java/com/iam/RootTest.java': it,
    'mcp-gateway/pom.xml': root(),
    'mcp-gateway/src/test/java/com/mcpgateway/GatewayTest.java': it,
  });
  assert.equal(aiIam.commands.length, 1);
  const reports = aiIam.commands[0]!.reports;
  assert.ok(Array.isArray(reports));
  assert.ok(reports[0]!.modules?.includes('!mcp-gateway'), JSON.stringify(reports[0]));
  assert.ok(reports[2]!.modules?.includes('!mcp-gateway'), JSON.stringify(reports[2]));
  assert.deepEqual(aiIam.notRun, [
    { folder: 'mcp-gateway', file: 'pom.xml', reason: 'does not include this module' },
  ]);

  // Valid twin: when root pom.xml declares <module>mcp-gateway</module>, it is included and not in notRun.
  const included = answerOf({
    'pom.xml': root('<modules><module>mcp-gateway</module></modules>'),
    'src/test/java/com/iam/RootTest.java': it,
    'mcp-gateway/pom.xml': child(),
    'mcp-gateway/src/test/java/com/mcpgateway/GatewayTest.java': it,
  });
  assert.equal(included.commands.length, 1);
  const includedReports = included.commands[0]!.reports;
  assert.ok(Array.isArray(includedReports));
  assert.ok(!includedReports[0]!.modules?.includes('!mcp-gateway'));
  assert.deepEqual(included.notRun ?? [], []);
});

test('Maven skips GPG signing when maven-gpg-plugin:sign is unconditionally bound during verify', () => {
  const gpgPlugin = (phase = '<phase>verify</phase>') =>
    '<plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-gpg-plugin</artifactId>' +
    `<executions><execution><id>sign-artifacts</id>${phase}<goals><goal>sign</goal></goals></execution></executions></plugin>`;

  // maxwell shape: unconditional maven-gpg-plugin:sign in <build><plugins> would fail in clean verify.
  const maxwell = answerOf({
    'pom.xml': root(build(gpgPlugin())),
    'src/test/java/com/zendesk/maxwell/MaxwellTest.java': it,
  });
  assert.equal(maxwell.commands.length, 1);
  assert.ok(
    (maxwell.commands[0]!.args ?? []).includes('-Dgpg.skip=true'),
    JSON.stringify(maxwell.commands[0]!.args),
  );
  assert.deepEqual((maxwell.commands[0]!.args ?? []).slice(-2), ['clean', 'verify']);

  // Valid twin A: maven-gpg-plugin inside a non-default release profile does not add -Dgpg.skip=true.
  const releaseProfile = answerOf({
    'pom.xml': root(
      `<profiles><profile><id>release</id>${build(gpgPlugin())}</profile></profiles>`,
    ),
    'src/test/java/com/example/AppTest.java': it,
  });
  assert.equal(releaseProfile.commands.length, 1);
  assert.ok(!(releaseProfile.commands[0]!.args ?? []).includes('-Dgpg.skip=true'));

  // Valid twin B: maven-gpg-plugin only inside <pluginManagement> does not add -Dgpg.skip=true.
  const managedOnly = answerOf({
    'pom.xml': root(
      `<build><pluginManagement><plugins>${gpgPlugin()}</plugins></pluginManagement></build>`,
    ),
    'src/test/java/com/example/AppTest.java': it,
  });
  assert.equal(managedOnly.commands.length, 1);
  assert.ok(!(managedOnly.commands[0]!.args ?? []).includes('-Dgpg.skip=true'));

  // Valid twin C: maven-gpg-plugin bound only to deploy (after verify) does not add -Dgpg.skip=true.
  const deployOnly = answerOf({
    'pom.xml': root(build(gpgPlugin('<phase>deploy</phase>'))),
    'src/test/java/com/example/AppTest.java': it,
  });
  assert.equal(deployOnly.commands.length, 1);
  assert.ok(!(deployOnly.commands[0]!.args ?? []).includes('-Dgpg.skip=true'));

  // Valid twin D: explicit -Dgpg.skip=false in .mvn/maven.config is respected (never contradicted).
  const explicitFalse = answerOf({
    'pom.xml': root(build(gpgPlugin())),
    '.mvn/maven.config': '-Dgpg.skip=false\n',
    'src/test/java/com/example/AppTest.java': it,
  });
  assert.equal(explicitFalse.commands.length, 1);
  assert.ok(!(explicitFalse.commands[0]!.args ?? []).includes('-Dgpg.skip=true'));
});
