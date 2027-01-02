import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { watchCommands } from '../src/commands/answer.ts';
import { copyPath, indexPath, type ReportIndex } from '../src/commands/judge.ts';
import { phpUnitFiles } from '../src/phpunit-files.ts';

const config = 'phpunit.xml.dist';
const unit = 'tests/unit/PriceTest.php';
const integration = 'tests/integration/PriceTest.php';
const command = {
  name: 'phpunit',
  tool: 'php',
  format: 'junit-xml',
  args: [
    'vendor/bin/phpunit',
    '--do-not-cache-result',
    '--configuration',
    config,
    '--log-junit',
    '{reports}/phpunit.xml',
  ],
  reports: [{ files: '{reports}/phpunit.xml' }],
};

function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phpunit-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [config, unit, integration, 'tests/HelperTest.php'];
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '');
  }
  const configure = (extra = '') =>
    writeFileSync(
      join(root, config),
      `<phpunit ${extra}><testsuites><testsuite name="sales">
    <file>./${unit}</file><file>${integration}</file><file>${integration}</file>
    <!-- <file>tests/HelperTest.php</file> -->
    </testsuite></testsuites></phpunit>`,
    );
  configure();
  return { root, paths, configure };
}

function check(t: TestContext, second?: string) {
  const { root, paths } = project(t);
  const comparison = phpUnitFiles(root, command, paths)!;
  const first = '<testcase name="same" file="' + unit + '"/>';
  const suites = [first + first];
  if (second) suites.push(second);
  const index: ReportIndex = {
    schemaVersion: 1,
    kind: 'command-reports',
    command: command.name,
    process: { runner: 1, parent: 2, command: 3, startedAt: 4, endedAt: 5 },
    exit: 0,
    refusal: null,
    problems: [],
    expected: [{ files: '*.xml', optional: false, modules: [] }],
    reports: suites.map((cases, i) => {
      const bytes = Buffer.from(`<testsuite name="price">${cases}</testsuite>`);
      const file = join(root, copyPath(command.name, i));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      return {
        path: i + '.xml',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  };
  writeFileSync(join(root, indexPath(command.name)), JSON.stringify(index));
  using watch = watchCommands(
    root,
    [command],
    () => {},
    () => null,
  );
  const answer = watch.answer({
    folder: root,
    passed: new Set([command.name]),
    onCaseFile: comparison.record,
  });
  assert.deepEqual(answer.commands?.[0]?.problems, []);
  return comparison.notice(second ? 3 : 2);
}

test('two cases in the first file cannot stand in for its namesake', (t) => {
  assert.equal(
    check(t),
    'The PHPUnit reports for this run do not mention tests/integration/PriceTest.php.',
  );
});

test('a skipped case in the second report represents the file', (t) => {
  assert.equal(
    check(t, `<testcase name="same" file="${integration}"><skipped/></testcase>`),
    undefined,
  );
});

test('an unnamed source keeps the answer open', (t) => {
  assert.equal(check(t, '<testcase name="same"/>'), undefined);
});

test('absolute paths, unknown sources and incomplete reads', (t) => {
  const { root, paths } = project(t);
  const comparison = phpUnitFiles(root, command, paths)!;
  comparison.record(join(root, integration));
  assert.match(comparison.notice(1)!, /tests\/unit\/PriceTest\.php/u);
  assert.equal(comparison.notice(2), undefined);
  comparison.record(join(root, '..', unit));
  assert.equal(comparison.notice(2), undefined);
});

test('known suite selection, untracked config and extra arguments give no comparison', (t) => {
  const { root, paths, configure } = project(t);
  assert.equal(phpUnitFiles(root, command, paths.slice(1)), undefined);
  assert.equal(
    phpUnitFiles(root, { ...command, args: [...command.args, '--filter', 'one'] }, paths),
    undefined,
  );
  configure('defaultTestSuite="sales"');
  assert.equal(phpUnitFiles(root, command, paths), undefined);
});
