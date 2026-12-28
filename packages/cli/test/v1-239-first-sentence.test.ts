// V1.239: real-shape checks for first-sentence stop reasons:
// (1) a build that stops before any test runs (Apache RAT in commons-csv),
// (2) a Kotlin project with reversed <sourceSet>/src layout (kotlinx.collections.immutable),
// (3) `temrax deliver` against a local bare origin.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../src/cli.ts';
import { tailLines } from '../src/commands/answer.ts';
import { cures } from '../src/cures.ts';
import { deliver, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  holding,
  PASSED,
  type ToolPlan,
} from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });

const MAVEN_REPORTS = [
  {
    files: '{module}/target/surefire-reports/TEST-*.xml',
    modules: [
      '{module}/src/test/java/**/Test*.java',
      '{module}/src/test/java/**/*Test.java',
      '{module}/src/test/kotlin/**/*Test.kt',
    ],
  },
  { files: '{module}/target/failsafe-reports/TEST-*.xml', optional: true },
  {
    files: '{module}/target/*-reports/TEST-*.xml',
    modules: ['{module}/src/test/java/**/*.kt', '{module}/src/test/kotlin/**/*.kt'],
  },
] as const;

const APACHE_RAT_OUTPUT = [
  '[INFO] Scanning for projects...',
  '[INFO] ------------------< org.apache.commons:commons-csv >-------------------',
  '[INFO] Building Apache Commons CSV 1.14.2-SNAPSHOT',
  '[INFO] --- apache-rat:0.18:check (rat-check) @ commons-csv ---',
  '[ERROR] Unexpected count for UNAPPROVED, limit is [0,0].  Count: 1',
  'Files with unapproved licenses:',
  '  src/test/java/org/apache/commons/csv/QuotedPairTest.java',
  '[INFO] ------------------------------------------------------------------------',
  '[ERROR] BUILD FAILURE',
  '[ERROR] Failed to execute goal org.apache.rat:apache-rat-plugin:0.18:check (rat-check) on project commons-csv: Counter(s) UNAPPROVED exceeded minimum or maximum values. See RAT report in: target/rat.txt. -> [Help 1]',
  '[ERROR] ',
  '[ERROR] To see the full stack trace of the errors, re-run Maven with the -e switch.',
  '[ERROR] Re-run Maven using the -X switch to enable full debug logging.',
  '[ERROR] ',
  '[ERROR] For more information about the errors and possible solutions, please read the following articles:',
  '[ERROR] [Help 1] http://cwiki.apache.org/confluence/display/MAVEN/MojoFailureException',
  '',
].join('\n');

function commitAll(folder: string, files: Readonly<Record<string, string>>, message = 'init') {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(folder, ...rel.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  git(folder, ['add', '.']);
  git(folder, ['commit', '--quiet', '--message', message]);
}

function repoWith(t: test.TestContext, name: string, files: Readonly<Record<string, string>>) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return { root, folder, host, lines };
}

test('V1.239 (1): build stopping before any test runs says so and shows the last lines of its output', async (t) => {
  const mavenConfig = configuration([command({ name: 'maven', reports: [...MAVEN_REPORTS] })]);
  const world = commandWorld(
    t,
    {
      ...plan({ exit: 1, print: APACHE_RAT_OUTPUT }),
      'src/test/java/org/apache/commons/csv/QuotedPairTest.java': 'class QuotedPairTest {}',
    },
    mavenConfig,
  );
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.equal(line.outcome, 'failed');
  assert.equal(line.reason, 'red_evidence');
  assert.equal(line.green, null);

  const [cmd] = line.commands;
  assert.equal(cmd.name, 'maven');
  assert.equal(cmd.exit, 1);
  assert.deepEqual(cmd.failed, []);
  assert.deepEqual(cmd.problems, ['The build stopped before the tests ran (exit code 1).']);
  assert.ok(Array.isArray(cmd.outputTail), JSON.stringify(cmd));
  assert.ok(
    cmd.outputTail.some((entry: string) =>
      entry.includes('org.apache.rat:apache-rat-plugin:0.18:check'),
    ),
    JSON.stringify(cmd.outputTail),
  );
  assert.ok(
    cmd.outputTail.some((entry: string) => entry.includes('Unexpected count for UNAPPROVED')),
    JSON.stringify(cmd.outputTail),
  );

  assert.match(line.hint, /^The build stopped before the tests ran\./u);
  assert.match(line.hint, /org\.apache\.rat:apache-rat-plugin:0\.18:check/u);
  assert.match(line.hint, /Unexpected count for UNAPPROVED/u);
  assert.match(line.hint, /"output"/u);
  assert.doesNotMatch(line.hint, /No report at|dependencies are not installed|does not compile/iu);

  // Full output is kept in the private output file and never written to verify-result.json, evidence or journal.
  const state = join(world.home, '.temrax', 'state');
  assert.deepEqual(holding(state, 'org.apache.rat:apache-rat-plugin:0.18:check'), [cmd.output]);
  assert.equal(readFileSync(cmd.output, 'utf8'), APACHE_RAT_OUTPUT);
  assert.equal(git(world.repository, ['status', '--porcelain', '--ignored']), '');

  // Valid counterpart: once the licence header is fixed and Maven writes the Surefire report, verify passes.
  const greenWorld = commandWorld(
    t,
    {
      ...plan({
        exit: 0,
        write: { 'target/surefire-reports/TEST-QuotedPairTest.xml': PASSED },
      }),
      'src/test/java/org/apache/commons/csv/QuotedPairTest.java': 'class QuotedPairTest {}',
    },
    mavenConfig,
  );
  const green = await greenWorld.verify();
  assert.equal(green.exit, EXIT.passed, JSON.stringify(green.line));
  assert.equal(green.line.outcome, 'passed');
  assert.equal(green.line.hint, undefined);
  assert.equal(green.line.commands[0].output, undefined);
  assert.equal(green.line.commands[0].outputTail, undefined);
});

test('V1.239 (1): build-stop tail sanitizes control chars, redacts secrets, bounds length, and handles silent or counterpart stops', async (t) => {
  const own = configuration([command()]);
  const secretToken = ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3'].join('_');
  const noisyLines = [
    ...Array.from({ length: 25 }, (_, i) => `early-line-${i + 1}`),
    `\u001b[31m[ERROR] bad\u0007token: ${secretToken}\u001b[0m`,
    `[ERROR] ${'x'.repeat(600)}`,
    '[ERROR] final build stop line',
  ].join('\n');

  const noisy = await commandWorld(t, plan({ exit: 2, print: noisyLines + '\n' }), own).verify();
  assert.equal(noisy.exit, EXIT.domainBlocked);
  assert.equal(noisy.line.reason, 'red_evidence');
  const [noisyCmd] = noisy.line.commands;
  assert.deepEqual(noisyCmd.problems, ['The build stopped before the tests ran (exit code 2).']);
  assert.ok(Array.isArray(noisyCmd.outputTail));
  assert.ok(noisyCmd.outputTail.length <= 20, String(noisyCmd.outputTail.length));
  assert.ok(!noisyCmd.outputTail.includes('early-line-1'));
  assert.ok(noisyCmd.outputTail.includes('[withheld]'), JSON.stringify(noisyCmd.outputTail));
  assert.ok(
    noisyCmd.outputTail.includes('[ERROR] final build stop line'),
    JSON.stringify(noisyCmd.outputTail),
  );
  assert.ok(!JSON.stringify(noisy.line).includes(secretToken));
  assert.ok(!JSON.stringify(noisy.line).includes('\u001b'));
  assert.ok(!JSON.stringify(noisy.line).includes('\u0007'));
  assert.ok(noisyCmd.outputTail.join('\n').length <= 2048);
  assert.ok(
    noisyCmd.outputTail.every((entry: string) => entry.length <= 400),
    JSON.stringify(noisyCmd.outputTail.map((entry: string) => entry.length)),
  );
  assert.ok(
    noisyCmd.outputTail.some((entry: string) => entry.length === 400 && entry.endsWith('…')),
    JSON.stringify(noisyCmd.outputTail),
  );
  assert.match(noisy.line.hint, /^The build stopped before the tests ran\./u);
  assert.match(noisy.line.hint, /\[ERROR\] final build stop line/u);

  // Silent build-stop twin: prints nothing, does not promise an "output" file.
  const silentStop = await commandWorld(t, plan({ exit: 1 }), own).verify();
  assert.equal(silentStop.line.reason, 'red_evidence');
  assert.deepEqual(silentStop.line.commands[0].problems, [
    'The build stopped before the tests ran (exit code 1).',
  ]);
  assert.equal(silentStop.line.commands[0].output, undefined);
  assert.equal(silentStop.line.commands[0].outputTail, undefined);
  assert.match(
    silentStop.line.hint,
    /^The build stopped before the tests ran, and it printed nothing\./u,
  );
  assert.doesNotMatch(silentStop.line.hint, /"output"/u);

  // Whitespace-only build-stop twin: keeps the output file without an empty tail block.
  const blankStop = await commandWorld(t, plan({ exit: 1, print: '   \r\n\t\n' }), own).verify();
  assert.equal(blankStop.line.reason, 'red_evidence');
  assert.equal(blankStop.line.commands[0].outputTail, undefined);
  assert.ok(typeof blankStop.line.commands[0].output === 'string');
  assert.match(
    blankStop.line.hint,
    /^The build stopped before the tests ran\. The end of the file under "output" shows what it printed\./u,
  );
  assert.doesNotMatch(blankStop.line.hint, /Last lines of output/u);

  // Counterpart 1: exit 0 with no reports keeps no_results / No report at / cures.noReport.
  const exitZero = await commandWorld(
    t,
    plan({ exit: 0, print: 'nothing failed\n' }),
    own,
  ).verify();
  assert.equal(exitZero.line.reason, 'no_results');
  assert.deepEqual(exitZero.line.commands[0].problems, ['No report at "target/*.xml".']);
  assert.equal(exitZero.line.commands[0].outputTail, undefined);
  assert.equal(exitZero.line.hint, cures.noReport);

  // Counterpart 2: a real failing test report keeps redTestOfCommand without echoing output in JSON.
  const redTest = await commandWorld(
    t,
    plan({ exit: 1, print: 'trace line\n', write: { 'target/a.xml': FAILED } }),
    own,
  ).verify();
  assert.equal(redTest.line.reason, 'red_evidence');
  assert.equal(redTest.line.commands[0].outputTail, undefined);
  assert.equal(redTest.line.hint, cures.redTestOfCommand);
  assert.ok(!JSON.stringify(redTest.line).includes('trace line'));

  // Counterpart 3: exit 127 keeps missingCommandTool instead of hiding missing executable.
  const missingTool = await commandWorld(
    t,
    plan({ exit: 127, complain: 'sh: 1: mvn: not found\n' }),
    own,
  ).verify();
  assert.equal(missingTool.line.reason, 'red_evidence');
  assert.equal(missingTool.line.hint, cures.missingCommandTool(true));

  // Overlong (> 8192 byte) single line with an authenticated URL and no trailing newline:
  // the cut fragment must be discarded so the password never leaks into outputTail or hint.
  const authUrl = (user: string, pass: string, path: string) =>
    ['https:', '//', user, ':', pass, '@', 'example.invalid/', path].join('');
  const urlPassword = ['super', 'secret', 'pass', '9876'].join('-');
  const overlongUrlLine = authUrl('alice', `${'p'.repeat(1000)}${urlPassword}`, 'a'.repeat(7500));
  const overlong = await commandWorld(t, plan({ exit: 1, print: overlongUrlLine }), own).verify();
  assert.equal(overlong.exit, EXIT.domainBlocked);
  assert.equal(overlong.line.reason, 'red_evidence');
  assert.equal(overlong.line.commands[0].outputTail, undefined);
  assert.ok(!JSON.stringify(overlong.line).includes(urlPassword));
  assert.match(
    overlong.line.hint,
    /^The build stopped before the tests ran\. The end of the file under "output" shows what it printed\./u,
  );
});

test('V1.239 (1): tailLines discards incomplete overlong fragments so split authenticated URLs cannot leak passwords', () => {
  const authUrl = (user: string, pass: string, path: string) =>
    ['https:', '//', user, ':', pass, '@', 'example.invalid/', path].join('');
  const secretPass = ['split', 'url', 'secret', '4321'].join('-');
  // Scheme/user sit before the 8192-byte cut while the password sits inside the retained tail.
  const noNewline = Buffer.from(
    authUrl('alice', `${'p'.repeat(1000)}${secretPass}`, 'z'.repeat(7500)),
    'utf8',
  );
  assert.ok(noNewline.length > 8192);
  assert.deepEqual(tailLines(noNewline), []);

  // Same overlong line followed by a real short line: incomplete fragment is dropped, complete line kept.
  const followedByShort = Buffer.concat([noNewline, Buffer.from('\n[ERROR] clean tail\n', 'utf8')]);
  const kept = tailLines(followedByShort);
  assert.deepEqual(kept, ['[ERROR] clean tail']);
  assert.ok(!kept.join('\n').includes(secretPass));

  // Valid counterpart: a complete authenticated URL within the 8192-byte window is redacted to [withheld].
  const completeUrl = Buffer.from(
    `${authUrl('alice', secretPass, 'repo.git')}\n[ERROR] done\n`,
    'utf8',
  );
  assert.deepEqual(tailLines(completeUrl), ['[withheld]', '[ERROR] done']);
});

test('V1.239 (2): Kotlin reversed <sourceSet>/src layout says Temrax could not match this source layout, each folder once', async (t) => {
  // Exact Kotlin/kotlinx.collections.immutable shape from V1.236 layout check.
  const files: Record<string, string> = {
    'settings.gradle.kts': 'rootProject.name = "kotlinx-collections-immutable"\ninclude(":core")\n',
    'build.gradle.kts': 'plugins { kotlin("multiplatform") version "2.1.0" apply false }\n',
    'core/build.gradle.kts':
      'plugins { kotlin("multiplatform") }\nkotlin { jvm(); js(); wasmJs() }\n',
    'benchmarks/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
    'benchmarks/runner/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
    'core/commonTest/src/contract/list/ImmutableListTest.kt': '@Test fun ok() {}',
    'core/commonTest/src/contract/map/ImmutableMapTest.kt': '@Test fun ok() {}',
    'core/commonTest/src/contract/set/ImmutableSetTest.kt': '@Test fun ok() {}',
    'core/commonTest/src/implementations/list/BufferIteratorTest.kt': '@Test fun ok() {}',
    'core/commonTest/src/stress/list/PersistentListBuilderTest.kt': '@Test fun ok() {}',
    'core/jsTest/src/JsListTest.kt': '@Test fun ok() {}',
    'core/jvmTest/src/contract/list/GuavaImmutableListTest.kt': '@Test fun ok() {}',
    'core/jvmTest/src/contract/map/GuavaImmutableMapTest.kt': '@Test fun ok() {}',
    'core/nativeTest/src/NativeListTest.kt': '@Test fun ok() {}',
    'core/wasmTest/src/WasmListTest.kt': '@Test fun ok() {}',
  };
  const { folder, host, lines } = repoWith(t, 'kotlinx-immutable', files);
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported', JSON.stringify(answer));
  assert.equal(git(folder, ['status', '--porcelain']), '');
  assert.equal(existsSync(join(folder, 'temrax.config.json')), false);

  const expectedFolders = [
    'core/commonTest',
    'core/jsTest',
    'core/jvmTest',
    'core/nativeTest',
    'core/wasmTest',
  ];
  assert.ok(
    answer.message.startsWith(
      `Temrax could not match this source layout (${expectedFolders.map((name) => `"${name}"`).join(', ')}) to a Gradle test task.`,
    ),
    answer.message,
  );
  for (const name of expectedFolders) {
    assert.equal(answer.message.split(name).length - 1, 1, `folder repeated: ${name}`);
  }
  assert.match(answer.message, /--test-command.*--test-reports/u);
  assert.doesNotMatch(
    answer.message,
    /If the build skips tests|\ballTests\b|\btestDebugUnitTest\b|ImmutableListTest|--test-command\s+"/u,
  );
});

test('V1.239 (2): reversed KMP detection handles convention plugins, root layout, mixed modules, and standard twins', async (t) => {
  // Convention plugin (no literal kotlin("multiplatform")) with reversed layout.
  const convention = repoWith(t, 'kmp-convention-reversed', {
    'settings.gradle.kts': 'include(":core")\n',
    'build.gradle.kts': '',
    'core/build.gradle.kts': 'plugins { id("example.kmp") }\n',
    'core/commonTest/src/a/FirstTest.kt': '@Test fun a() {}',
    'core/commonTest/src/b/SecondTest.kt': '@Test fun b() {}',
    'core/jvmTest/src/JvmTest.kt': '@Test fun c() {}',
  });
  assert.equal(
    await run(['init', '--repository', convention.folder], convention.host),
    EXIT.refused,
  );
  const convAnswer = JSON.parse(convention.lines.at(-1)!);
  assert.equal(convAnswer.refusal, 'stack_unsupported');
  assert.ok(
    convAnswer.message.startsWith(
      'Temrax could not match this source layout ("core/commonTest", "core/jvmTest") to a Gradle test task.',
    ),
    convAnswer.message,
  );

  // Root-level reversed layout (no parent module folder).
  const rootReversed = repoWith(t, 'kmp-root-reversed', {
    'settings.gradle.kts': 'rootProject.name = "root-kmp"\n',
    'build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm() }\n',
    'commonTest/src/RootTest.kt': '@Test fun a() {}',
    'jvmTest/src/RootJvmTest.kt': '@Test fun b() {}',
  });
  assert.equal(
    await run(['init', '--repository', rootReversed.folder], rootReversed.host),
    EXIT.refused,
  );
  const rootAnswer = JSON.parse(rootReversed.lines.at(-1)!);
  assert.equal(rootAnswer.refusal, 'stack_unsupported');
  assert.ok(
    rootAnswer.message.startsWith(
      'Temrax could not match this source layout ("commonTest", "jvmTest") to a Gradle test task.',
    ),
    rootAnswer.message,
  );

  // Valid twin 1: standard src/commonTest/kotlin layout configures jvmTest normally.
  const standard = repoWith(t, 'kmp-standard', {
    'settings.gradle.kts': 'include(":core")\n',
    'build.gradle.kts': 'plugins { kotlin("multiplatform") version "2.1.0" apply false }\n',
    'core/build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm() }\n',
    'core/src/commonTest/kotlin/ImmutableListTest.kt': '@Test fun ok() {}',
    'core/src/jvmTest/kotlin/GuavaTest.kt': '@Test fun ok() {}',
  });
  assert.equal(await run(['init', '--repository', standard.folder], standard.host), EXIT.passed);
  const stdAnswer = JSON.parse(standard.lines.at(-1)!);
  assert.equal(stdAnswer.commands[0].name, 'gradle');
  assert.ok(stdAnswer.commands[0].args.includes('jvmTest'));

  // Valid twin 2: standalone Gradle subproject named `jvmTest` with its own build.gradle.kts and src/test/.
  const subproject = repoWith(t, 'gradle-subproject-named-jvmtest', {
    'settings.gradle.kts': 'include(":jvmTest")\n',
    'build.gradle.kts': '',
    'jvmTest/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
    'jvmTest/src/test/kotlin/SubTest.kt': '@Test fun ok() {}',
  });
  assert.equal(
    await run(['init', '--repository', subproject.folder], subproject.host),
    EXIT.passed,
  );

  // Mixed twin: one standard KMP module + one reversed sibling folder configures the standard one and lists reversed once in notRun.
  const mixed = repoWith(t, 'kmp-mixed', {
    'settings.gradle.kts': 'include(":app", ":legacy")\n',
    'build.gradle.kts': 'plugins { kotlin("multiplatform") version "2.1.0" apply false }\n',
    'app/build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm() }\n',
    'app/src/commonTest/kotlin/AppTest.kt': '@Test fun ok() {}',
    'legacy/build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm() }\n',
    'legacy/commonTest/src/a/FirstTest.kt': '@Test fun a() {}',
    'legacy/commonTest/src/b/SecondTest.kt': '@Test fun b() {}',
  });
  assert.equal(await run(['init', '--repository', mixed.folder], mixed.host), EXIT.passed);

  // Plain JVM Gradle twin with check.dependsOn(integrationTest) + a reversed sibling folder:
  // must stay on plain JVM `check` (never reroute into Android/KMP `:app:test`) and list the reversed folder in notRun.
  const plainJvm = repoWith(t, 'plain-jvm-gradle-with-reversed-sibling', {
    'settings.gradle.kts': 'include(":app")\n',
    'build.gradle.kts': '',
    'app/build.gradle.kts':
      'plugins { java }\ntasks.register<Test>("integrationTest")\ntasks.named("check") { dependsOn("integrationTest") }\n',
    'app/src/test/java/AppTest.java': 'class AppTest {}',
    'app/src/integrationTest/java/AppIT.java': 'class AppIT {}',
    'extra/jvmTest/src/ExtraTest.kt': '@Test fun extra() {}',
  });
  assert.equal(await run(['init', '--repository', plainJvm.folder], plainJvm.host), EXIT.passed);
  const plainJvmAnswer = JSON.parse(plainJvm.lines.at(-1)!);
  assert.equal(plainJvmAnswer.commands[0].name, 'gradle');
  assert.ok(
    plainJvmAnswer.commands[0].args.includes('check'),
    JSON.stringify(plainJvmAnswer.commands),
  );
  assert.ok(
    !plainJvmAnswer.commands[0].args.includes(':app:test'),
    JSON.stringify(plainJvmAnswer.commands),
  );
  const plainReversed = (plainJvmAnswer.notRun ?? []).filter(
    (entry: { folder: string }) => entry.folder === 'extra/jvmTest',
  );
  assert.equal(plainReversed.length, 1, JSON.stringify(plainJvmAnswer.notRun));

  // Named KMP JVM target (`jvm("desktop")`) with reversed `desktopTest/src/` layout -> stack_unsupported with first sentence.
  const namedDesktop = repoWith(t, 'kmp-named-desktop-reversed', {
    'settings.gradle.kts': 'include(":core")\n',
    'build.gradle.kts': 'plugins { kotlin("multiplatform") version "2.1.0" apply false }\n',
    'core/build.gradle.kts': 'plugins { kotlin("multiplatform") }\nkotlin { jvm("desktop") }\n',
    'core/desktopTest/src/DesktopTest.kt': '@Test fun ok() {}',
  });
  assert.equal(
    await run(['init', '--repository', namedDesktop.folder], namedDesktop.host),
    EXIT.refused,
  );
  const desktopAnswer = JSON.parse(namedDesktop.lines.at(-1)!);
  assert.equal(desktopAnswer.refusal, 'stack_unsupported', JSON.stringify(desktopAnswer));
  assert.ok(
    desktopAnswer.message.startsWith(
      'Temrax could not match this source layout ("core/desktopTest") to a Gradle test task.',
    ),
    desktopAnswer.message,
  );

  // Android module with reversed `testDebug/src/` layout -> stack_unsupported with first sentence.
  const androidReversed = repoWith(t, 'android-testdebug-reversed', {
    'settings.gradle.kts': 'include(":app")\n',
    'build.gradle.kts': '',
    'app/build.gradle.kts': 'plugins { id("com.android.application") }\n',
    'app/testDebug/src/DebugUnitTest.kt': '@Test fun ok() {}',
  });
  assert.equal(
    await run(['init', '--repository', androidReversed.folder], androidReversed.host),
    EXIT.refused,
  );
  const androidAnswer = JSON.parse(androidReversed.lines.at(-1)!);
  assert.equal(androidAnswer.refusal, 'stack_unsupported', JSON.stringify(androidAnswer));
  assert.ok(
    androidAnswer.message.startsWith(
      'Temrax could not match this source layout ("app/testDebug") to a Gradle test task.',
    ),
    androidAnswer.message,
  );
  const mixedAnswer = JSON.parse(mixed.lines.at(-1)!);
  assert.deepEqual(
    mixedAnswer.notRun?.filter((entry: { folder: string }) =>
      entry.folder.startsWith('legacy/commonTest'),
    ),
    [
      {
        technology: 'Java or Kotlin',
        folder: 'legacy/commonTest',
        file: 'legacy/build.gradle.kts',
        reason: 'uses a source layout that Temrax could not match to a Gradle test task',
      },
    ],
  );
});

test('V1.239 (3): deliver with a local bare origin says this target is not supported in this version and nothing was changed', async (t) => {
  // Restore cwd before makeHost's removeAll(root) hook runs (node:test runs t.after hooks FIFO).
  const savedCwd = process.cwd();
  t.after(() => process.chdir(savedCwd));
  const { root, host, lines } = makeHost(t);
  const bare = join(root, 'secret-upstream-bare.git');
  const work = join(root, 'checkout');
  mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '--quiet', '--initial-branch', 'main']);

  // Seed upstream bare main, clone locally, run `temrax init`, push main, and branch with a change.
  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  git(seed, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(seed, {
    'package.json': JSON.stringify({
      name: 'local-bare-sample',
      scripts: { test: 'node --test "test/**/*.test.js"' },
    }),
    'test/a.test.js': 'import test from "node:test"; test("ok", () => {});\n',
  });
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '--quiet', 'origin', 'main']);

  git(root, ['clone', '--quiet', bare, work]);
  git(work, ['config', 'user.name', 'Test User']);
  git(work, ['config', 'user.email', 'test@example.invalid']);

  process.chdir(work);

  const initExit = await run(['init'], host);
  assert.equal(initExit, EXIT.passed, lines.at(-1));
  const initAnswer = JSON.parse(lines.at(-1)!);
  assert.match(initAnswer.note, /Single-user deliver requires an HTTPS or SSH origin/u);

  git(work, ['add', '.']);
  git(work, ['commit', '--quiet', '--message', 'Setup temrax']);
  git(work, ['push', '--quiet', 'origin', 'main']);
  const bareMainBefore = git(bare, ['rev-parse', 'refs/heads/main']).trim();

  git(work, ['switch', '--quiet', '--create', 'topic']);
  commitAll(
    work,
    { 'test/b.test.js': 'import test from "node:test"; test("b", () => {});\n' },
    'Add second test',
  );
  git(work, ['push', '--quiet', 'origin', 'topic']);
  const bareTopicBefore = git(bare, ['rev-parse', 'refs/heads/topic']).trim();

  const targets = [
    ['absolute path', bare],
    ['relative path', '../secret-upstream-bare.git'],
    ['plain relative path', 'secret-upstream-bare.git'],
    ['Windows drive path', 'C:\\secret-upstream-bare\\repo.git'],
    ['file URL', pathToFileURL(bare).href],
  ] as const;

  for (const [label, remoteUrl] of targets) {
    git(work, ['remote', 'set-url', 'origin', remoteUrl]);
    const deliverExit = await run(['deliver'], host);
    assert.equal(deliverExit, EXIT.refused, label);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.command, 'deliver', label);
    assert.equal(answer.refusal, 'checkout_refused', label);
    assert.match(answer.message, /not supported in this version/u, label);
    assert.match(answer.message, /HTTPS or SSH only/u, label);
    assert.match(answer.message, /Nothing was changed\./u, label);
    assert.ok(!answer.message.includes('secret-upstream-bare'), label);
    assert.ok(!answer.message.includes(root), label);
    assert.equal(git(bare, ['rev-parse', 'refs/heads/main']).trim(), bareMainBefore, label);
    assert.equal(git(bare, ['rev-parse', 'refs/heads/topic']).trim(), bareTopicBefore, label);
  }

  // Priority twin 1: untrusted local Git configuration still refuses with gitSettings even with a local bare origin.
  git(work, ['remote', 'set-url', 'origin', bare]);
  git(work, ['config', '--local', 'core.sshCommand', 'false']);
  await assert.rejects(
    deliver([], host),
    (error: unknown) =>
      ((error as { code?: string }).code === 'checkout_refused' &&
        /core\.sshcommand/iu.test((error as Error).message)) ||
      (error as { code?: string }).code === 'missing_gh',
  );
  await assert.rejects(project(host, work, gitPath()), {
    code: 'checkout_refused',
    message: /core\.sshcommand/iu,
  });
  git(work, ['config', '--local', '--unset-all', 'core.sshCommand']);

  // Priority twin 2: running from a subfolder does not trigger the local-origin refusal.
  const sub = join(work, 'test');
  process.chdir(sub);
  await assert.rejects(
    deliver([], host),
    (error: unknown) =>
      ((error as { code?: string }).code === 'checkout_refused' &&
        /subfolder/u.test((error as Error).message)) ||
      (error as { code?: string }).code === 'missing_gh',
  );
  await assert.rejects(project(host, sub, gitPath()), {
    code: 'checkout_refused',
    message: /subfolder/u,
  });
  process.chdir(work);

  // Counterpart twin: remote SCP-style non-GitHub origin takes the git-host delivery branch (not local-origin refusal).
  git(work, ['remote', 'set-url', 'origin', 'git@acme-host:org/repo.git']);
  let remoteQueries = 0;
  const scpHost = {
    ...host,
    gitPush: () => ({
      run: async ({ args }: { readonly args: readonly string[] }) => {
        remoteQueries += 1;
        if (args.includes('ls-remote') && args.includes('--symref')) {
          return {
            exit: 0,
            stdout: `ref: refs/heads/main\tHEAD\n${bareMainBefore}\tHEAD\n`,
            stderr: '',
          };
        }
        if (args.includes('ls-remote')) {
          return {
            exit: 0,
            stdout: `${bareMainBefore}\trefs/heads/main\n`,
            stderr: '',
          };
        }
        assert.fail(`unexpected gitPush args: ${args.join(' ')}`);
      },
    }),
  };
  const scpExit = await run(['deliver'], scpHost);
  assert.equal(scpExit, EXIT.refused);
  const scpAnswer = JSON.parse(lines.at(-1)!);
  assert.equal(scpAnswer.refusal, 'branch_unpushed');
  assert.ok(remoteQueries > 0);
  assert.match(scpAnswer.message, /git push -u origin topic/u);
  assert.doesNotMatch(scpAnswer.message, /not supported in this version/u);
  assert.ok(!scpAnswer.message.includes('acme-host'));
  await assert.rejects(project(host, work, gitPath()), {
    code: 'checkout_refused',
    message: /not a GitHub repository.*temrax verify run/u,
  });
});
