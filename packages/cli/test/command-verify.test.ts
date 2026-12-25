// `temrax verify run` for a project with its own test commands (`docs/design/test-commands.md`):
// what makes a change green, red or blocked, what the base decides alone, and what is refused
// before anything runs. Each refusal stands beside its valid counterpart.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { Execution } from '@temrax/supervisor/execution';
import { shown, watchCommands } from '../src/commands/answer.ts';
import { copyPath, indexPath, outputPath } from '../src/commands/judge.ts';
import { leftoversOf, type ListedProcess, type RunningStep } from '../src/commands/leftovers.ts';
import { run } from '../src/cli.ts';
import { cures, passedOnSecond } from '../src/cures.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  FAILED,
  holding,
  makeRepository,
  PASSED,
  runOnce,
  suite,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const GREEN = plan({ write: { 'target/a.xml': PASSED } });
const own = configuration([command()]);
const WINDOWS = process.platform === 'win32';

test('green needs exit code 0 and a passed case; a failed case or exit code is red', async (t) => {
  const green = await commandWorld(t, GREEN, own).verify();
  assert.equal(green.exit, EXIT.passed, JSON.stringify(green.line));
  assert.equal(green.line.outcome, 'passed');
  assert.match(green.line.green, /^[0-9a-f]{64}$/u);
  assert.deepEqual(green.line.obligations[0].cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(green.line.commands, [
    { name: 'tests', exit: 0, failed: [], flaky: [], problems: [], stillRunning: [] },
  ]);

  const { redTestOfSilentCommand, silentCommand, noReport, untracked } = cures;
  const rows: [ToolPlan, string, object, string][] = [
    [
      { write: { 'target/a.xml': PASSED, 'target/b.xml': FAILED } },
      'red_evidence',
      { failed: ['keeps'], exit: 0 },
      redTestOfSilentCommand,
    ],
    [
      { write: { 'target/a.xml': PASSED }, exit: 1 },
      'red_evidence',
      { failed: [], exit: 1 },
      silentCommand,
    ],
    [{}, 'no_results', { problems: ['No report at "target/*.xml".'], exit: 0 }, noReport],
    // A file that is neither committed nor ignored: the next run would refuse the checkout for it.
    [
      { write: { 'target/a.xml': PASSED, 'generated.txt': 'by the build' } },
      'stale_plan',
      { failed: [], problems: [], exit: 0 },
      untracked(['generated.txt']),
    ],
  ];
  await Promise.all(
    rows.map(async ([tool, reason, answer, hint]) => {
      const { exit, line } = await commandWorld(t, plan(tool), own).verify();
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(line.reason, reason);
      assert.equal(line.hint, hint);
      assert.equal(line.green, null);
      assert.partialDeepStrictEqual(line.commands[0], answer);
      // The run has removed its copies. Only the report with the failed test is kept, as it was written.
      const { reports } = line.commands[0];
      if (hint !== redTestOfSilentCommand) assert.equal(reports, undefined);
      else
        assert.deepEqual(
          reports.map((file: string) => readFileSync(file, 'utf8')),
          [FAILED],
        );
    }),
  );
});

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
    for (const text of [PRINTED, COMPLAINT]) {
      assert.deepEqual(holding(state, text), output === undefined ? [] : [output]);
      assert.ok(!JSON.stringify(line).includes(text.trim()));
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
  // More time would be no cure.
  assert.deepEqual([line.reason, line.hint], ['interrupted', undefined]);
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

test('a run whose output cannot be kept ends like one whose output is kept', async (t) => {
  const tool = plan({ print: 'an error', exit: 1, write: { 'target/a.xml': FAILED } });
  const end = async (...blocked: string[]) => {
    const world = commandWorld(t, tool, own);
    const verifying = join(world.home, '.temrax', 'state', 'verify');
    const execution = (slot: string): Execution => {
      const real = world.host.execution(slot);
      if (blocked.length === 0 || basename(slot) !== 'adapter') return real;
      return async (request) => {
        // The report is read after the command ended and before anything of it is kept.
        if (JSON.parse(request.input).operation !== 'evidence') return real(request);
        const [journal] = readdirSync(join(verifying, 'journal'));
        const [run] = readdirSync(join(verifying, 'journal', journal!));
        const folder = join(verifying, 'results', createHash('sha256').update(run!).digest('hex'));
        // Folders stand where these files have to be.
        for (const name of blocked) mkdirSync(join(folder, name), { recursive: true });
        return real(request);
      };
    };
    const { exit, line } = await world.verify({}, { execution });
    const [{ output, reports, ...answer }] = line.commands;
    const { outcome, stopped, reason, hint } = line;
    return { kept: [output, reports], told: { exit, outcome, stopped, reason, hint, answer } };
  };
  const [free, blocked, silent] = await Promise.all([
    end(),
    end('output-tests.log', 'report-tests-1.xml'),
    end('output-tests.log'),
  ]);
  assert.ok(free!.kept.every((entry) => entry !== undefined));
  assert.deepEqual(blocked!.kept, [undefined, undefined]);
  assert.deepEqual([silent!.kept[0], silent!.kept[1].length], [undefined, 1]);
  assert.equal(free!.told.hint, cures.redTestOfCommand);
  for (const { told } of [blocked!, silent!]) {
    assert.equal(told.hint, cures.redTestOfSilentCommand);
    const { hint: _expectedHint, ...expectedRest } = free!.told;
    const { hint: _actualHint, ...actualRest } = told;
    assert.deepEqual(actualRest, expectedRest);
  }
  assert.deepEqual([free!.told.reason, free!.told.answer.failed], ['red_evidence', ['keeps']]);
});

test(
  'a command that failed stays red beside a folder that cannot be read',
  {
    skip:
      WINDOWS || process.getuid?.() === 0 ? 'this user can read every folder of the test' : false,
  },
  async (t) => {
    const ended = async (files: string, exit: number) => {
      const write = { 'target/a.xml': PASSED, 'target/locked/b.xml': PASSED };
      const tool = plan({ write, lock: 'target/locked', exit });
      const tests = command({ reports: [{ files }] });
      const world = commandWorld(t, tool, configuration([tests]));
      const { line } = await world.verify();
      chmodSync(join(world.repository, 'target/locked'), 0o755);
      const [{ failed, problems }] = line.commands ?? [{}];
      assert.deepEqual(failed, [], JSON.stringify(line));
      assert.equal(line.green, null);
      return { reason: line.reason, hint: line.hint, problems };
    };
    const [red, blocked, beside] = await Promise.all([
      ended('target/**/*.xml', 1),
      ended('target/**/*.xml', 0),
      // The search does not reach the folder. Nobody knows what the command read there.
      ended('target/*.xml', 0),
    ]);
    const problems = ['"target/locked" cannot be read, so a report that lies there is missing.'];
    const hint = cures.unread(['target/locked']);
    assert.deepEqual(red, { reason: 'red_evidence', hint: cures.silentCommand, problems });
    assert.deepEqual(blocked, { reason: 'no_results', hint, problems });
    assert.deepEqual(beside, { reason: 'no_results', hint, problems: [] });
  },
);

test('a file that disappears while Temrax looks blocks nothing, and one it cannot read does', async (t) => {
  const real = fs.lstatSync;
  const ended = async (code: 'ENOENT' | 'EACCES', exit = 0) => {
    const write = { 'target/a.xml': PASSED, 'target/cache/entry.txt': 'of a daemon' };
    const world = commandWorld(t, plan({ write, exit }), own);
    const entry = join(world.repository, 'target', 'cache', 'entry.txt');
    const lstatSync = (path: string, ...rest: []) => {
      if (path !== entry) return real(path, ...rest);
      throw Object.assign(new Error('as the system says it'), { code });
    };
    Object.assign(fs, { lstatSync });
    syncBuiltinESMExports();
    try {
      const { line } = await world.verify();
      return [line.outcome, line.reason, line.hint];
    } finally {
      Object.assign(fs, { lstatSync: real });
      syncBuiltinESMExports();
    }
  };
  assert.deepEqual(await ended('ENOENT'), ['passed', null, undefined]);
  const hint = cures.unread(['target/cache/entry.txt']);
  assert.ok(hint.includes('"target/cache/entry.txt"'), hint);
  assert.deepEqual(await ended('EACCES'), ['blocked', 'no_results', hint]);
  assert.deepEqual(await ended('EACCES', 1), ['failed', 'red_evidence', cures.silentCommand]);
});

test('a long output keeps its end, and an interrupted command keeps what it printed', (t) => {
  const root = realpathSync.native(makeHost(t).root);
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  // The limit counts bytes, and the umlaut has two.
  put(outputPath('long'), `the start${'.'.repeat(1024 * 1024 - 2)}äthe end`);
  put(outputPath('streams'), 'an error');
  put(copyPath('streams', 0), 'a report\n');
  put(outputPath('quiet'), '');
  put(outputPath('exact'), 'x'.repeat(1024 * 1024));
  put(outputPath('over'), `y${'x'.repeat(1024 * 1024)}`);
  const limit = 1024 * 1024;
  put(copyPath('both', 0), 'r'.repeat(limit + 5));
  put(outputPath('both'), `${'e'.repeat(limit)}the end`);
  const commands = ['long', 'streams', 'both', 'exact', 'over', 'quiet'].map((name) => ({
    name,
    format: 'junit-xml',
  }));
  using watch = watchCommands(
    root,
    commands,
    () => undefined,
    () => null,
  );
  const { commands: [long, streams, both, exact, over, ...rest] = [] } = watch.answer({
    folder: join(root, 'kept'),
    passed: new Set(),
  });
  const kept = readFileSync(long!.output!, 'utf8');
  assert.match(kept, /^\[16 earlier bytes are left out\]\n\.+äthe end$/u);
  assert.deepEqual([streams!.exit, streams!.problems], [null, ['The command did not finish.']]);
  assert.equal(readFileSync(streams!.output!, 'utf8'), 'a report\nan error');
  // What just fits is kept as it is.
  assert.equal(readFileSync(exact!.output!, 'utf8'), 'x'.repeat(limit));
  const notice = '[1 earlier bytes are left out]\n';
  assert.equal(readFileSync(over!.output!, 'utf8'), notice + 'x'.repeat(limit));
  // One limit and one notice at the top, also for two streams.
  assert.equal(
    readFileSync(both!.output!, 'utf8'),
    `[${limit + 12} earlier bytes are left out]\n${'e'.repeat(limit - 7)}the end`,
  );
  assert.deepEqual(rest, []);
  // What printed nothing leaves no file.
  const names = ['both', 'exact', 'long', 'over', 'streams'].map((name) => `output-${name}.log`);
  assert.deepEqual(readdirSync(join(root, 'kept')).sort(), names);
});

test('a case that passed only in a second try of the tool is green and named', async (t) => {
  const report = suite('<testcase classname="Net" name="loads"><flakyFailure/></testcase>');
  const world = commandWorld(t, plan({ write: { 'target/a.xml': report } }), own);
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual(line.commands[0].flaky, ['Net loads']);
});

test('a command that passed only on its second attempt is green, and its first failure is named', async (t) => {
  const until = join(makeHost(t).root, 'once');
  const green = { write: { 'target/a.xml': PASSED } };
  // Without a failed case the exit code alone was red.
  for (const [first, failed] of [
    [{ write: { 'target/a.xml': FAILED }, exit: 1 }, ['keeps']],
    [{ ...green, exit: 1 }, []],
  ] as const) {
    const world = commandWorld(t, plan({ ...green, first: { ...first, until } }), own);
    const { exit, line } = await world.verify();
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(line.retried, [{ step: 'tests', failed }]);
    assert.deepEqual(line.commands[0].failed, []);
    assert.equal(world.output.stderr, `${passedOnSecond(line.retried)}\n`);
    rmSync(until);
  }
  const steady = commandWorld(t, plan(green), own);
  const { line } = await steady.verify();
  assert.deepEqual([line.retried, steady.output.stderr], [undefined, '']);
});

test('a red command beside a green one is red, wherever the change lies', async (t) => {
  const commands = ['api', 'web'].map((name) =>
    command({ name, cwd: name, args: ['../tool.mjs', 'plan.json', '{reports}'] }),
  );
  const files = (api: string, web: string): Files => ({
    'api/plan.json': JSON.stringify({ write: { 'target/a.xml': api } }),
    'web/plan.json': JSON.stringify({ write: { 'target/a.xml': web } }),
  });
  const change = { 'api/value.txt': 'changed\n' };
  const [api, web, green] = await Promise.all(
    [files(FAILED, PASSED), files(PASSED, FAILED), files(PASSED, PASSED)].map((own) =>
      commandWorld(t, own, configuration(commands), change).verify(),
    ),
  );
  for (const [name, { line }] of [
    ['api', api!],
    ['web', web!],
  ] as const) {
    assert.equal(line.reason, 'red_evidence');
    assert.equal(line.green, null);
    // The first red command ends the run, so the green one may not have started.
    const answers = new Map(line.commands.map((entry: any) => [entry.name, entry.failed]));
    assert.deepEqual(answers.get(name), ['keeps']);
  }
  assert.equal(green!.line.outcome, 'passed', JSON.stringify(green!.line));
});

test('an output that cannot be kept changes nothing else of the answer', async (t) => {
  const tests = command();
  const { reports, repository } = await runOnce(
    t,
    tests,
    plan({ print: 'an error', exit: 1, write: { 'target/a.xml': FAILED } }),
  );
  using watch = watchCommands(
    reports,
    [{ name: tests.name, format: tests.format }],
    () => undefined,
    () => null,
  );
  const answer = (folder: string) => watch.answer({ folder, passed: new Set() }).commands![0]!;
  const { output, reports: red, ...kept } = answer(join(reports, 'kept'));
  assert.equal(readFileSync(output!, 'utf8'), 'an error');
  assert.equal(readFileSync(red![0]!, 'utf8'), FAILED);
  assert.deepEqual([kept.exit, kept.failed], [1, ['keeps']]);
  // A file stands where the folder has to be.
  assert.deepEqual(answer(join(repository, 'plan.json')), kept);
});

test('a module without a report is named with the way to take it out, unless the build failed', async (t) => {
  const marks = '{module}/src/*.java';
  const run = (modules: string[], build: ToolPlan = {}) =>
    commandWorld(
      t,
      {
        ...plan({ write: { 'services/a/target/TEST-a.xml': PASSED }, ...build }),
        'services/a/src/A.java': '',
        'services/legacy/src/B.java': '',
      },
      configuration([command({ reports: [{ files: '{module}/target/TEST-*.xml', modules }] })]),
    ).verify();
  const [missing, without, broken] = await Promise.all([
    run([marks]),
    run([marks, '!services/legacy']),
    run([marks], { exit: 1, print: 'B.java:3: error: cannot find symbol' }),
  ]);
  assert.equal(missing!.line.reason, 'no_results', JSON.stringify(missing!.line));
  assert.equal(missing!.line.green, null);
  const [problem] = missing!.line.commands[0].problems;
  assert.match(problem, /"services\/legacy" has no report.*add "!services\/legacy"/u);
  assert.equal(without!.exit, EXIT.passed, JSON.stringify(without!.line));

  assert.equal(broken!.line.reason, 'red_evidence', JSON.stringify(broken!.line));
  const [failed] = broken!.line.commands;
  assert.deepEqual(failed.problems, [
    'The command ended with exit code 1 before the module "services/legacy" had a report with a test at "target/TEST-*.xml".',
  ]);
  assert.match(readFileSync(failed.output, 'utf8'), /cannot find symbol/u);
});

test('the base decides the command and the variables that judge a change', async (t) => {
  const witness = (root: string) => join(root, 'witness.txt');
  const start = (environment?: string[]) => {
    const world = commandWorld(t, GREEN, configuration([command()], environment));
    return world;
  };
  // The change names another command that is always green, and a variable the base does not name.
  const base = configuration([command({ args: ['tool.mjs', 'judge.json', '{reports}'] })]);
  const changed = configuration(
    [command({ args: ['tool.mjs', 'always.json', '{reports}'] })],
    ['JAVA_HOME'],
  );
  const probe = start();
  const file = witness(probe.root);
  const judge = { write: { 'target/a.xml': FAILED }, witness: file };
  const world = commandWorld(t, { 'judge.json': JSON.stringify(judge) }, base, {
    'temrax.config.json': JSON.stringify(changed),
    'always.json': JSON.stringify({ write: { 'target/a.xml': PASSED }, witness: file }),
  });
  const { line } = await world.verify({ JAVA_HOME: '/invented/java' });
  assert.equal(line.reason, 'red_evidence', JSON.stringify(line));
  const runs = () =>
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
  assert.ok(runs().every(([name, java]) => name === 'judge.json' && java === null));

  // The twin: the base names the variable, so the command sees exactly its value.
  writeFileSync(file, '');
  const named = commandWorld(
    t,
    plan({ write: { 'target/a.xml': PASSED }, witness: file }),
    configuration([command()], ['JAVA_HOME']),
  );
  assert.equal((await named.verify({ JAVA_HOME: '/invented/java' })).exit, EXIT.passed);
  assert.deepEqual(runs(), [['plan.json', '/invented/java']]);
});

const MVNW: Files = {
  mvnw: '#!/bin/sh\nexec node "$(dirname "$0")/tool.mjs" "$@"\n',
  'mvnw.cmd': '@node "%~dp0tool.mjs" %*\r\n',
};
const wrapped = configuration([
  command({ tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'], args: ['plan.json'] }),
]);

test('a wrapper script changes only in a pull request of its own', async (t) => {
  const files = { ...GREEN, ...MVNW, '.mvn/wrapper/maven-wrapper.properties': 'a=b\n' };
  const { 'plan.json': _, ...scripts } = files;
  const changed = Object.fromEntries(
    Object.entries(scripts).map(([name, text]) => [name, text.replace(/\r?\n$/u, ' $&')]),
  );
  // Each file of the wrapper alone is enough to hold a mixed change back.
  await Promise.all(
    Object.entries(changed).map(async ([name, text]) => {
      const world = commandWorld(t, files, wrapped, { [name]: text, 'src/value.txt': 'changed\n' });
      const mixed = await world.verify();
      assert.equal(mixed.exit, EXIT.domainBlocked);
      assert.equal(mixed.line.reason, 'wrapper_changed');
      assert.deepEqual(mixed.line.detail.wrapper, [name]);
      assert.match(mixed.line.detail.hint, /other changes first/u);
      assert.equal(existsSync(join(world.repository, 'target')), false);
    }),
  );

  const only = commandWorld(t, { ...files, 'src/value.txt': 'changed\n' }, wrapped, changed);
  const { exit, line } = await only.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
});

test(
  'a wrapper without its executable bit is refused with the cure',
  { skip: WINDOWS ? 'Windows has no executable bit' : false },
  async (t) => {
    const world = commandWorld(t, { ...GREEN, ...MVNW }, wrapped);
    chmodSync(join(world.repository, 'mvnw'), 0o644);
    const { line } = await world.verify();
    assert.equal(line.reason, 'tool_not_executable');
    assert.equal(line.detail.hint, 'git update-index --chmod=+x mvnw');
  },
);

test('a base without a usable setup says what is missing and where to change it', async (t) => {
  const { exit, line } = await commandWorld(
    t,
    GREEN,
    configuration([command()], ['NPM_TOKEN']),
  ).verify();
  assert.deepEqual([exit, line.refusal], [EXIT.refused, 'configuration_refused']);
  assert.match(line.message, /base commit \([a-z_]+\)\. Correct it on the default branch/u);
  // The change brings the setup itself, so the base has none.
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, GREEN);
  const base = git(repository, ['rev-parse', 'HEAD']);
  commitAll(repository, { 'temrax.config.json': JSON.stringify(configuration([command()])) });
  const verify = ['verify', 'run', '--repository', repository, '--base'];
  assert.equal(await run([...verify, base], host), EXIT.refused);
  const missing = JSON.parse(lines.at(-1)!);
  assert.equal(missing.refusal, 'configuration_refused');
  assert.match(missing.message, /has no temrax\.config\.json\. Run temrax init, /u);
  // Planning alone keeps its own exit code and says the same.
  const plan = ['verify', 'plan', '--repository', repository, '--base', base];
  assert.equal(await run(plan, host), EXIT.domainBlocked);
  const planned = JSON.parse(lines.at(-1)!);
  assert.deepEqual([planned.reason, planned.detail.hint], [missing.refusal, missing.message]);
  assert.equal(await run([...verify, 'a'.repeat(40)], host), EXIT.refused);
  const unknown = JSON.parse(lines.at(-1)!);
  assert.equal(unknown.refusal, 'base_unresolved');
  assert.match(unknown.message, /no commit with the ID given to --base\. Fetch the base and pass/u);
  assert.equal(await run([...plan.slice(0, -1), 'a'.repeat(40)], host), EXIT.domainBlocked);
  const nowhere = JSON.parse(lines.at(-1)!);
  assert.deepEqual([nowhere.reason, nowhere.detail.hint], [unknown.refusal, unknown.message]);
});

test('a plan that cannot run says why before anything starts', async (t) => {
  const none = { schemaVersion: 10, evidence: { stack: { adapter: 'command' } } };
  const rows: [string, unknown, object, Files?][] = [
    ['commands_unsupported', none, { adapter: 'command' }],
    [
      'commands_unsupported',
      { schemaVersion: 10, evidence: { stack: { adapter: 'node', commands: [command()] } } },
      { adapter: 'node' },
    ],
    ['format_unknown', configuration([command({ format: 'other' })]), { format: 'other' }],
    ['folder_missing', configuration([command({ cwd: 'absent' })]), { folder: 'absent' }],
    [
      'tool_missing',
      configuration([command({ tool: 'invented-tool' })]),
      { tool: 'invented-tool' },
    ],
    [
      'report_tracked',
      configuration([command({ reports: [{ files: 'reports/*.xml' }] })]),
      { path: 'reports/a.xml' },
      { 'reports/a.xml': PASSED },
    ],
    ['configuration_refused', configuration([command()], ['NPM_TOKEN']), {}],
  ];
  await Promise.all(
    rows.map(async ([reason, config, detail, files]) => {
      const world = commandWorld(t, { ...GREEN, ...files }, config);
      const { exit, line } = await world.verify();
      assert.equal(line.reason ?? line.refusal, reason, JSON.stringify(line));
      assert.equal(exit, line.reason ? EXIT.domainBlocked : EXIT.refused);
      assert.partialDeepStrictEqual(line.detail ?? {}, detail);
      if (/^(?:commands_unsupported|format_unknown)$/u.test(reason))
        assert.match(line.detail.hint, new RegExp(`does not know \\(${reason}\\)`, 'u'));
      assert.equal(existsSync(join(world.repository, 'target')), false);
    }),
  );
});

test('a program from the checkout or from installed packages is never the tool', async (t) => {
  const files = { ...GREEN, 'bin/build': '#!/bin/sh\n', 'bin/build.cmd': '@exit 0\r\n' };
  const world = commandWorld(t, files, configuration([command({ tool: 'build' })]));
  const packages = join(world.root, 'node_modules', '.bin');
  mkdirSync(packages, { recursive: true });
  for (const name of ['build', 'build.cmd'])
    writeFileSync(join(packages, name), files[('bin/' + name) as keyof typeof files]!, {
      mode: 0o755,
    });
  chmodSync(join(world.repository, 'bin/build'), 0o755);
  const PATH = [join(world.repository, 'bin'), 'bin', packages, process.env.PATH].join(delimiter);
  const { line } = await world.verify({ PATH });
  assert.equal(line.reason, 'tool_missing', JSON.stringify(line));
});

test(
  'an argument the command interpreter would change is refused for a script',
  { skip: WINDOWS ? false : 'only Windows starts scripts through an interpreter' },
  async (t) => {
    const reports: TestCommandConfig['reports'] = [{ files: 'target/*.xml' }];
    const config = (last: string) =>
      configuration([
        command({
          tool: './mvnw',
          wrapper: ['mvnw', 'mvnw.cmd'],
          args: ['plan.json', last],
          reports,
        }),
      ]);
    const files = { ...GREEN, ...MVNW };
    const [unsafe, ending, safe] = await Promise.all(
      ['a%PATH%', 'a\\', 'a b (c)'].map((last) => commandWorld(t, files, config(last)).verify()),
    );
    assert.equal(unsafe!.line.reason, 'argument_unsafe');
    assert.equal(ending!.line.reason, 'argument_unsafe');
    assert.equal(safe!.exit, EXIT.passed, JSON.stringify(safe!.line));
  },
);

test('only the step that runs now is asked for what its command left behind', async (t) => {
  const root = realpathSync.native(makeHost(t).root);
  const { runner, ...times } = { runner: 40, parent: 30, startedAt: 0, endedAt: 1 };
  mkdirSync(join(root, indexPath('tests'), '..'), { recursive: true });
  const index = {
    ...{ schemaVersion: 1, kind: 'command-reports', command: 'tests', refusal: null },
    ...{ problems: [], exit: 0, process: { runner, ...times, command: 41 } },
    ...{ expected: [], reports: [] },
  };
  writeFileSync(join(root, indexPath('tests')), JSON.stringify(index));
  const web = { ...index, command: 'web', process: { ...index.process, runner: 70, command: 44 } };
  writeFileSync(join(root, indexPath('web')), JSON.stringify(web));
  const all = [
    { pid: 50, parent: 41, name: 'daemon' },
    { pid: 60, parent: 44, name: 'foreign' },
  ];
  const ask = async (step: RunningStep | null, unreadable = 0) => {
    let asked = 0;
    const shown: string[] = [];
    const processes = async () => (asked++, all);
    const list = ['tests', 'web'].map((name) => ({ name, format: 'junit-xml' }));
    using watch = watchCommands(
      root,
      list,
      (line) => shown.push(line),
      () => (unreadable-- > 0 ? null : step),
      processes,
      5,
    );
    for (const end = Date.now() + 300; Date.now() < end;) await delay(20);
    const { commands } = watch.answer({ folder: join(root, 'kept'), passed: new Set() });
    const [left, beside] = commands!.map(({ stillRunning }) => stillRunning);
    return { asked, shown, left, beside };
  };
  const none = { asked: 0, shown: [], left: [], beside: [] };
  // The step has ended: nobody waits. Or a step of neither command runs, and what it holds is its own.
  assert.deepEqual(await ask(null), none);
  assert.deepEqual(await ask({ root: 90, processes: () => [50] }), none);
  // While the step of the second command runs, only that one is asked for what it left.
  const second = await ask({ root: 70, processes: () => [60] });
  assert.deepEqual([second.asked, second.left], [1, []]);
  const running = { root: runner, processes: () => [50] };
  const { asked, shown, left, beside } = await ask(running);
  assert.deepEqual([asked, beside], [1, []]);
  // Its records can be unreadable at one moment. The next look asks again, and only once.
  assert.equal((await ask(running, 2)).asked, 1);
  if (process.platform !== 'win32') return;
  assert.deepEqual(left, [{ name: 'daemon', pid: 50 }]);
  assert.deepEqual(second.beside, [{ name: 'foreign', pid: 60 }]);
  assert.match(shown[0]!, /"tests" has ended, but daemon \(process 50\) is still running/u);
});

test('each platform names what belongs to the step, whoever started at the same time', () => {
  const step = (held: number[] | null) => ({ root: 40, processes: () => held });
  const named = (platform: NodeJS.Platform, held: number[] | null, all: ListedProcess[]) =>
    leftoversOf({ runner: 40, parent: 30 }, step(held), all, platform).map(({ pid }) => pid);
  const listed = (pid: number, parent: number, group?: number) => ({
    ...{ pid, parent, name: 'x' },
    ...(group === undefined ? {} : { group }),
  });
  // The job object knows its members, whatever became of their parents.
  const windows = [listed(40, 30), listed(50, 41), listed(51, 50), listed(60, 44)];
  assert.deepEqual(named('win32', [40, 50, 51], windows), [50, 51]);
  assert.deepEqual(named('win32', [], windows), []);
  // The helper takes in every orphan of its job and nobody else's.
  const linux = [listed(30, 1), listed(40, 30), listed(50, 30), listed(51, 50), listed(60, 1)];
  assert.deepEqual(named('linux', null, linux), [50, 51]);
  // The system takes them in. The group of the runner tells them apart.
  const mac = [listed(50, 1, 40), listed(51, 50, 40), listed(60, 1, 60), listed(61, 1, 44)];
  assert.deepEqual(named('darwin', null, mac), [50, 51]);
});

test('a process that outlives its command is named while the step waits for it', async (t) => {
  // On macOS nobody can tell whose a process is that has left its group.
  if (process.platform === 'darwin') return t.skip('macOS does not name such a process');
  const { root } = makeHost(t);
  const file = join(root, 'left.txt');
  const world = commandWorld(
    t,
    plan({ write: { 'target/a.xml': PASSED }, leave: file }),
    configuration([command()]),
  );
  const shown: string[] = [];
  const left = () => Number(readFileSync(file, 'utf8'));
  const output: Host['output'] = (stream, bytes) => {
    const text = Buffer.from(bytes).toString();
    if (stream !== 'stderr' || !text.includes('has ended')) return;
    shown.push(text);
    assert.equal(world.lines.length, 0, 'the result came before the process had ended');
    // Only the process this test started; the step ends with it.
    process.kill(left());
  };
  // Beside the command another program of this computer loses its parent.
  const foreign = join(root, 'foreign.txt');
  const orphan = `const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(foreign)}, String(child.pid)); child.unref();`;
  const beside = (async () => {
    for (const end = Date.now() + 60_000; !existsSync(file); await delay(10))
      assert.ok(Date.now() < end, 'the command left nothing behind');
    await once(spawn(process.execPath, ['-e', orphan], { stdio: 'ignore' }), 'exit');
    const pid = Number(readFileSync(foreign, 'utf8'));
    t.after(() => process.kill(pid));
  })();
  const [{ exit, line }] = await Promise.all([world.verify({}, { output }), beside]);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(shown.length, 1);
  assert.match(
    shown[0]!,
    new RegExp(`"tests" has ended, but node[^,]* \\(process ${left()}\\) is still`, 'u'),
  );
  const [named, ...others] = line.commands[0].stillRunning;
  assert.deepEqual([named.pid, others], [left(), []]);
  assert.match(named.name, /^node/u);
});
