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
  const run = async (tool: ToolPlan, echoAllowed = false) => {
    const world = commandWorld(t, plan({ print: PRINTED, complain: COMPLAINT, ...tool }), own);
    const { exit, line } = await world.verify();
    const { output } = line.commands[0];
    const state = join(world.home, '.temrax', 'state');
    // Nothing else of the private state holds it, neither a record nor a journal.
    for (const text of [PRINTED, COMPLAINT]) {
      assert.deepEqual(holding(state, text), output === undefined ? [] : [output]);
      if (!echoAllowed) assert.ok(!JSON.stringify(line).includes(text.trim()));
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
    run({ exit: 1 }, true),
    run({}),
    run({ write: { 'target/a.xml': PASSED } }),
  ]);
  assert.deepEqual(
    [build.exit, build.line.reason],
    [EXIT.domainBlocked, 'red_evidence'],
    JSON.stringify(build.line),
  );
  assert.deepEqual(build.line.commands[0].problems, [
    'The build stopped before the tests ran (exit code 1).',
  ]);
  assert.deepEqual(build.line.commands[0].outputTail, [PRINTED.trim(), COMPLAINT.trim()]);
  assert.match(build.line.hint, /^The build stopped before the tests ran\./u);
  assert.ok(build.line.hint.includes(PRINTED.trim()));
  assert.ok(build.line.hint.includes(COMPLAINT.trim()));
  assert.match(build.line.hint, /The saved output stands in the file under "output"\./u);
  assert.deepEqual(
    [silent.exit, silent.line.reason],
    [EXIT.domainBlocked, 'no_results'],
    JSON.stringify(silent.line),
  );
  assert.equal(silent.line.hint, cures.noReport);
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
