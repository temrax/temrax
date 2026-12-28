import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { indexPath, readIndex } from '../src/commands/judge.ts';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  configuration,
  runOnce,
  suite,
  writeFiles,
} from './support/test-command.ts';

const ignore = { '.gitignore': 'target/\n.temrax/\nother copy/\n' };
const source = "import test from 'node:test'; test('only', () => {});\n";
const remedy =
  'The report counts a test from another worktree. Move that worktree beside the project or exclude it from the test command.';

function nested(repository: string) {
  const folder = join(repository, 'other copy');
  git(repository, ['worktree', 'add', '--quiet', '--detach', folder, 'HEAD']);
  return folder;
}

test('a real Node report with no tests of our own cannot turn the checkout green', async (t) => {
  const world = commandWorld(
    t,
    ignore,
    configuration([command({ args: ['--test', '--test-reporter=junit'], reports: 'stdout' })]),
  );
  writeFiles(nested(world.repository), { 'foreign.test.mjs': source });
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.equal(line.reason, 'no_results');
  assert.equal(line.green, null);
  assert.equal(line.obligations[0].cases, null);
  assert.deepEqual(line.commands[0].problems, [remedy]);
});

test('a real Node report with only our case passes beside an unused registered worktree', async (t) => {
  const world = commandWorld(
    t,
    { ...ignore, 'other copycat/own.test.mjs': source },
    configuration([
      command({
        args: ['--test', '--test-reporter=junit', 'other copycat/own.test.mjs'],
        reports: 'stdout',
      }),
    ]),
  );
  nested(world.repository);
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual(line.obligations[0].cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(line.commands[0].problems, []);
});

const own = 'own.test.js';
const peer = '../other copy/app/own.test.js';

function jestReport(file: string, failed: boolean) {
  return JSON.stringify({
    success: !failed,
    numTotalTestSuites: 1,
    numPassedTestSuites: failed ? 0 : 1,
    numFailedTestSuites: failed ? 1 : 0,
    numPendingTestSuites: 0,
    numTotalTests: failed ? 0 : 1,
    numPassedTests: failed ? 0 : 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: file,
        status: failed ? 'failed' : 'passed',
        assertionResults: failed ? [] : [{ ancestorTitles: [], title: 'only', status: 'passed' }],
      },
    ],
  });
}

const vitest = (file: string) =>
  `<testsuite name="${file}"><testcase classname="${file}" name="only"/></testsuite>`;
const local = suite(`<testcase file="${own}" name="only"/>`);

for (const [label, format, text, foreign, exit] of [
  ['Vitest relative to the command folder', 'junit-xml', vitest(peer), true, 0],
  ['Vitest own file', 'junit-xml', vitest(own), false, 0],
  [
    'skipped foreign case next to an own case',
    'junit-xml',
    suite(
      `<testcase file="${own}" name="only"/><testcase file="${peer}" name="only"><skipped/></testcase>`,
    ),
    true,
    0,
  ],
  [
    'failing case with suite file',
    'junit-xml',
    suite('<testcase name="only"><failure/></testcase>', ` file="${peer}"`),
    true,
    1,
  ],
  ['a display name alone', 'junit-xml', suite(`<testcase name="${peer}"/>`), false, 0],
  ['Jest assertion', 'jest-json', jestReport(peer, false), true, 0],
  ['Jest suite failure', 'jest-json', jestReport(peer, true), true, 1],
  ['Jest own file', 'jest-json', jestReport(own, false), false, 0],
] as const) {
  test(`command cases in nested worktrees — ${label}`, async (t) => {
    const plan = { write: { 'target/one.xml': text }, exit };
    const result = await runOnce(
      t,
      command({ cwd: 'app', format, args: ['../tool.mjs', 'plan.json'] }),
      {
        ...ignore,
        'app/plan.json': JSON.stringify(plan),
        'app/own.test.js': source,
      },
      (repository) => {
        nested(repository);
      },
    );
    const index = readIndex(readFileSync(join(result.reports, indexPath('tests'))), 'tests');
    assert.equal(index?.exit, exit);
    assert.equal(index?.refusal, foreign ? remedy : null);
    assert.deepEqual(
      result.evidence,
      foreign ? 'tool_failed' : { total: 1, passed: 1, failed: 0, skipped: 0 },
    );
    assert.equal(result.exit, 0);
  });
}

test('command cases in nested worktrees — one other file refuses the whole report set', async (t) => {
  const plan = {
    write: {
      'target/a.xml': local,
      'target/b.xml': suite('<testcase file="other copy/own.test.js" name="only"/>'),
    },
  };
  const result = await runOnce(
    t,
    command(),
    { ...ignore, 'plan.json': JSON.stringify(plan), 'own.test.js': source },
    (repository) => {
      nested(repository);
    },
  );
  assert.equal(result.evidence, 'tool_failed');
});
