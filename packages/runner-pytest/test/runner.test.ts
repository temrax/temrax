// The `pytest` runner: its commands as data the step grammar carries, qualification of exactly its
// own step, the candidates pytest's default discovery finds, and the readers behind `inventory` and
// `read`. Invented projects in the test's own folder; no process is started.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  findPytestFiles,
  isCandidatePath,
  listingPathOf,
  maximumTestFiles,
  pytestCommand,
  pytestListing,
  pytestRunner,
  PytestRefusal,
} from '@temrax/runner-pytest';
import { bytes, kettleListing, kettleMembers, kettleReport } from './support/kettle.ts';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-pytest-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function step(members: readonly string[], overrides: Partial<StepDraft> = {}): StepDraft {
  const report = '.temrax/reports/pytest.xml';
  return {
    label: 'pytest',
    class: 'test',
    testKind: 'pytest',
    runner: 'pytest',
    members: [...members],
    command: pytestCommand(report),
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

test('the command runs the whole suite with a JUnit report; the listing is pytest collect-only', () => {
  const draft = step(kettleMembers);
  assert.deepEqual(draft.command, {
    tool: 'python',
    args: ['-B', '-m', 'pytest', '--rootdir=.', '--junitxml=.temrax/reports/pytest.xml'],
    cwd: '.',
  });
  assert.ok(stepDraftIsCanonical(draft));
  const listing = pytestListing('.temrax/reports/pytest.xml');
  assert.deepEqual(listing, {
    tool: 'python',
    args: [
      '-B',
      '-X',
      'utf8',
      '-m',
      'pytest',
      '--collect-only',
      '--verbosity',
      '-1',
      '-rN',
      '--color=no',
      '-W',
      'ignore',
      '--rootdir=.',
    ],
    cwd: '.',
    report: '.temrax/reports/pytest.list.txt',
    stdout: true,
  });
  // The listing's arguments follow the same grammar as the step's own command.
  const { report: _report, stdout: _stdout, ...command } = listing!;
  assert.ok(stepDraftIsCanonical({ ...draft, command }));
  assert.equal(listingPathOf('.temrax/reports/pytest.xml'), '.temrax/reports/pytest.list.txt');
  assert.equal(listingPathOf('.temrax/reports/pytest.json'), null);
  assert.equal(listingPathOf('.xml'), null);
  assert.equal(pytestListing('.temrax/reports/pytest.json'), null);
});

test('the runner qualifies only the exact step it builds', (t) => {
  const runner = pytestRunner({ root: project(t, {}) });
  const own = step(['tests/test_a.py']);
  assert.deepEqual(runner.qualify(own), { outcome: 'qualified', reason: null });
  const blocked = (draft: StepDraft) => runner.qualify(draft).reason;
  assert.equal(
    blocked(step(['tests/test_a.py'], { needs: { window: false, capture: true } })),
    'capture_unproven',
  );
  for (const changed of [
    step([], {}),
    step(['tests/test_a.py'], { needs: { window: true, capture: false } }),
    step(['tests/test_a.py'], { runner: 'node' }),
    step(['tests/test_a.py'], { testKind: 'node' }),
    step(['tests/test_a.py'], { class: 'static' }),
    step(['tests/test_a.py'], { outputs: ['.temrax/reports/pytest.json'] }),
    step(['tests/test_a.py'], {
      outputs: ['.temrax/reports/other.xml'],
    }),
    step(['tests/test_a.py'], { command: { ...own.command, tool: 'python3' } }),
    step(['tests/test_a.py'], { command: { ...own.command, cwd: 'tests' } }),
    step(['tests/test_a.py'], { command: { ...own.command, args: [...own.command.args, '-x'] } }),
    step(['tests/test_a.py'], { command: { ...own.command, args: own.command.args.slice(1) } }),
    step(['tests/test_a.py'], {
      command: {
        ...own.command,
        args: own.command.args.map((a) => a.replace('pytest', 'pytest_')),
      },
    }),
  ])
    assert.equal(blocked(changed), 'runner_unqualified', JSON.stringify(changed).slice(0, 200));
});

test('candidates are found as pytest finds test files by default', (t) => {
  const root = project(t, {
    'tests/test_cups.py': '',
    'tests/kettle_test.py': '',
    'tests/sub/TEST_Upper.py': '',
    'tests/test_notes.txt': '',
    'tests/conftest.py': '',
    'tests/helpers.py': '',
    'tests/test_data.json': '',
    'src/brew/__init__.py': '',
    'src/brew/test_inside.py': '',
    '.hidden/test_hidden.py': '',
    'build/test_built.py': '',
    'node_modules/pkg/test_nm.py': '',
    'venv/test_venv.py': '',
    'kettle.egg/test_egg.py': '',
    '_darcs/test_darcs.py': '',
    'CVS/test_cvs.py': '',
    '{arch}/test_arch.py': '',
    'tests/__pycache__/test_cached.py': '',
    'env/pyvenv.cfg': '',
    'env/lib/test_in_env.py': '',
    'conda/conda-meta/history': '',
    'conda/test_in_conda.py': '',
    // pytest skips these on Windows only (it matches names without case there): searched.
    'Dist/test_upper_dist.py': '',
  });
  assert.deepEqual(findPytestFiles(root), {
    outcome: 'found',
    files: [
      'Dist/test_upper_dist.py',
      'src/brew/test_inside.py',
      'tests/kettle_test.py',
      'tests/sub/TEST_Upper.py',
      'tests/test_cups.py',
      'tests/test_notes.txt',
    ],
  });
  assert.deepEqual(pytestRunner({ root }).tests(), findPytestFiles(root));
});

test('links are not followed and unnamable candidates make the suite unknown', (t) => {
  const root = project(t, { 'tests/test_a.py': '', 'shared/test_shared.py': '' });
  symlinkSync(join(root, 'shared'), join(root, 'tests', 'linked'), 'junction');
  assert.deepEqual(findPytestFiles(root), {
    outcome: 'found',
    files: ['shared/test_shared.py', 'tests/test_a.py'],
  });
  for (const name of ['tests/test_[1].py', 'tests/test_a b\u0001.py'])
    if (process.platform !== 'win32' || !name.includes('\u0001')) {
      const other = project(t, { [name]: '' });
      assert.deepEqual(findPytestFiles(other), { outcome: 'unknown' }, name);
    }
  assert.equal(isCandidatePath('tests/test_a.py'), true);
  for (const path of ['tests/test_[a].py', 'tests\\test_a.py', 'c:/test_a.py', '../test_a.py', ''])
    assert.equal(isCandidatePath(path), false, path);
  assert.deepEqual(findPytestFiles(join(root, 'absent')), { outcome: 'unknown' });
  assert.deepEqual(findPytestFiles(join(root, 'tests', 'test_a.py')), { outcome: 'unknown' });
});

test('candidates pytest would name alike make the suite unknown', (t) => {
  const alike: Readonly<Record<string, string>>[] = [
    { 'tests/test_a.test_b.py': '', 'tests/test_a/test_b.py': '' },
    { 'tests/test_a.py': '', 'tests/test_a/test_b.py': '' },
  ];
  for (const files of alike)
    assert.deepEqual(findPytestFiles(project(t, files)), { outcome: 'unknown' });
  assert.equal(
    findPytestFiles(project(t, { 'tests/test_a.py': '', 'tests/test_ab/test_b.py': '' })).outcome,
    'found',
  );
});

test('more candidates than one step carries make the suite unknown', (t) => {
  const root = project(t, {});
  mkdirSync(join(root, 'tests'));
  for (let index = 0; index <= maximumTestFiles; index += 1)
    writeFileSync(join(root, 'tests', `test_${index}.py`), '');
  assert.deepEqual(findPytestFiles(root), { outcome: 'unknown' });
});

test('inventory and read take the runner\u2019s own step and refuse what they cannot read', (t) => {
  const runner = pytestRunner({ root: project(t, {}) });
  const own = identifyStep(step(kettleMembers));
  assert.deepEqual(runner.inventory(bytes(kettleListing), own), [
    { path: 'tests/sub/test_deep.py', testKind: 'pytest', cases: 1 },
    { path: 'tests/test_errors.py', testKind: 'pytest', cases: 3 },
    { path: 'tests/test_kettle.py', testKind: 'pytest', cases: 11 },
    { path: 'tests/test_skipped_module.py', testKind: 'pytest', cases: 0 },
  ]);
  const code = (action: () => unknown) =>
    assert.throws(action, (error: unknown) => error instanceof PytestRefusal);
  code(() => runner.inventory(bytes(''), own));
  code(() =>
    runner.inventory(bytes(kettleListing), identifyStep(step(kettleMembers, { runner: 'node' }))),
  );
  const evidence = runner.read({
    report: bytes(kettleReport),
    listing: bytes(kettleListing),
    step: own,
    exit: 1,
  });
  assert.deepEqual(evidence.cases, { total: 15, passed: 8, failed: 5, skipped: 2 });
  assert.deepEqual(evidence.files[2], {
    path: 'tests/test_kettle.py',
    testKind: 'pytest',
    cases: 11,
    failed: 2,
  });
  assert.equal(evidence.fingerprint, null);
  assert.deepEqual(evidence.images, []);
  // The core's `evidence(report, step, exit)` has no listing: no result.
  assert.throws(
    () => runner.evidence(bytes(kettleReport), own, 1),
    (error: unknown) => error instanceof PytestRefusal && error.code === 'missing_listing',
  );
  code(() =>
    runner.read({ report: bytes(kettleReport), listing: bytes(kettleListing), step: own, exit: 0 }),
  );
  code(() =>
    runner.read({
      report: bytes(kettleReport),
      listing: bytes(kettleListing),
      step: identifyStep(step(kettleMembers, { testKind: 'node' })),
      exit: 1,
    }),
  );
});

test('exact evidence preserves the listed parameter IDs and folds a failed teardown into one case', (t) => {
  const runner = pytestRunner({ root: project(t, {}) });
  const own = identifyStep(step(kettleMembers));
  const listing = bytes(kettleListing);
  const inventory = runner.inventory(listing, own, true);
  const evidence = runner.read({
    step: own,
    listing,
    report: bytes(kettleReport),
    exit: 1,
    exact: true,
  });
  const colliding = identifyStep(step(['tests/sub/test_deep.py', 'tests/sub.test_deep.py']));
  const ambiguous = runner.inventory(
    bytes('tests/sub/test_deep.py::test_one\n\n1 test collected in 0.01s\n'),
    colliding,
    true,
  );
  assert.deepEqual(
    ambiguous.map((file) => [file.cases, file.detail]),
    [
      [1, null],
      [0, null],
    ],
  );
  const ids = inventory.flatMap((file) => file.detail!.map((row) => row.id));
  assert.equal(new Set(ids).size, 15);
  assert.deepEqual(
    evidence.files.flatMap((file) => file.detail!.map((row) => row.id)),
    ids,
  );
  assert.equal(
    evidence.files.flatMap((file) => file.detail!).filter((row) => row.outcome === 'failed').length,
    5,
  );
});

test('exact inventory and evidence assign stable, distinct IDs across runs with changing lambda addresses', (t) => {
  const runner = pytestRunner({ root: project(t, {}) });
  const own = identifyStep(step(['tests/test_lambdas.py']));
  const listingRun1 = bytes(
    [
      'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7f001111>]',
      'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7f002222>]',
      'tests/test_lambdas.py::test_fn[<function <lambda>>]',
      '',
      '3 tests collected in 0.01s',
      '',
    ].join('\n'),
  );
  const listingRun2 = bytes(
    [
      'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7fea8888>]',
      'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7fea9999>]',
      'tests/test_lambdas.py::test_fn[<function <lambda>>]',
      '',
      '3 tests collected in 0.01s',
      '',
    ].join('\n'),
  );
  const reportRun2 = bytes(
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="3" errors="0" failures="1" skipped="0">' +
      '<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt; at 0x7feb1111&gt;]" time="0.001" />' +
      '<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt; at 0x7feb2222&gt;]" time="0.001"><failure message="no">x</failure></testcase>' +
      '<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt;&gt;]" time="0.001" />' +
      '</testsuite></testsuites>',
  );
  const inv1 = runner.inventory(listingRun1, own, true);
  const inv2 = runner.inventory(listingRun2, own, true);
  const ev = runner.read({
    step: own,
    listing: listingRun1,
    report: reportRun2,
    exit: 1,
    exact: true,
  });
  const ids1 = inv1[0]!.detail!.map((row) => row.id);
  const ids2 = inv2[0]!.detail!.map((row) => row.id);
  const evIds = ev.files[0]!.detail!.map((row) => row.id);
  assert.equal(new Set(ids1).size, 3);
  assert.deepEqual(ids1, ids2);
  assert.deepEqual(evIds, ids1);
  assert.deepEqual(
    ev.files[0]!.detail!.map((row) => row.outcome),
    ['passed', 'failed', 'passed'],
  );
});
