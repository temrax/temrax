// Multiple commands for `temrax verify run`. Flaky retries are in command-verify-retry.test.ts;
// modules, base rules and wrappers are in command-verify-wrapper.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  type Files,
} from './support/test-command.ts';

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
