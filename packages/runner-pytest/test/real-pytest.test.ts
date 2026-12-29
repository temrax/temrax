// The readers against pytest itself (ask the authority): the runner's exact listing and test
// commands run with a real Python and pytest over invented projects in the test's own folder. Runs
// only where `TEMRAX_PYTHON` names an interpreter with pytest installed (the pinned CI job and the
// authors' hosts); elsewhere it is skipped, never passed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

test(
  'pytest records a named property inside its passed case with either JUnit family',
  { skip: skip || (!existsSync(python!) && 'the configured Python is absent') },
  (t) => {
    for (const family of ['default', 'xunit1']) {
      const root = project(t, {
        'tests/test_order.py':
          'def test_stock(record_property):\n    record_property("balance-after", 2)\n',
        ...(family === 'xunit1' ? { 'pytest.ini': '[pytest]\njunit_family = xunit1\n' } : {}),
      });
      const { ran } = run(root);
      assert.equal(ran.status, 0, ran.stderr.toString());
      const xml = readFileSync(join(root, report), 'utf8');
      assert.match(
        xml,
        /<testcase\b[^>]*name="test_stock"[^>]*>\s*<properties>\s*<property name="balance-after" value="2"\s*\/>\s*<\/properties>\s*<\/testcase>/u,
      );
    }
  },
);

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

test(
  'pytest listing and run sharing an external cache_dir keep checkout clean, preserve pre-existing cache_dir, and agree under --lf',
  { skip },
  (t) => {
    const seededLastFailed = '{"tests/test_cache.py::test_second": true}\n';
    const root = project(t, {
      'pyproject.toml': [
        '[tool.pytest.ini_options]',
        'cache_dir = ".custom_cache"',
        'filterwarnings = ["error"]',
        'addopts = "--lf"',
      ].join('\n'),
      '.custom_cache/v/cache/lastfailed': seededLastFailed,
      'tests/test_cache.py': [
        'def test_uses_cache_fixture(cache):',
        '    cache.set("k", 42)',
        '    assert cache.get("k", None) == 42',
        '',
        'def test_second():',
        '    assert True',
      ].join('\n'),
    });
    const external = realpathSync(mkdtempSync(join(tmpdir(), 'temrax pytest cache ')));
    t.after(() => rmSync(external, { recursive: true, force: true }));
    const cacheDir = join(external, 'pytest.cache');
    const externalXml = join(external, 'pytest.xml');
    const listing = pytestListing(report)!;
    const listed = spawnSync(python!, [...listing.args, '-o', `cache_dir=${cacheDir}`], {
      cwd: root,
      env: environment(),
    });
    assert.equal(listed.status, 0, listed.stderr.toString());
    assert.equal(existsSync(join(root, '.pytest_cache')), false);
    const ran = spawnSync(
      python!,
      [
        '-B',
        '-m',
        'pytest',
        '--rootdir=.',
        `--junitxml=${externalXml}`,
        '-o',
        `cache_dir=${cacheDir}`,
      ],
      { cwd: root, env: environment() },
    );
    assert.equal(ran.status, 0, ran.stdout.toString() + '\n' + ran.stderr.toString());
    const runner = pytestRunner({ root });
    const step = identifyStep({
      label: 'pytest',
      class: 'test',
      testKind: 'pytest',
      runner: 'pytest',
      members: ['tests/test_cache.py'],
      command: pytestCommand(report),
      inputs: 'repository',
      outputs: [report],
      resources: [],
      needs: { window: false, capture: false },
      fixed: false,
      risks: [],
      criteria: [],
    });
    const inventory = runner.inventory(listed.stdout, step);
    const evidence = runner.read({
      report: readFileSync(externalXml),
      listing: listed.stdout,
      step,
      exit: ran.status,
    });
    assert.equal(
      inventory.reduce((sum, file) => sum + file.cases, 0),
      2,
    );
    assert.deepEqual(evidence.cases, { total: 2, passed: 2, failed: 0, skipped: 0 });
    assert.equal(existsSync(join(root, '.pytest_cache')), false);
    assert.equal(existsSync(join(root, 'tests', '__pycache__')), false);
    assert.equal(
      readFileSync(join(root, '.custom_cache', 'v', 'cache', 'lastfailed'), 'utf8'),
      seededLastFailed,
    );
    assert.equal(existsSync(cacheDir), true);
  },
);

test(
  'pytest listing with a conftest collection hook writing to config.cache leaves no .pytest_cache in the checkout',
  { skip },
  (t) => {
    const root = project(t, {
      'conftest.py': [
        'def pytest_configure(config):',
        '    config.cache.set("my_plugin/configured", True)',
        '',
        'def pytest_collection_finish(session):',
        '    session.config.cache.set("my_plugin/status", 1)',
      ].join('\n'),
      'tests/test_hook.py': 'def test_ok():\n    assert True\n',
    });
    const external = realpathSync(mkdtempSync(join(tmpdir(), 'temrax pytest hook ')));
    t.after(() => rmSync(external, { recursive: true, force: true }));
    const cacheDir = join(external, 'pytest.cache');
    const listing = pytestListing(report)!;
    const listed = spawnSync(python!, [...listing.args, '-o', `cache_dir=${cacheDir}`], {
      cwd: root,
      env: environment(),
    });
    assert.equal(listed.status, 0, listed.stderr.toString());
    assert.equal(existsSync(join(root, '.pytest_cache')), false);
    assert.equal(existsSync(join(root, '__pycache__')), false);
    assert.equal(existsSync(cacheDir), true);
  },
);
