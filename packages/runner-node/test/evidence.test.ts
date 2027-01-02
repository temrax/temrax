// Claim 18 at the runner boundary: the evidence of `node --test` read from real reports of Node's
// own JUnit reporter, produced in the test's own folder from invented test files.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { nodeTestCommand } from '../src/command.ts';
import { readNodeEvidence } from '../src/evidence.ts';
import { nodeRunner } from '../src/index.ts';
import { removeTree } from './support/cleanup.ts';

const toyTests = `import test, { describe } from 'node:test';
describe('toy suite', () => {
  test('adds', () => {});
  test('skipped', { skip: true }, () => {});
  describe('inner', () => { test('deep', () => {}); });
});
test('top', () => {});
`;

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-node-')));
  t.after(() => removeTree(root));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Runs the runner's own command in `root` the way the core would, with a clean environment. */
function run(
  root: string,
  members: readonly string[],
  environment: Record<string, string> = {},
  report = 'reports/node.xml',
) {
  // Node does not create the report's folder; the core prepares a step's output folders.
  mkdirSync(join(root, 'reports'), { recursive: true });
  const command = nodeTestCommand(members, report);
  const env: Record<string, string | undefined> = { ...process.env, ...environment };
  if (!('NODE_TEST_CONTEXT' in environment)) delete env['NODE_TEST_CONTEXT'];
  const result = spawnSync(process.execPath, [...command.args], { cwd: root, env });
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(join(root, report));
  } catch {
    bytes = new Uint8Array();
  }
  return { members, report: bytes, exit: result.status, root };
}

test('a passing suite reads as its leaf cases, per file', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests });
  const evidence = readNodeEvidence(run(root, ['a.test.mjs']));
  assert.deepEqual(evidence, {
    outcome: 'read',
    cases: { total: 4, passed: 3, failed: 0, skipped: 1 },
    files: [{ path: 'a.test.mjs', cases: 4, passed: 3, failed: 0, skipped: 1, fileFailed: false }],
  });
});

test('a file without tests is no case though Node reports it as passed; a test is one', (t) => {
  const root = project(t, {
    'sub/empty.test.mjs': '',
    'sub/one.test.mjs': "import test from 'node:test';\ntest('one', () => {});\n",
  });
  // A run without a single case is no result (claim 18).
  assert.deepEqual(readNodeEvidence(run(root, ['sub/empty.test.mjs'])), {
    outcome: 'refused',
    reason: 'empty_run',
  });
  const both = readNodeEvidence(run(root, ['sub/empty.test.mjs', 'sub/one.test.mjs']));
  assert.deepEqual(both.outcome === 'read' && [both.cases.total, both.files[0]!.cases], [1, 0]);
});

test('a file that ends its process early loses its cases and never counts them as passed', (t) => {
  const root = project(t, {
    'early.test.mjs': "import test from 'node:test';\ntest('a', () => {});\nprocess.exit(0);\n",
  });
  assert.deepEqual(readNodeEvidence(run(root, ['early.test.mjs'])), {
    outcome: 'refused',
    reason: 'empty_run',
  });
});

test('a file whose process fails after passing cases fails the step', (t) => {
  const root = project(t, {
    'late.test.mjs': "import test from 'node:test';\ntest('a', () => {});\nprocess.exitCode = 1;\n",
    'broken.test.mjs': 'this is not a module\n',
  });
  const late = readNodeEvidence(run(root, ['late.test.mjs']));
  assert.deepEqual(late.outcome === 'read' && late.cases, {
    total: 2,
    passed: 1,
    failed: 1,
    skipped: 0,
  });
  const report = run(root, ['broken.test.mjs']);
  const unnamed = readNodeEvidence({ ...report, exact: true });
  assert.equal(unnamed.outcome, 'read');
  assert.deepEqual(unnamed.cases, { total: 1, passed: 0, failed: 1, skipped: 0 });
  assert.equal(unnamed.files[0]!.detail, null);
  const broken = readNodeEvidence(report);
  assert.equal(broken.outcome === 'read' && broken.files[0]!.fileFailed, true);
});

test('a nested test context writes no report: no result, never green', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests });
  const nested = run(root, ['a.test.mjs'], { NODE_TEST_CONTEXT: 'child-v8' });
  assert.equal(nested.exit, 0);
  assert.deepEqual(readNodeEvidence(nested), { outcome: 'refused', reason: 'unreadable_report' });
  assert.equal(readNodeEvidence(run(root, ['a.test.mjs'])).outcome, 'read');
});

test('a case from a file outside the members refuses; the same report with it reads', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests, 'b.test.mjs': toyTests });
  const both = run(root, ['a.test.mjs', 'b.test.mjs']);
  assert.deepEqual(readNodeEvidence({ ...both, members: ['a.test.mjs'] }), {
    outcome: 'refused',
    reason: 'foreign_file',
  });
  assert.equal(readNodeEvidence(both).outcome, 'read');
});

test('a member the report does not account for refuses', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests, 'b.test.mjs': toyTests });
  const one = run(root, ['a.test.mjs']);
  assert.deepEqual(readNodeEvidence({ ...one, members: ['a.test.mjs', 'b.test.mjs'] }), {
    outcome: 'refused',
    reason: 'missing_member',
  });
});

test('an exit code that contradicts the report refuses', (t) => {
  const root = project(t, {
    'a.test.mjs': toyTests,
    'f.test.mjs': "import test from 'node:test';\ntest('f', () => { throw new Error('toy'); });\n",
  });
  const passing = run(root, ['a.test.mjs']);
  const failing = run(root, ['f.test.mjs']);
  assert.equal(failing.exit, 1);
  for (const [input, exit] of [
    [passing, 1],
    [passing, null],
    [failing, 0],
  ] as const)
    assert.deepEqual(readNodeEvidence({ ...input, exit }), {
      outcome: 'refused',
      reason: 'inconsistent_exit',
    });
  assert.equal(readNodeEvidence(failing).outcome, 'read');
});

test('a top-level case named after its own file counts as the file entry, nested it is a case', (t) => {
  const root = project(t, {
    'x.test.mjs': "import test from 'node:test';\ntest('x.test.mjs', () => {});\n",
    'y.test.mjs':
      "import test, { describe } from 'node:test';\ndescribe('s', () => { test('y.test.mjs', () => {}); });\n",
  });
  assert.deepEqual(readNodeEvidence(run(root, ['x.test.mjs'])), {
    outcome: 'refused',
    reason: 'empty_run',
  });
  const nested = readNodeEvidence(run(root, ['y.test.mjs']));
  assert.equal(nested.outcome === 'read' && nested.cases.total, 1);
});

test('a report Node could not write is no result', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests });
  const unwritten = run(root, ['a.test.mjs'], {}, 'missing/node.xml');
  assert.notEqual(unwritten.exit, 0);
  assert.deepEqual(readNodeEvidence(unwritten), {
    outcome: 'refused',
    reason: 'unreadable_report',
  });
});

test('a failing todo test counts as skipped, as Node counts it', (t) => {
  const root = project(t, {
    'todo.test.mjs': [
      "import test from 'node:test';",
      "test('later', { todo: true }, () => { throw new Error('toy'); });",
      "test('now', () => {});",
      '',
    ].join('\n'),
  });
  const result = run(root, ['todo.test.mjs']);
  assert.equal(result.exit, 0);
  assert.deepEqual(readNodeEvidence(result), {
    outcome: 'read',
    cases: { total: 2, passed: 1, failed: 0, skipped: 1 },
    files: [
      { path: 'todo.test.mjs', cases: 2, passed: 1, failed: 0, skipped: 1, fileFailed: false },
    ],
  });
});

test('a report in a foreign namespace is no result', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests });
  const real = run(root, ['a.test.mjs']);
  const text = Buffer.from(real.report)
    .toString('utf8')
    .replace('<testsuites>', '<testsuites xmlns="urn:toy">');
  assert.deepEqual(readNodeEvidence({ ...real, report: Buffer.from(text, 'utf8') }), {
    outcome: 'refused',
    reason: 'unreadable_report',
  });
  assert.equal(readNodeEvidence(real).outcome, 'read');
});

test('a report whose suite counts contradict its cases is no result', (t) => {
  const root = project(t, { 'a.test.mjs': toyTests });
  const real = run(root, ['a.test.mjs']);
  const text = Buffer.from(real.report).toString('utf8');
  const forged = text.replace(
    /(<testsuite name="toy suite"[^>]*?) failures="0"/u,
    '$1 failures="1"',
  );
  assert.notEqual(forged, text);
  assert.deepEqual(readNodeEvidence({ ...real, report: Buffer.from(forged, 'utf8') }), {
    outcome: 'refused',
    reason: 'unreadable_report',
  });
});

test('a parent test that fails after passing subtests is lost in the report: no result', (t) => {
  const root = project(t, {
    'parent.test.mjs': [
      "import test from 'node:test';",
      "test('parent', async (t) => { await t.test('child', () => {}); throw new Error('toy'); });",
      '',
    ].join('\n'),
  });
  const result = run(root, ['parent.test.mjs']);
  assert.equal(result.exit, 1);
  assert.deepEqual(readNodeEvidence(result), { outcome: 'refused', reason: 'inconsistent_exit' });
});

test('a pass in a second try is no result', () => {
  const read = (mark: string) =>
    readNodeEvidence({
      members: ['a.test.mjs'],
      report: Buffer.from(`<testsuites><testcase name="a">${mark}</testcase></testsuites>`),
      exit: 0,
      root: '/invented',
    });
  assert.deepEqual(read('<flakyFailure/>'), { outcome: 'refused', reason: 'unreadable_report' });
});

test('V1.538: a checkout below a linked parent reads its own tests and still refuses foreign files', (t) => {
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-runner-node-link-')));
  t.after(() => removeTree(outer));
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const realParent = join(outer, 'real-parent');
  const realRepo = join(realParent, 'app');
  mkdirSync(realRepo, { recursive: true });
  writeFileSync(join(realRepo, 'a.test.mjs'), toyTests);
  const linkParent = join(outer, 'link-parent');
  symlinkSync(realParent, linkParent, dirLinkType);
  const linkedRepo = join(linkParent, 'app');

  const result = run(linkedRepo, ['a.test.mjs']);
  assert.equal(result.exit, 0);
  const expected = {
    outcome: 'read',
    cases: { total: 4, passed: 3, failed: 0, skipped: 1 },
    files: [{ path: 'a.test.mjs', cases: 4, passed: 3, failed: 0, skipped: 1, fileFailed: false }],
  };
  assert.deepEqual(readNodeEvidence(result), expected);

  const runner = nodeRunner({ root: linkedRepo });
  const command = nodeTestCommand(['a.test.mjs'], 'reports/node.xml');
  const runnerEvidence = runner.read({
    report: result.report,
    outputs: [],
    listing: null,
    exit: result.exit,
    step: {
      id: '0'.repeat(64),
      label: 'node',
      class: 'test',
      testKind: 'node',
      runner: 'node',
      members: ['a.test.mjs'],
      command,
      inputs: 'repository',
      outputs: ['reports/node.xml'],
      resources: [],
      needs: { window: false, capture: false },
      fixed: false,
      risks: [],
      criteria: [],
    },
  });
  assert.deepEqual(runnerEvidence.cases, expected.cases);

  // Refused twin 1: a report from a sibling folder outside the checkout is refused.
  const otherRepo = join(realParent, 'other');
  mkdirSync(otherRepo, { recursive: true });
  writeFileSync(join(otherRepo, 'a.test.mjs'), toyTests);
  const foreign = run(otherRepo, ['a.test.mjs']);
  assert.deepEqual(readNodeEvidence({ ...foreign, root: linkedRepo }), {
    outcome: 'refused',
    reason: 'foreign_file',
  });

  // Refused twin 2: a linked subfolder inside the checkout pointing outside is refused when
  // Node resolves its test file to the external target.
  const externalDir = join(outer, 'external-tests');
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(join(externalDir, 'ext.test.mjs'), toyTests);
  symlinkSync(externalDir, join(realRepo, 'ext'), dirLinkType);
  const linkedOutside = run(linkedRepo, ['ext/ext.test.mjs']);
  assert.deepEqual(readNodeEvidence(linkedOutside), {
    outcome: 'refused',
    reason: 'foreign_file',
  });
});
