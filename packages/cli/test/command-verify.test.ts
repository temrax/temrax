// `temrax verify run` for a project with its own test commands (`docs/design/test-commands.md`):
// what makes a change green, red or blocked, and what outputs are kept.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Execution } from '@temrax/supervisor/execution';
import { shown, watchCommands } from '../src/commands/answer.ts';
import { copyPath, outputPath } from '../src/commands/judge.ts';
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

  const { redTestOfCommand, silentCommand, noReport, untracked } = cures;
  const rows: [ToolPlan, string, object, string][] = [
    [
      { write: { 'target/a.xml': PASSED, 'target/b.xml': FAILED } },
      'red_evidence',
      { failed: ['keeps'], exit: 0 },
      redTestOfCommand,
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
      if (hint !== redTestOfCommand) assert.equal(reports, undefined);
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
  for (const { told } of [blocked!, silent!]) assert.deepEqual(told, free!.told);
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
