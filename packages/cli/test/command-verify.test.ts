// `temrax verify run` for a project with its own test commands (`docs/design/test-commands.md`):
// what makes a change green, red or blocked. Output keeping is in command-verify-output.test.ts and
// command-verify-fs.test.ts; retries, modules and wrappers in command-verify-rules.test.ts and
// command-verify-wrapper.test.ts; refusals in command-verify-refusals.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  type ToolPlan,
} from './support/test-command.ts';

const plan = (value: ToolPlan) => ({ 'plan.json': JSON.stringify(value) });
const GREEN = plan({ write: { 'target/a.xml': PASSED } });
const own = configuration([command()]);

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

test('failing test command populates environmentHint only when failed test details look env-dependent', async (t) => {
  const failedEnv =
    '<testsuite tests="1" failures="1"><testcase name="needs_env"><failure message="Error: DATABASE_URL is not set"/></testcase></testsuite>';
  const envFailure = await commandWorld(
    t,
    plan({
      write: { 'target/b.xml': failedEnv },
      complain: 'Error: DATABASE_URL is not set\n',
      exit: 1,
    }),
    own,
  ).verify();
  assert.equal(envFailure.exit, EXIT.domainBlocked);
  assert.equal(envFailure.line.reason, 'red_evidence');
  assert.equal(envFailure.line.hint, cures.redTestOfCommand);
  assert.equal(envFailure.line.environmentHint, cures.redTestOfCommandEnvironment);

  const plainFailure = await commandWorld(
    t,
    plan({
      write: { 'target/b.xml': FAILED },
      complain: 'AssertionError: expected 1 to equal 2\n',
      exit: 1,
    }),
    own,
  ).verify();
  assert.equal(plainFailure.exit, EXIT.domainBlocked);
  assert.equal(plainFailure.line.reason, 'red_evidence');
  assert.equal(plainFailure.line.hint, cures.redTestOfCommand);
  assert.equal(plainFailure.line.environmentHint, undefined);
});
