// Flaky cases and second-attempt retries for `temrax verify run`.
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
  const notice = 'Verifying the change. This can take as long as the tests.\n';
  const still = 'Still verifying the change.\n';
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
    assert.equal(
      world.output.stderr.replaceAll(still, ''),
      `${notice}${passedOnSecond(line.retried)}\n`,
    );
    rmSync(until);
  }
  const steady = commandWorld(t, plan(green), own);
  const { exit: steadyExit, line } = await steady.verify();
  assert.equal(steadyExit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual([line.retried, steady.output.stderr.replaceAll(still, '')], [undefined, notice]);
});
