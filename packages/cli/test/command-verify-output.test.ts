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
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const own = configuration([command()]);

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
      // Only the explicitly reported compiler tail may repeat these lines.
      const visible = JSON.stringify(line);
      const elsewhere = compileError
        ? visible.replace(JSON.stringify((PRINTED + COMPLAINT).trim()), 'null')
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
  for (const [{ exit, line, output, state }, reason, hint] of [
    [build, 'red_evidence', cures.redCommand],
    [silent, 'no_results', cures.noReport],
  ] as const) {
    assert.deepEqual([exit, line.reason], [EXIT.domainBlocked, reason], JSON.stringify(line));
    assert.equal(line.hint, hint);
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
  await delay(500);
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
      'The test command ended before its result could be read; the file under "output" holds what it printed.',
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
  await delay(500);
  for (const listener of process.listeners('SIGTERM'))
    if (!before.includes(listener)) listener('SIGTERM');
  const { exit, line } = await running;
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.outcome, 'blocked', JSON.stringify(line));
  assert.equal(line.reason, 'interrupted');
  assert.equal(
    line.hint,
    'The test command ended before its result could be read after "keeps" failed on the first attempt; the file under "output" holds what it printed.',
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
  assert.equal(silentPartialGreen.line.hint, cures.noReport);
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
  assert.equal(overwrittenRed.line.hint, cures.redMissingReports);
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
  assert.equal(silentDisabledRed.line.hint, cures.silentMissingReports);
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
  assert.equal(failedWithOverwrite.line.hint, cures.redTestOfCommand);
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
