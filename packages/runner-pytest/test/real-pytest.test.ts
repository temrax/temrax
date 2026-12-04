// The readers against pytest itself (ask the authority): the runner's exact listing and test
// commands run with a real Python and pytest over invented projects in the test's own folder. Runs
// only where `TEMRAX_PYTHON` names an interpreter with pytest installed (the pinned CI job and the
// authors' hosts); elsewhere it is skipped, never passed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import {
  findPytestFiles,
  pytestCommand,
  pytestListing,
  pytestRunner,
  PytestRefusal,
} from '@temrax/runner-pytest';
import { kettleProject } from './support/kettle.ts';

const python = process.env['TEMRAX_PYTHON'];
const report = '.temrax/reports/pytest.xml';
const listingReport = '.temrax/reports/pytest.list.txt';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-real-pytest-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** The host environment without pytest's and Python's own variables, which would steer the run. */
function environment(): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^(?:PYTEST|PYTHON|PY_COLORS|FORCE_COLOR|NO_COLOR)/iu.test(name)) kept[name] = value;
  return kept;
}

/** Runs the runner's listing, then its test step, as the core would: its exact argument vectors. */
function run(root: string) {
  const listing = pytestListing(report)!;
  const listed = spawnSync(python!, listing.args, { cwd: root, env: environment() });
  mkdirSync(join(root, '.temrax', 'reports'), { recursive: true });
  writeFileSync(join(root, listingReport), listed.stdout);
  const runner = pytestRunner({ root });
  const found = findPytestFiles(root);
  assert.equal(found.outcome, 'found');
  const members = found.outcome === 'found' ? found.files : [];
  const step = identifyStep({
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
  });
  const ran = spawnSync(python!, step.command.args, { cwd: root, env: environment() });
  return { runner, step, listed, ran };
}

const skip = python === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false;

test('pytest lists and reports the kettle project as the runner reads it', { skip }, (t) => {
  const root = project(t, kettleProject);
  const { runner, step, listed, ran } = run(root);
  assert.equal(listed.status, 0, listed.stderr.toString());
  assert.deepEqual(runner.inventory(readFileSync(join(root, listingReport)), step), [
    { path: 'tests/sub/test_deep.py', testKind: 'pytest', cases: 1 },
    { path: 'tests/test_errors.py', testKind: 'pytest', cases: 3 },
    { path: 'tests/test_kettle.py', testKind: 'pytest', cases: 11 },
    { path: 'tests/test_skipped_module.py', testKind: 'pytest', cases: 0 },
  ]);
  assert.equal(ran.status, 1);
  const evidence = runner.read({
    report: readFileSync(join(root, report)),
    listing: readFileSync(join(root, listingReport)),
    step,
    exit: ran.status,
  });
  assert.deepEqual(evidence.cases, { total: 15, passed: 8, failed: 5, skipped: 2 });
});

test('a clean suite is green only with its exit code', { skip }, (t) => {
  const root = project(t, {
    'tests/test_cups.py': 'def test_one():\n    assert True\n\ndef test_two():\n    assert 2\n',
    'tests/doc/test_notes.txt': '>>> 1 + 1\n2\n',
  });
  const { runner, step, ran } = run(root);
  assert.equal(ran.status, 0);
  const input = {
    report: readFileSync(join(root, report)),
    listing: readFileSync(join(root, listingReport)),
    step,
  };
  assert.deepEqual(runner.read({ ...input, exit: 0 }).files, [
    { path: 'tests/doc/test_notes.txt', testKind: 'pytest', cases: 1, failed: 0 },
    { path: 'tests/test_cups.py', testKind: 'pytest', cases: 2, failed: 0 },
  ]);
  assert.throws(() => runner.read({ ...input, exit: 5 }), PytestRefusal);
});

test(
  'a project writing the xunit1 family names each case’s file and still reads',
  { skip },
  (t) => {
    const root = project(t, {
      ...kettleProject,
      'pyproject.toml': '[tool.pytest.ini_options]\njunit_family = "xunit1"\n',
    });
    const { runner, step, ran } = run(root);
    assert.match(readFileSync(join(root, report), 'utf8'), / file="tests/u);
    const evidence = runner.read({
      report: readFileSync(join(root, report)),
      listing: readFileSync(join(root, listingReport)),
      step,
      exit: ran.status,
    });
    assert.deepEqual(evidence.cases, { total: 15, passed: 8, failed: 5, skipped: 2 });
  },
);

test(
  'a deselecting configuration, a collection error or no case fails the listing',
  { skip },
  (t) => {
    const cases = {
      deselected: {
        'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-ra -q -k one"\n',
        'tests/test_cups.py': 'def test_one():\n    pass\n\ndef test_two():\n    pass\n',
      },
      broken: { 'tests/test_cups.py': 'def test_one(:\n    pass\n' },
      empty: { 'tests/test_cups.py': 'VALUE = 1\n' },
      // A file pytest collects through its configuration that is no default candidate.
      configured: {
        'pytest.ini': '[pytest]\npython_files = check_*.py\n',
        'tests/check_cups.py': 'def test_one():\n    pass\n',
        'tests/test_cups.py': 'def test_two():\n    pass\n',
      },
    };
    for (const [name, files] of Object.entries(cases)) {
      const root = project(t, files);
      const { runner, step } = run(root);
      assert.throws(
        () => runner.inventory(readFileSync(join(root, listingReport)), step),
        PytestRefusal,
        name,
      );
    }
  },
);
