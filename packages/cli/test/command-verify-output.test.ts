// Kept command output, stdout reports, failed case lists and no-change runs for `temrax verify run`.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { shown } from '../src/commands/answer.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  holding,
  PASSED,
  suite,
  type ToolPlan,
  writeFiles,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const own = configuration([command()]);
/** A red answer after a command ran: its own text, then what may still be running. */
const thenLeft = (hint: string) =>
  `${hint} Containers or background services that the tests started may still be running; Temrax does not end them.`;

test('a red command names its first twenty failed cases in the order of the report', async (t) => {
  const names = Array.from({ length: 21 }, (_, at) => `case ${40 - at}`);
  const cases = names.map((name) => `<testcase name="${name}"><failure/></testcase>`).join('');
  const { line } = await commandWorld(
    t,
    plan({ write: { 'target/a.xml': suite(cases) } }),
    own,
  ).verify();
  const [{ failed, reports }] = line.commands;
  assert.deepEqual([failed, reports.length], [names.slice(0, 20), 1]);
  assert.deepEqual(shown(names.slice(0, 20)), names.slice(0, 20));
});

test('a run without a change against the base says so and starts nothing', async (t) => {
  const witness = join(makeHost(t).root, 'runs');
  const world = commandWorld(t, plan({ write: { 'target/a.xml': PASSED }, witness }), own);
  git(world.repository, ['checkout', '--quiet', world.base]);
  const state = join(world.home, '.temrax', 'state');
  const greenRecords = () => (existsSync(state) ? holding(state, '"kind":"green-record"') : []);
  const refused = async () => {
    const execution = () => assert.fail('nothing may start');
    const { exit, line } = await world.verify({}, { execution });
    assert.equal(exit, EXIT.domainBlocked);
    assert.deepEqual(
      [line.outcome, line.reason, line.detail],
      ['blocked', 'no_change', { hint: cures.noChange }],
    );
    assert.equal(line.green ?? null, null);
    assert.equal(existsSync(witness), false);
    assert.deepEqual(greenRecords(), []);
  };
  await refused();
  // An empty commit is another commit with the same files.
  git(world.repository, ['commit', '--allow-empty', '--quiet', '--message', 'nothing']);
  await refused();
  git(world.repository, ['checkout', '--quiet', world.head]);
  const changed = await world.verify();
  assert.equal(changed.exit, EXIT.passed, JSON.stringify(changed.line));
  assert.equal(existsSync(witness), true);
  assert.ok(greenRecords().length > 0);
});

test('only a command that did not pass leaves its output, in one private file', async (t) => {
  const PRINTED = 'Sum.java:3: error: incompatible types\n';
  const COMPLAINT = 'The build has failed.\n';
  const run = async (tool: ToolPlan) => {
    const world = commandWorld(t, plan({ print: PRINTED, complain: COMPLAINT, ...tool }), own);
    const { exit, line } = await world.verify();
    const { output } = line.commands[0];
    const state = join(world.home, '.temrax', 'state');
    // Nothing else of the private state holds it, neither a record nor a journal.
    const compileError = tool.exit !== undefined && tool.exit !== 0 && tool.write === undefined;
    for (const text of [PRINTED, COMPLAINT]) {
      assert.deepEqual(holding(state, text), output === undefined ? [] : [output]);
      // Only the explicitly reported compiler tail (in problems and build-stop hint) may repeat these lines.
      const visible = JSON.stringify(line);
      const elsewhere = compileError
        ? JSON.stringify({
            ...line,
            hint: undefined,
            commands: line.commands.map((entry: Record<string, unknown>) => ({
              ...entry,
              problems: [],
            })),
          })
        : visible;
      assert.ok(!elsewhere.includes(text.trim()));
    }
    if (compileError) {
      assert.deepEqual(line.commands[0].problems, [
        `The command ended with exit code ${tool.exit} before writing any test report.`,
        (PRINTED + COMPLAINT).trim(),
      ]);
    }
    // A command that did not pass leaves nothing in the checkout, not even something ignored.
    const ignored = output === undefined ? '--ignored=no' : '--ignored';
    assert.equal(git(world.repository, ['status', '--porcelain', ignored]), '');
    assert.deepEqual(holding(world.repository, COMPLAINT.trim()), [
      join(world.repository, 'plan.json'),
    ]);
    return { exit, line, output, state };
  };
  const [build, silent, green] = await Promise.all([
    run({ exit: 1 }),
    run({}),
    run({ write: { 'target/a.xml': PASSED } }),
  ]);
  assert.deepEqual(
    [build.exit, build.line.reason],
    [EXIT.domainBlocked, 'red_evidence'],
    JSON.stringify(build.line),
  );
  assert.match(build.line.hint, /^The build stopped before the tests ran\./u);
  assert.ok(build.line.hint.includes(PRINTED.trim()));
  assert.ok(build.line.hint.includes(COMPLAINT.trim()));
  assert.match(build.line.hint, /The saved output stands in the file under "output"\./u);
  assert.deepEqual(
    [silent.exit, silent.line.reason],
    [EXIT.domainBlocked, 'no_results'],
    JSON.stringify(silent.line),
  );
  assert.equal(silent.line.hint, thenLeft(cures.noReport));
  for (const { line, output, state } of [build, silent] as const) {
    assert.equal(output, join(dirname(line.resultFile), 'output-tests.log'));
    assert.equal(readFileSync(output, 'utf8'), PRINTED + COMPLAINT);
    // Windows has no such mode. There the private folder above it keeps others out.
    if (process.platform !== 'win32') assert.equal(statSync(output).mode & 0o777, 0o600);
    assert.ok(isAbsolute(output) && !relative(state, output).startsWith('..'));
  }
  assert.equal(green.line.outcome, 'passed', JSON.stringify(green.line));
  assert.equal(green.line.hint, undefined);
  assert.equal(green.output, undefined);
});

test('a command that is stopped leaves what it had printed until then', async (t) => {
  const witness = join(makeHost(t).root, 'runs');
  const tool = { print: 'Compiling\n', complain: 'still waiting\n', witness, hang: true };
  const world = commandWorld(t, plan(tool), own);
  // Somebody ends the verification while the command works. This process itself gets no signal.
  const before = process.listeners('SIGTERM');
  const running = world.verify();
  for (const end = Date.now() + 60_000; !existsSync(witness); await delay(20))
    assert.ok(Date.now() < end, 'the command did not begin');
  for (const listener of process.listeners('SIGTERM'))
    if (!before.includes(listener)) listener('SIGTERM');
  const { exit, line } = await running;
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.outcome, 'blocked', JSON.stringify(line));
  // More time would be no cure, but the person still learns what ended and where its output lies.
  assert.deepEqual(
    [line.reason, line.hint],
    [
      'interrupted',
      'The test command ended before its result could be read; the file under "output" holds what it printed. Containers or background services that the tests started may still be running; Temrax does not end them.',
    ],
  );
  const [{ output, ...answer }] = line.commands;
  assert.deepEqual([answer.exit, answer.problems], [null, ['The command did not finish.']]);
  assert.equal(readFileSync(output, 'utf8'), 'Compiling\nstill waiting\n');
  assert.equal(output, join(dirname(line.resultFile), 'output-tests.log'));
  const state = join(world.home, '.temrax', 'state');
  assert.ok(isAbsolute(output) && !relative(state, output).startsWith('..'), output);
  assert.equal(git(world.repository, ['status', '--porcelain', '--ignored']), '');
  const asked = join(world.repository, 'plan.json');
  assert.deepEqual(holding(world.repository, 'still waiting'), [asked]);
});

test('a command interrupted on its retry names the first attempt failure and output file in hint', async (t) => {
  const hostRoot = makeHost(t).root;
  const witness = join(hostRoot, 'retry-runs');
  const until = join(hostRoot, 'attempt-1-done');
  const tool = {
    first: { until, write: { 'target/a.xml': FAILED }, exit: 1 },
    print: 'Retrying\n',
    witness,
    hang: true,
  };
  const world = commandWorld(t, plan(tool), own);
  const before = process.listeners('SIGTERM');
  const running = world.verify();
  for (const end = Date.now() + 60_000; !existsSync(witness); await delay(20))
    assert.ok(Date.now() < end, 'the retry attempt did not begin');
  for (const listener of process.listeners('SIGTERM'))
    if (!before.includes(listener)) listener('SIGTERM');
  const { exit, line } = await running;
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.outcome, 'blocked', JSON.stringify(line));
  assert.equal(line.reason, 'interrupted');
  assert.equal(
    line.hint,
    'The test command ended before its result could be read after "keeps" failed on the first attempt; the file under "output" holds what it printed. Containers or background services that the tests started may still be running; Temrax does not end them.',
  );
  const [{ output }] = line.commands;
  assert.equal(readFileSync(output, 'utf8'), 'Retrying\n');
});

test('a red report on standard output is kept as it was written, and the log has it with the rest', async (t) => {
  const stdout = configuration([command({ reports: 'stdout' })]);
  const tool = { print: FAILED, complain: 'a warning\n', exit: 1 };
  const { exit, line } = await commandWorld(t, plan(tool), stdout).verify();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.reason, 'red_evidence', JSON.stringify(line));
  const [{ failed, output, reports }] = line.commands;
  assert.deepEqual(failed, ['keeps']);
  assert.equal(readFileSync(output, 'utf8'), `${FAILED}a warning\n`);
  assert.deepEqual(
    reports.map((file: string) => readFileSync(file, 'utf8')),
    [FAILED],
  );
});

test('Gradle report guard blocks overwritten or disabled XMLs and passes a split pair on the same layout', async (t) => {
  const gitignore = { '.gitignore': 'build/\ntarget/\n.temrax/\n' };
  const gradleReports = [
    { files: '{module}/build/test-results/test/TEST-*.xml' },
    { files: '{module}/build/test-results/*/TEST-*.xml', optional: true },
  ];
  const combinedConfig = configuration([command({ name: 'gradle', reports: gradleReports })]);

  // 1. Combined run with exit 0 (silent partial green): blocked as no_results.
  const silentPartialGreen = await commandWorld(
    t,
    {
      ...gitignore,
      ...plan({
        exit: 0,
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
          'build/test-results/test/TEST-Tck.xml': PASSED,
        },
      }),
    },
    combinedConfig,
  ).verify();
  assert.equal(silentPartialGreen.exit, EXIT.domainBlocked);
  assert.equal(silentPartialGreen.line.outcome, 'blocked');
  assert.equal(silentPartialGreen.line.reason, 'no_results');
  assert.equal(silentPartialGreen.line.green, null);
  assert.equal(silentPartialGreen.line.hint, thenLeft(cures.noReport));
  assert.match(
    silentPartialGreen.line.commands[0].problems[0],
    /Gradle ran 2 test tasks \(test, testNG\).*only 1 folder \(test\)/u,
  );

  // 2. Combined run with exit 1 (failing test wiped by second task): red, partial count withheld, honest cure.
  const overwrittenRed = await commandWorld(
    t,
    {
      ...gitignore,
      ...plan({
        exit: 1,
        print: '> Task :test FAILED\n> Task :testNG\n',
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
          'build/test-results/test/TEST-Tck.xml': PASSED,
        },
      }),
    },
    combinedConfig,
  ).verify();
  assert.equal(overwrittenRed.exit, EXIT.domainBlocked);
  assert.equal(overwrittenRed.line.outcome, 'failed');
  assert.equal(overwrittenRed.line.reason, 'red_evidence');
  assert.equal(overwrittenRed.line.green, null);
  assert.equal(overwrittenRed.line.obligations[0].cases, null);
  assert.equal(overwrittenRed.line.hint, thenLeft(cures.redMissingReports));
  assert.match(
    overwrittenRed.line.commands[0].problems[0],
    /Gradle ran 2 test tasks \(test, testNG\).*only 1 folder \(test\)/u,
  );

  // 2b. G9 Case 2: non-zero disabled XML without output uses silentMissingReports (not silentCommand).
  const silentDisabledRed = await commandWorld(
    t,
    {
      ...gitignore,
      ...plan({
        exit: 1,
        write: { 'build/test-results/test/binary/results-generic.bin': 'test' },
      }),
    },
    combinedConfig,
  ).verify();
  assert.equal(silentDisabledRed.exit, EXIT.domainBlocked);
  assert.equal(silentDisabledRed.line.outcome, 'failed');
  assert.equal(silentDisabledRed.line.reason, 'red_evidence');
  assert.equal(silentDisabledRed.line.commands[0].output, undefined);
  assert.equal(silentDisabledRed.line.hint, thenLeft(cures.silentMissingReports));
  assert.equal(
    silentDisabledRed.line.commands[0].problems[0],
    'The command ended with exit code 1 before writing any test report.',
  );
  assert.match(
    silentDisabledRed.line.commands[0].problems[1],
    /Gradle task "test" wrote binary test results, but no XML report was found/u,
  );

  // 2c. G9 Case 4: non-zero overwrite with a surviving failed test keeps redTestOfCommand and records problems.
  const failedWithOverwrite = await commandWorld(
    t,
    {
      ...gitignore,
      ...plan({
        exit: 1,
        print: '> Task :test FAILED\n',
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
          'build/test-results/test/TEST-Fail.xml': FAILED,
        },
      }),
    },
    combinedConfig,
  ).verify();
  assert.equal(failedWithOverwrite.exit, EXIT.domainBlocked);
  assert.equal(failedWithOverwrite.line.outcome, 'failed');
  assert.equal(failedWithOverwrite.line.reason, 'red_evidence');
  assert.deepEqual(failedWithOverwrite.line.commands[0].failed, ['keeps']);
  assert.equal(failedWithOverwrite.line.hint, thenLeft(cures.redTestOfCommand));
  assert.match(
    failedWithOverwrite.line.commands[0].problems[0],
    /Gradle ran 2 test tasks \(test, testNG\).*only 1 folder \(test\)/u,
  );

  // 3. Split pair on the same unmodified layout (command 1 runs :test, command 2 runs :testNG writing XML to test/).
  const splitConfig = configuration([
    command({
      name: 'gradle',
      args: ['tool.mjs', 'plan-1.json', '{reports}'],
      reports: gradleReports,
    }),
    command({
      name: 'gradle-testng',
      args: ['tool.mjs', 'plan-2.json', '{reports}'],
      reports: [{ files: '{module}/build/test-results/test/TEST-*.xml' }],
    }),
  ]);
  const unitPassXml = suite(
    '<testcase classname="Unit" name="a"/><testcase classname="Unit" name="b"/><testcase classname="Unit" name="c"><skipped/></testcase>',
  );
  const unitFailXml = suite(
    '<testcase classname="Unit" name="a"/><testcase classname="CheckAnonClassForLambdaTest" name="checkAndUpdateLicenses"><failure message="license mismatch"/></testcase><testcase classname="Unit" name="c"><skipped/></testcase>',
  );
  const tckXml = suite(
    '<testcase classname="Tck" name="x"/><testcase classname="Tck" name="y"/><testcase classname="Tck" name="z"/><testcase classname="Tck" name="w"><skipped/></testcase>',
  );

  // 3a. Passing split pair preserves command 1's cases across command 2 and counts both complete sets (3 + 4 = 7).
  const splitGreen = await commandWorld(
    t,
    {
      ...gitignore,
      'plan-1.json': JSON.stringify({
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/test/TEST-Unit.xml': unitPassXml,
        },
      }),
      'plan-2.json': JSON.stringify({
        write: {
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
          'build/test-results/test/TEST-Tck.xml': tckXml,
        },
      }),
    },
    splitConfig,
  ).verify();
  assert.equal(splitGreen.exit, EXIT.passed, JSON.stringify(splitGreen.line));
  assert.equal(splitGreen.line.outcome, 'passed');
  const greenCases = splitGreen.line.obligations
    .map(
      (entry: { cases: { total: number; passed: number; failed: number; skipped: number } }) =>
        entry.cases,
    )
    .sort((a: { total: number }, b: { total: number }) => a.total - b.total);
  assert.deepEqual(greenCases, [
    { total: 3, passed: 2, failed: 0, skipped: 1 },
    { total: 4, passed: 3, failed: 0, skipped: 1 },
  ]);
  assert.deepEqual(
    splitGreen.line.commands.map((entry: { problems: string[] }) => entry.problems),
    [[], []],
  );

  // 3b. Red split pair keeps command 1's named failure and still counts command 2's full set.
  const splitRed = await commandWorld(
    t,
    {
      ...gitignore,
      'plan-1.json': JSON.stringify({
        exit: 1,
        print: '> Task :test FAILED\n',
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/test/TEST-Unit.xml': unitFailXml,
        },
      }),
      'plan-2.json': JSON.stringify({
        write: {
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
          'build/test-results/test/TEST-Tck.xml': tckXml,
        },
      }),
    },
    splitConfig,
  ).verify();
  assert.equal(splitRed.exit, EXIT.domainBlocked);
  assert.equal(splitRed.line.outcome, 'failed');
  assert.equal(splitRed.line.reason, 'red_evidence');
  assert.deepEqual(splitRed.line.commands[0].failed, [
    'CheckAnonClassForLambdaTest checkAndUpdateLicenses',
  ]);
  assert.deepEqual(splitRed.line.commands[0].problems, []);
  assert.deepEqual(splitRed.line.commands[1].problems, []);
  assert.deepEqual(
    splitRed.line.obligations
      .map(
        (entry: { cases: { total: number; passed: number; failed: number; skipped: number } }) =>
          entry.cases,
      )
      .sort((a: { total: number }, b: { total: number }) => a.total - b.total),
    [
      { total: 3, passed: 1, failed: 1, skipped: 1 },
      { total: 4, passed: 3, failed: 0, skipped: 1 },
    ],
  );

  // 3c. Split pair where command 2 has XML disabled is blocked (splitting cannot manufacture reports).
  const splitDisabled = await commandWorld(
    t,
    {
      ...gitignore,
      'plan-1.json': JSON.stringify({
        write: {
          'build/test-results/test/binary/results-generic.bin': 'test',
          'build/test-results/test/TEST-Unit.xml': unitPassXml,
        },
      }),
      'plan-2.json': JSON.stringify({
        write: {
          'build/test-results/testNG/binary/results-generic.bin': 'testng',
        },
      }),
    },
    splitConfig,
  ).verify();
  assert.equal(splitDisabled.exit, EXIT.domainBlocked);
  assert.equal(splitDisabled.line.outcome, 'blocked');
  assert.equal(splitDisabled.line.reason, 'no_results');
  assert.match(
    splitDisabled.line.commands[1].problems[0],
    /Gradle task "testNG" wrote binary test results, but no XML report was found/u,
  );
});

const V1239_MAVEN_REPORTS = [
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

const V1239_APACHE_RAT_OUTPUT = [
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

test('V1.239 (1): build stopping before any test runs says so in hint and shows the last lines of its output', async (t) => {
  const mavenConfig = configuration([
    command({ name: 'maven', reports: [...V1239_MAVEN_REPORTS] }),
  ]);
  const world = commandWorld(
    t,
    {
      ...plan({ exit: 1, print: V1239_APACHE_RAT_OUTPUT }),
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
  assert.equal(
    cmd.problems[0],
    'The command ended with exit code 1 before writing any test report.',
  );
  assert.ok(
    cmd.problems[1]?.includes('org.apache.rat:apache-rat-plugin:0.18:check'),
    JSON.stringify(cmd),
  );
  assert.ok(cmd.problems[1]?.includes('Unexpected count for UNAPPROVED'), JSON.stringify(cmd));

  assert.match(line.hint, /^The build stopped before the tests ran\./u);
  assert.match(line.hint, /org\.apache\.rat:apache-rat-plugin:0\.18:check/u);
  assert.match(line.hint, /Unexpected count for UNAPPROVED/u);
  assert.match(line.hint, /"output"/u);
  assert.doesNotMatch(line.hint, /No report at|dependencies are not installed|does not compile/iu);

  // Full output is kept in the private output file and never written to verify-result.json, evidence or journal.
  const state = join(world.home, '.temrax', 'state');
  assert.deepEqual(holding(state, 'org.apache.rat:apache-rat-plugin:0.18:check'), [cmd.output]);
  assert.equal(readFileSync(cmd.output, 'utf8'), V1239_APACHE_RAT_OUTPUT);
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
});

test('V1.239 (1): build-stop hint sanitizes control chars, redacts secrets, bounds length, and handles silent or counterpart stops', async (t) => {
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
  assert.equal(
    noisyCmd.problems[0],
    'The command ended with exit code 2 before writing any test report.',
  );
  const tailText: string = noisyCmd.problems[1] ?? '';
  const tailRows = tailText.split('\n');
  assert.ok(tailText.length > 0 && tailText.length <= 1600, String(tailText.length));
  assert.ok(tailRows.length <= 20, String(tailRows.length));
  assert.ok(!tailRows.includes('early-line-1'));
  assert.ok(tailRows.includes('[withheld]'), tailText);
  assert.ok(tailRows.includes('[ERROR] final build stop line'), tailText);
  assert.ok(!JSON.stringify(noisy.line).includes(secretToken));
  assert.ok(!JSON.stringify(noisy.line).includes('\u001b'));
  assert.ok(!JSON.stringify(noisy.line).includes('\u0007'));
  assert.match(noisy.line.hint, /^The build stopped before the tests ran\./u);
  assert.match(noisy.line.hint, /\[ERROR\] final build stop line/u);

  // Silent build-stop twin: prints nothing, does not promise an "output" file.
  const silentStop = await commandWorld(t, plan({ exit: 1 }), own).verify();
  assert.equal(silentStop.line.reason, 'red_evidence');
  assert.deepEqual(silentStop.line.commands[0].problems, [
    'The command ended with exit code 1 before writing any test report.',
  ]);
  assert.equal(silentStop.line.commands[0].output, undefined);
  assert.match(
    silentStop.line.hint,
    /^The build stopped before the tests ran, and it printed nothing\./u,
  );
  assert.doesNotMatch(silentStop.line.hint, /"output"/u);

  // Whitespace-only build-stop twin: keeps the output file without an empty tail block.
  const blankStop = await commandWorld(t, plan({ exit: 1, print: '   \r\n\t\n' }), own).verify();
  assert.equal(blankStop.line.reason, 'red_evidence');
  assert.deepEqual(blankStop.line.commands[0].problems, [
    'The command ended with exit code 1 before writing any test report.',
  ]);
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
  assert.equal(exitZero.line.hint, thenLeft(cures.noReport));

  // Counterpart 2: a real failing test report keeps redTestOfCommand without echoing output in JSON.
  const redTest = await commandWorld(
    t,
    plan({ exit: 1, print: 'trace line\n', write: { 'target/a.xml': FAILED } }),
    own,
  ).verify();
  assert.equal(redTest.line.reason, 'red_evidence');
  assert.equal(redTest.line.hint, thenLeft(cures.redTestOfCommand));
  assert.ok(!JSON.stringify(redTest.line).includes('trace line'));

  // Counterpart 3: exit 127 keeps missingCommandTool instead of hiding missing executable.
  const missingTool = await commandWorld(
    t,
    plan({ exit: 127, complain: 'sh: 1: mvn: not found\n' }),
    own,
  ).verify();
  assert.equal(missingTool.line.reason, 'red_evidence');
  assert.equal(missingTool.line.hint, thenLeft(cures.missingCommandTool(true)));

  // Overlong (> 32 KiB) single line with an authenticated URL and no trailing newline:
  // the cut fragment must be discarded so the password never leaks into problems or hint.
  const authUrl = (user: string, pass: string, path: string) =>
    ['https:', '//', user, ':', pass, '@', 'example.invalid/', path].join('');
  const urlPassword = ['super', 'secret', 'pass', '9876'].join('-');
  const overlongUrlLine = authUrl('alice', `${'p'.repeat(1000)}${urlPassword}`, 'a'.repeat(33_000));
  const overlong = await commandWorld(t, plan({ exit: 1, print: overlongUrlLine }), own).verify();
  assert.equal(overlong.exit, EXIT.domainBlocked);
  assert.equal(overlong.line.reason, 'red_evidence');
  assert.deepEqual(overlong.line.commands[0].problems, [
    'The command ended with exit code 1 before writing any test report.',
  ]);
  assert.ok(!JSON.stringify(overlong.line).includes(urlPassword));
  assert.match(
    overlong.line.hint,
    /^The build stopped before the tests ran\. The end of the file under "output" shows what it printed\./u,
  );
});

test('V1.362: build-stop hint puts local environment prerequisite before branch repair, and failing tests omit it', async (t) => {
  const buildStop = await commandWorld(
    t,
    plan({ exit: 1, complain: 'Unsupported class file major version 69\n' }),
    own,
  ).verify();
  assert.equal(buildStop.exit, EXIT.domainBlocked);
  assert.equal(buildStop.line.reason, 'red_evidence');
  assert.match(buildStop.line.hint, /^The build stopped before the tests ran\./u);
  const localFirst = buildStop.line.hint.indexOf(
    'If this computer lacks what the project asks for, install it and run Temrax again (no commit needed).',
  );
  const branchRepair = buildStop.line.hint.indexOf('Otherwise repair the cause on your branch');
  assert.ok(localFirst >= 0, buildStop.line.hint);
  assert.ok(branchRepair > localFirst, buildStop.line.hint);

  // Silent build-stop also carries the same order.
  const silentStop = await commandWorld(t, plan({ exit: 1 }), own).verify();
  assert.equal(silentStop.line.reason, 'red_evidence');
  assert.match(
    silentStop.line.hint,
    /If this computer lacks what the project asks for, install it and run Temrax again \(no commit needed\)\. Otherwise repair the cause on your branch/u,
  );

  // Twin: a failing test report keeps cures.redTestOfSilentCommand and does not mention local prerequisites.
  const failingTest = await commandWorld(
    t,
    plan({ exit: 1, write: { 'target/a.xml': FAILED } }),
    own,
  ).verify();
  assert.equal(failingTest.exit, EXIT.domainBlocked);
  assert.equal(failingTest.line.reason, 'red_evidence');
  assert.equal(failingTest.line.hint, thenLeft(cures.redTestOfSilentCommand));
  assert.doesNotMatch(failingTest.line.hint, /If this computer lacks|no commit needed/u);
});

test('a run whose time was up says that it may be repeated and where a longer limit counts', async (t) => {
  const limited = (runtimeLimitMs: number) => ({
    ...own,
    execution: { slots: { runtimeLimitMs, cancelWaitMs: 1000 } },
  });
  const world = commandWorld(t, plan({ hang: true }), limited(5000));
  const timeUp = async () => {
    const { line } = await world.verify();
    assert.equal(line.reason, 'interrupted', JSON.stringify(line));
    assert.match(
      line.hint,
      /one run may take 5 seconds\. Running the same command again is allowed/u,
    );
    assert.match(line.hint, /in a commit of its own on the default branch/u);
    assert.match(line.hint, /may still be running; Temrax does not end them\./u);
  };
  await timeUp();
  // What the hint says about a change that raises the limit: it is still held to the old one.
  writeFiles(world.repository, { 'temrax.config.json': JSON.stringify(limited(600_000)) });
  git(world.repository, ['commit', '--all', '--quiet', '--message', 'raise the limit']);
  await timeUp();
});

test('a red answer says that something may still run, and only where a command ran', async (t) => {
  const left =
    /Containers or background services[^.]*may still be running; Temrax does not end them\./u;
  // The command fails without naming a test: not one of the answers about a failed test. What it
  // prints about a program of its own does not say that nothing ran.
  const print = 'The command did not start: the service of this test\n';
  const world = commandWorld(t, plan({ exit: 1, print }), own);
  const ran = await world.verify();
  assert.equal(ran.line.reason, 'red_evidence', JSON.stringify(ran.line));
  assert.match(ran.line.hint, left);
  // The same project with an uncommitted edit is refused before anything starts.
  writeFiles(world.repository, { 'src/value.txt': 'not committed\n' });
  const refused = await world.verify();
  assert.equal(refused.line.reason, 'dirty_tree', JSON.stringify(refused.line));
  assert.doesNotMatch(refused.line.hint, /may still be running/u);
});
