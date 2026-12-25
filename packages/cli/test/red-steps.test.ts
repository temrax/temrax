// What the answer names of a red step in a project of one language: its failed tests, or for a step
// without tests the step alone. Every package is invented, and nothing is installed or fetched.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { failedCases } from '../src/red-steps.ts';
import { git } from './support/gate-world.ts';
import { commitAll, writeFiles, type Files } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const SETTINGS = {
  schemaVersion: 7,
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

/** Verifies a change that brings `files` to a small project with one passing test. */
async function verified(t: TestContext, setup: Files, files: Files, installed: Files = {}) {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch=main']);
  const base = commitAll(repository, {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'temrax.config.json': JSON.stringify(SETTINGS),
    'sum.test.mjs': "import test from 'node:test';\ntest('adds', () => {});\n",
    ...setup,
  });
  commitAll(repository, files);
  writeFiles(repository, installed);
  const argv = ['verify', 'run', '--repository', repository, '--base', base, '--git', gitPath()];
  const exit = await run(argv, host);
  return { exit, repository, line: JSON.parse(lines.at(-1)!) };
}

test('a red step names its first twenty failed tests and the report with their messages', async (t) => {
  const names = Array.from({ length: 21 }, (_, at) => `case ${40 - at}`);
  const red = names.map((name) => `test('${name}', () => { throw new Error('why ${name}'); });`);
  const { exit, line, repository } = await verified(
    t,
    {},
    {
      'red.test.mjs': ["import test from 'node:test';", "test('green', () => {});", ...red].join(
        '\n',
      ),
    },
  );
  assert.equal(exit, EXIT.domainBlocked);
  assert.deepEqual([line.reason, line.hint], ['red_evidence', cures.redTest]);
  assert.equal(line.failures.length, 1);
  const [{ step, failed, details }] = line.failures;
  assert.equal(step, 'node');
  assert.deepEqual(failed, names.slice(0, 20));
  assert.ok(isAbsolute(details) && relative(repository, details).startsWith('..'), details);
  // The report has all of them.
  assert.match(readFileSync(details, 'utf8'), /why case 20/u);
});

test('a run that found no test result says so', async (t) => {
  const skipped = "import test from 'node:test';\ntest.skip('adds', () => {});\n";
  const { exit, line } = await verified(t, {}, { 'sum.test.mjs': skipped });
  assert.deepEqual([exit, line.reason, line.hint], [1, 'no_results', cures.noResult]);
});

test('a failed test is named as its tool shows it, and a report of another form names none', () => {
  const report = (cases: string) =>
    Buffer.from(`<testsuites><testsuite name="all">${cases}</testsuite></testsuites>`);
  const pytest = report(
    '<testcase classname="tests.test_sum" name="test_adds"/>' +
      '<testcase classname="tests.test_sum" name="test_keeps"><failure message="no"/></testcase>' +
      '<testcase classname="tests.test_sum" name="test_loads"><error message="no"/></testcase>',
  );
  assert.deepEqual(failedCases('pytest', pytest), [
    'tests.test_sum test_keeps',
    'tests.test_sum test_loads',
  ]);
  const suites = report(
    '<testsuite name="sums"><testcase name="adds"><failure message="no"/></testcase></testsuite>',
  );
  assert.deepEqual(failedCases('node', suites), ['all > sums > adds']);
  assert.deepEqual(failedCases('playwright', Buffer.from('{"suites":[]}')), []);
});

test('a red type check is named alone, with the way to its message', async (t) => {
  const manifest = {
    scripts: { test: 'node --test' },
    devDependencies: { typescript: '6.0.2' },
  };
  const compiler = {
    version: '6.0.2',
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-6.0.2.tgz',
    integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
    bin: { tsc: 'bin/tsc' },
  };
  const lock = (packages: object) => JSON.stringify({ lockfileVersion: 3, packages });
  const { exit, line } = await verified(
    t,
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': lock({ '': manifest, 'node_modules/typescript': compiler }),
      'tsconfig.json': '{}',
    },
    { 'sum.ts': 'export const sum: string = 1;\n' },
    {
      'node_modules/.package-lock.json': lock({ 'node_modules/typescript': compiler }),
      'node_modules/typescript/package.json': JSON.stringify({
        name: 'typescript',
        version: '6.0.2',
        bin: { tsc: 'bin/tsc' },
      }),
      'node_modules/typescript/bin/tsc': "console.log('sum.ts(1,14): error');\nprocess.exit(2);\n",
    },
  );
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.deepEqual(line.failures, [{ step: 'typecheck', failed: [] }]);
  assert.deepEqual([line.reason, line.hint], ['red_evidence', cures.redStep(['typecheck'])]);
});
