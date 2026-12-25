// Flaky retries and multiple commands for `temrax verify run`. Modules, base rules and wrappers
// are in command-verify-wrapper.test.ts.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { passedOnSecond } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  suite,
  type Files,
  type ToolPlan,
} from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const own = configuration([command()]);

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
