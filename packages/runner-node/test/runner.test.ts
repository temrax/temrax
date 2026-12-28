import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StepDraft } from '@temrax/core/evidence';
import { readJUnit } from '@temrax/schema/junit';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  findNodeTestFiles,
  FIXED_PART_MS,
  NodeReportRefusal,
  nodeRunner,
  nodeTestCommand,
  nodeTestParts,
  readNodeTestScript,
} from '@temrax/runner-node';
import { TEST_CONCURRENCY } from '../src/parts.ts';
import { removeTree } from './support/cleanup.ts';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-node-')));
  t.after(() => removeTree(root));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const oneTest = "import test from 'node:test';\ntest('one', () => {});\n";
function step(members: readonly string[], overrides: Partial<StepDraft> = {}): StepDraft {
  const report = '.temrax/reports/node.xml';
  return {
    label: 'node',
    class: 'test',
    testKind: 'node',
    runner: 'node',
    members: [...members],
    command: nodeTestCommand(members, report),
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
    ...overrides,
  };
}

test('the command is node --test with the JUnit reporter and a canonical step', () => {
  const draft = step(['a.test.mjs', 'sub/b.test.ts']);
  assert.deepEqual(draft.command, {
    tool: 'node',
    args: [
      '--test',
      '--test-reporter=junit',
      '--test-reporter-destination=.temrax/reports/node.xml',
      '--',
      'a.test.mjs',
      'sub/b.test.ts',
    ],
    cwd: '.',
  });
  assert.equal(stepDraftIsCanonical(draft), true);
});

test('the runner qualifies only the step it builds', () => {
  const runner = nodeRunner({ root: tmpdir() });
  const own = step(['a.test.mjs']);
  assert.deepEqual(runner.qualify(own), { outcome: 'qualified', reason: null });
  const passedThrough = {
    ...own,
    command: { ...own.command, args: [...own.command.args, '--import=./evil.mjs'] },
  };
  const otherTool = { ...own, command: { ...own.command, tool: 'npx' } };
  const otherRunner = { ...own, runner: 'vitest' };
  const twoReports = { ...own, outputs: [...own.outputs, 'more.xml'] };
  const window = { ...own, needs: { window: true, capture: false } };
  for (const draft of [passedThrough, otherTool, otherRunner, twoReports, window])
    assert.deepEqual(runner.qualify(draft), { outcome: 'blocked', reason: 'runner_unqualified' });
  assert.deepEqual(runner.qualify({ ...own, needs: { window: false, capture: true } }), {
    outcome: 'blocked',
    reason: 'capture_unproven',
  });
});

test('the runner has no list mode: its inventory comes from the run', () => {
  const runner = nodeRunner({ root: tmpdir() });
  const [obligation] = runner.obligations(['a.test.mjs']);
  assert.deepEqual(obligation, { name: '', members: ['a.test.mjs'], capture: false });
  assert.equal(runner.listing(obligation!, '.temrax/reports/node.list.json'), null);
});

test('the test script is read by its grammar; any other shape is unknown, never empty', () => {
  assert.deepEqual(readNodeTestScript('node --test "test/*.test.mjs" src/**/*.test.ts'), {
    outcome: 'read',
    patterns: ['test/*.test.mjs', 'src/**/*.test.ts'],
  });
  for (const script of [
    'node --test ',
    ' node --test',
    'node  --test',
    'node --test && echo done',
    'NODE_OPTIONS=--no-strip-types node --test',
    'node  --test "test/*.test.mjs"',
    'node --enable-source-maps --test "test/*.test.mjs"',
    'node --test --import=./setup.mjs "test/*.test.mjs"',
    'node --test "test/*.test.mjs" && echo done',
    'node --test ../outside/*.test.mjs',
    'node --test /abs/*.test.mjs',
    'node --test  "a.test.mjs"',
    'node --test "C:/x/*.test.mjs"',
    'pnpm run test:node',
    'npm test --workspaces',
    'vitest run && node --test "a.test.mjs"',
    'vitest run; node --test',
    'vitest --test',
    'playwright test node',
    'tsx --test a.test.ts',
    '',
    42,
    null,
  ])
    assert.deepEqual(readNodeTestScript(script), { outcome: 'unknown' }, String(script));
  // No script, or one that plainly runs another shipped runner's tool, has no tests of this runner.
  for (const script of [undefined, 'vitest run', 'vitest', 'playwright test --project=chromium'])
    assert.deepEqual(readNodeTestScript(script), { outcome: 'other' }, String(script));
});

test('Node options never turn their arguments into test files', (t) => {
  const root = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test --import ./setup.js' } }),
    'setup.js': '',
    'cart.test.js': oneTest,
  });
  assert.deepEqual(nodeRunner({ root }).tests(), { outcome: 'unknown', reason: 'script_unread' });
  for (const options of ['-r ./setup.js', '"--require" setup.js', '--import', '--watch']) {
    assert.deepEqual(readNodeTestScript('node --test ' + options), { outcome: 'unknown' });
  }
  assert.deepEqual(readNodeTestScript('node --test --'), readNodeTestScript('node --test'));
  assert.deepEqual(readNodeTestScript('node --test -- "test/*.test.js"'), {
    outcome: 'read',
    patterns: ['test/*.test.js'],
  });
});

/** Ask the authority: the files Node itself runs in `root` for `node --test <patterns…>`. */
function filesNodeRuns(root: string, patterns: readonly string[]): readonly string[] {
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  spawnSync(
    process.execPath,
    ['--test', '--test-reporter=junit', '--test-reporter-destination=ran.xml', ...patterns],
    { cwd: root, env },
  );
  const ran = readJUnit(readFileSync(join(root, 'ran.xml'))).cases.map((entry) =>
    relative(root, entry.file!).split(sep).join('/'),
  );
  return [...new Set(ran)].sort();
}

test('test files are found as Node finds them, node_modules left out', (t) => {
  const root = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test "test/**/*.test.mjs" "src/*.test.ts"' },
    }),
    'test/a.test.mjs': oneTest,
    'test/deep/b.test.mjs': oneTest,
    'test/node_modules/c.test.mjs': oneTest,
    'test/support.mjs': '',
    'src/d.test.ts': "import test from 'node:test';\ntest('d', () => {});\n",
  });
  const found = findNodeTestFiles(root, ['test/**/*.test.mjs', 'src/*.test.ts']);
  assert.deepEqual(found, ['src/d.test.ts', 'test/a.test.mjs', 'test/deep/b.test.mjs']);
  assert.deepEqual(filesNodeRuns(root, ['test/**/*.test.mjs', 'src/*.test.ts']), found);
  assert.deepEqual(nodeRunner({ root }).tests(), {
    outcome: 'found',
    files: found,
    definite: true,
  });
});

test('node --test alone finds exactly the files Node runs by default', (t) => {
  // From Node's documentation: every name shape and every extension, at the root and below.
  const documented = [
    'packages/b/test.mjs',
    'src/a-test.cts',
    'src/a.test.ts',
    'src/a_test.cjs',
    'src/test-a.mts',
    'test.js',
    'test/label.js',
    'test/support/deep/helper.ts',
  ];
  const similar = [
    '.config/hidden.test.js',
    '__tests__/a.js',
    'node_modules/dep/dep.test.js',
    'packages/b/node_modules/dep/test/a.js',
    'src/a.spec.js',
    'src/a.test.jsx',
    'src/a.test.tsx',
    'src/a.tests.js',
    'src/atest.js',
    'src/test_a.js',
    'src/testing.js',
    'test/data.json',
    'tests/a.js',
  ];
  const root = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    // An empty file is a module of either kind; Node reports each file it ran, also without a test.
    ...Object.fromEntries([...documented, ...similar].map((path) => [path, ''])),
  });
  assert.deepEqual(filesNodeRuns(root, []), documented);
  assert.deepEqual(nodeRunner({ root }).tests(), {
    outcome: 'found',
    files: documented,
    definite: true,
  });
});

test('a broken manifest has unknown tests; a project of another tool has none of this runner', (t) => {
  for (const [manifest, reason] of [
    ['{', 'manifest_unread'],
    ['[]', 'manifest_unread'],
    ['{"scripts":[]}', 'manifest_unread'],
    ['{"scripts":{"test":7}}', 'script_unread'],
  ]) {
    const broken = project(t, { 'package.json': manifest! });
    assert.deepEqual(
      nodeRunner({ root: broken }).tests(),
      { outcome: 'unknown', reason },
      manifest,
    );
  }
  for (const manifest of ['{}', '{"scripts":{}}', '{"scripts":{"test":"vitest run"}}']) {
    const other = project(t, { 'package.json': manifest });
    assert.deepEqual(
      nodeRunner({ root: other }).tests(),
      { outcome: 'found', files: [], definite: true },
      manifest,
    );
  }
});

test('evidence of a step the runner did not build refuses', (t) => {
  const root = project(t, { 'a.test.mjs': oneTest });
  const runner = nodeRunner({ root });
  const foreign = { id: 'f'.repeat(64), ...step(['a.test.mjs'], { runner: 'vitest' }) };
  assert.throws(() => runner.evidence(new Uint8Array(), foreign, 0), { name: 'NodeReportRefusal' });
  const own = { id: 'e'.repeat(64), ...step(['a.test.mjs']) };
  assert.throws(
    () => runner.evidence(new Uint8Array(), own, 0),
    (error: unknown) => error instanceof NodeReportRefusal && error.code === 'unreadable_report',
  );
  const validXml = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="a" tests="1" failures="0" skipped="0"><testcase name="one" file="${join(root, 'a.test.mjs')}" time="0.001"/></testsuite></testsuites>`;
  const parsed = runner.evidence(Buffer.from(validXml, 'utf8'), own, 0);
  assert.equal(parsed.cases.passed, 1);
});

test('a test file Node would read as an option makes the suite unknown, never a command', (t) => {
  const root = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "*.test.mjs"' } }),
    '--import=payload.test.mjs': oneTest,
    'a.test.mjs': oneTest,
  });
  assert.deepEqual(nodeRunner({ root }).tests(), {
    outcome: 'unknown',
    reason: 'option_like_file',
  });
  const runner = nodeRunner({ root });
  assert.deepEqual(runner.qualify(step(['--import=payload.test.mjs', 'a.test.mjs'])), {
    outcome: 'blocked',
    reason: 'runner_unqualified',
  });
  const nested = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
    'test/--x.test.mjs': oneTest,
  });
  assert.deepEqual(nodeRunner({ root: nested }).tests(), {
    outcome: 'found',
    files: ['test/--x.test.mjs'],
    definite: true,
  });
});

test('nodeTestParts budgets fixed overhead on part 1 without leaving part 1 empty or changing concurrency', () => {
  assert.equal(TEST_CONCURRENCY, 3);
  assert.equal(FIXED_PART_MS, 31_000);

  // Independent lane simulator (concurrency 3, sorted by name).
  const partEnd = (files: readonly string[], weights: Readonly<Record<string, number>>) => {
    const lanes = [0, 0, 0];
    for (const file of [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      let best = 0;
      for (let i = 1; i < 3; i++) if (lanes[i]! < lanes[best]!) best = i;
      lanes[best]! += weights[file]!;
    }
    return Math.max(...lanes);
  };

  // 120 equal 10 s files: unbudgeted gives 50 s test per part (part 1 ends at 81 s with 31 s fixed).
  // Budgeting 31 s on part 1 trims part 1 to 20 s (51 s total) and caps parts 2..8 at 60 s -> max 60 s.
  const files = Array.from(
    { length: 120 },
    (_, i) => `test/f${String(i).padStart(3, '0')}.test.mjs`,
  );
  const times = Object.fromEntries(files.map((file) => [file, 10_000]));
  const raw = JSON.stringify(times);

  const plain = nodeTestParts(files, raw);
  const budgeted = nodeTestParts(files, raw, FIXED_PART_MS);
  assert.equal(budgeted.lists.length, 8);
  assert.deepEqual(budgeted.lists.flat().sort(), files);
  assert.ok(budgeted.lists.every((list) => list.length > 0));
  assert.deepEqual(nodeTestParts([...files].reverse(), raw, FIXED_PART_MS), budgeted);

  const plainPart1Total = partEnd(plain.lists[0]!, times) + FIXED_PART_MS;
  const budgetedEnds = budgeted.lists.map(
    (list, at) => partEnd(list, times) + (at === 0 ? FIXED_PART_MS : 0),
  );
  assert.equal(plainPart1Total, 81_000);
  assert.equal(Math.max(...budgetedEnds), 60_000, `got ${JSON.stringify(budgetedEnds)}`);
  assert.equal(budgeted.slowestMs, 60_000);
  assert.ok(partEnd(budgeted.lists[0]!, times) < partEnd(budgeted.lists[1]!, times));

  // Small-suite edge case: 6 x 25 s + 1 x 1 s with 31 s fixed on part 1.
  // Part 1 must never be dropped empty (which would shift a 25 s bucket onto part 1 -> 56 s).
  const smallFiles = ['a', 'b', 'c', 'd', 'e', 'f', 'tiny'];
  const smallTimes = {
    a: 25_000,
    b: 25_000,
    c: 25_000,
    d: 25_000,
    e: 25_000,
    f: 25_000,
    tiny: 1_000,
  };
  const small = nodeTestParts(smallFiles, JSON.stringify(smallTimes), FIXED_PART_MS);
  assert.deepEqual(small.lists.flat().sort(), [...smallFiles].sort());
  assert.ok(small.lists.every((list) => list.length > 0));
  assert.deepEqual(small.lists[0], ['tiny']);
  assert.equal(small.slowestMs, 32_000);

  // Refusal / non-positive offsets keep exact 0-offset parity, and unreadable weights stay single-part.
  for (const invalid of [0, -5_000, Number.NaN, Number.POSITIVE_INFINITY])
    assert.deepEqual(nodeTestParts(files, raw, invalid), plain);
  for (const bad of [undefined, '{', '{}'])
    assert.deepEqual(nodeTestParts(files, bad, FIXED_PART_MS), { lists: [files], slowestMs: null });
});
