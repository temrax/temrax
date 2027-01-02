import { installFixturePytest } from './support/conda.ts';
import { gitPath } from './support/world.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { checkPythonCheckout as checkTracked } from '../src/python-checkout.ts';

function checkPythonCheckout(
  root: string,
  python: string,
  env: Record<string, string>,
  args?: readonly string[],
  tool?: string,
) {
  const tracked = () =>
    readdirSync(root, { recursive: true, encoding: 'utf8' }).map((path) =>
      path.replaceAll('\\', '/'),
    );
  checkTracked(root, python, env, tracked, args, tool);
}

test('an empty worktree names the installation of the checkout and tests for its manager', (t) => {
  const { root } = trial(t);
  const missing = () =>
    resolvePythonEnvironment({ repository: root, git: '' }, {}, process.platform);
  assert.throws(missing, { code: 'missing_python', message: /install -e \. pytest/iu });
  put(join(root, 'uv.lock'), '');
  assert.throws(missing, { code: 'missing_python', message: /uv sync/u });
});

test('a setting in a comment or a different config does not put src on the import path', (t) => {
  const { root, old, direct, check } = trial(t);
  direct(old);
  put(join(root, 'pyproject.toml'), project + '[tool.pytest.ini_options]\npythonpath=["src"]');
  put(join(root, 'pytest.ini'), '[pytest]\n# pythonpath = src\n');
  assert.throws(check, mismatch);
  put(join(root, 'pytest.ini'), '[pytest]\npythonpath =\n  src\n');
  check();
});

const win = process.platform === 'win32';
const args = ['-B', '-m', 'pytest', '--junitxml={reports}/pytest.xml'];
const mismatch = { code: 'python_checkout_mismatch' };
const project = '[project]\nname = "Water-Meter"\n';

function put(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode: 0o755 });
}

function trial(t: TestContext, layout = 'src') {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-python-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'change');
  const prefix = join(dir, 'shared');
  const old = join(dir, 'old checkout');
  const site = join(prefix, win ? 'Lib' : 'lib/python3.13', 'site-packages');
  const python = join(prefix, win ? 'Scripts/python.exe' : 'bin/python');
  put(python, 'must not run');
  put(join(root, 'pyproject.toml'), project);
  if (layout === 'src') put(join(root, 'src/water_meter/__init__.py'), 'value = 0');
  const direct = (path: string, editable = true, name = 'water_meter') =>
    put(
      join(site, name + '-1.0.dist-info/direct_url.json'),
      JSON.stringify({ url: pathToFileURL(path).href, dir_info: { editable } }),
    );
  const check = () => checkPythonCheckout(root, python, {});
  const configured = () => {
    const environment = { VIRTUAL_ENV: prefix, PATH: '' };
    return resolveConfiguredCommand({
      candidate: { repository: root, git: '' },
      host: { environment, node: process.execPath, platform: process.platform },
      environment,
      state: dir,
      head: '',
      tree: ['src/water_meter/__init__.py'],
      command: {
        name: 'tests',
        tool: 'python',
        args,
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    });
  };
  return { root, old, prefix, site, python, direct, check, configured };
}

test('an editable from a removed or existing checkout stops the command before it runs', (t) => {
  const { root, old, direct, configured } = trial(t);
  direct(old);
  assert.throws(configured, { ...mismatch, message: /old checkout.*venv.*pip install -e/u });
  put(join(old, 'src/water_meter/__init__.py'), 'value = 1');
  assert.throws(configured, mismatch);
  direct(root);
  assert.doesNotThrow(configured);
});

test('another distribution is a dependency and a matching editable is allowed', (t) => {
  const { root, old, direct, check, site } = trial(t);
  direct(old, true, 'other');
  put(join(old, 'pyproject.toml'), '[project]\nname="other"');
  put(join(site, 'other.pth'), join(old, 'src'));
  check();
  direct(root);
  check();
});

for (const [file, body] of [
  ['pytest.ini', '[pytest]\npythonpath = src'],
  ['pyproject.toml', project + '[tool.pytest.ini_options]\npythonpath = [\n  "src",\n]'],
  ['water_meter/__init__.py', 'value = 0'],
] as const)
  test('python -m pytest sees this checkout first via ' + file, (t) => {
    const { root, old, direct, check } = trial(t);
    direct(old);
    assert.throws(check, mismatch);
    put(join(root, file), body);
    check();
  });

for (const file of ['Water-Meter.egg-link', 'easy-install.pth', 'water_meter.pth']) {
  test('a plain path in ' + file + ' identifies the other checkout, never an import line', (t) => {
    const { root, old, site, check } = trial(t);
    put(join(old, 'pyproject.toml'), project);
    const row = (dir: string) =>
      file.endsWith('.pth') ? 'import ignored\n' + join(dir, 'src') + '\n' : dir + '\n.\n';
    put(join(site, file), row(old));
    assert.throws(check, mismatch);
    put(join(site, file), row(root));
    check();
  });
}

test('a fixed installation must still match the source in the same folder', (t) => {
  const { root, site, direct, check } = trial(t);
  direct(root, false);
  put(join(site, 'water_meter/__init__.py'), 'value = 0');
  put(join(site, 'water_meter/sub/meter.py'), 'total = 10\r\n');
  put(join(root, 'src/water_meter/sub/meter.py'), 'total = 10\n');
  check();
  put(join(root, 'src/water_meter/sub/meter.py'), 'total = 20\n');
  assert.throws(check, { ...mismatch, message: /"python -m pip install -e \."/u });
});

for (const [tool, key, cure] of [
  ['uv', 'UV_PROJECT_ENVIRONMENT', /uv sync/u],
  ['poetry', 'VIRTUAL_ENV', /poetry install/u],
  ['hatch', 'HATCH_ENV_TYPE_VIRTUAL_PATH', /hatch env create/u],
  ['python', 'CONDA_PREFIX', /conda create/u],
] as const)
  test(tool + ' checks the selected environment', (t) => {
    const { old, root, prefix, direct, python } = trial(t);
    const call = () =>
      checkPythonCheckout(
        root,
        python,
        { [key]: prefix },
        tool === 'python' ? args : ['run', 'python', ...args],
        tool,
      );
    direct(old);
    assert.throws(call, { ...mismatch, message: cure });
    direct(root);
    call();
  });

test('a removed Python module in a regular installation cannot supply missing checkout code', (t) => {
  const { root, site, direct, check } = trial(t);
  direct(root, false);
  put(join(site, 'water_meter/__init__.py'), 'value = 0');
  put(join(site, 'water_meter/billing.py'), 'total = 10');
  assert.throws(check, mismatch);
  put(join(root, 'src/water_meter/billing.py'), 'total = 10');
  check();
});

test('a distribution can omit checkout-only development modules', (t) => {
  const { root, site, direct, check } = trial(t);
  put(
    join(root, 'pyproject.toml'),
    project + '[tool.setuptools.packages.find]\nexclude = ["water_meter.devtools*"]\n',
  );
  put(join(root, 'src/water_meter/devtools/__init__.py'), '');
  put(join(site, 'water_meter/__init__.py'), 'value = 0');
  direct(root, false);
  check();
});

for (const [manager, variable] of [
  ['uv', 'UV_PROJECT_ENVIRONMENT'],
  ['poetry', 'VIRTUAL_ENV'],
  ['hatch', 'HATCH_ENV_TYPE_VIRTUAL_PATH'],
] as const)
  test(
    manager + ' run pytest checks the environment without assuming the working directory is first',
    (t) => {
      const { root, old, prefix, python, direct } = trial(t);
      const check = () =>
        checkPythonCheckout(root, python, { [variable]: prefix }, ['run', 'pytest', '-q'], manager);
      direct(old);
      assert.throws(check, mismatch);
      direct(root);
      check();
    },
  );

test('a fixture alone does not change imports, but a project can add its own folder', (t) => {
  const { root, old, check, direct } = trial(t);
  direct(old);
  put(join(old, 'src/water_meter/__init__.py'), 'value = 1');
  put(
    join(root, 'conftest.py'),
    'from pathlib import Path\nimport pytest\n@pytest.fixture\ndef destination(tmp_path: Path):\n    return tmp_path\n',
  );
  assert.throws(check, mismatch);
  put(join(root, 'conftest.py'), 'import site\nsite.addsitedir("lib")\n');
  check();
});

test('pytest needs a local import location for the package, not just the tests', (t) => {
  const { root, old, python, check, direct } = trial(t);
  direct(old);
  put(join(old, 'src/water_meter/__init__.py'), 'value = 1');
  put(join(root, 'pyproject.toml'), project + '[tool.pytest.ini_options]\npythonpath = ["tests"]');
  assert.throws(check, mismatch);
  const override = (folder: string) =>
    checkPythonCheckout(root, python, {}, [...args, '-o', 'pythonpath=' + folder]);
  override('./src');
  put(join(root, 'pytest.ini'), '[pytest]\npythonpath = tests ./src\n');
  check();
  assert.throws(() => override('tests'), mismatch);
  override(join(root, 'src'));
});

test('a test file after pytest is not a project launcher', (t) => {
  const { root, old, prefix, python, direct } = trial(t);
  direct(old);
  put(join(old, 'src/water_meter/__init__.py'), 'value = 1');
  const env = {
    UV_PROJECT_ENVIRONMENT: prefix,
    VIRTUAL_ENV: prefix,
    HATCH_ENV_TYPE_VIRTUAL_PATH: prefix,
  };
  for (const tool of ['python', 'uv', 'poetry', 'hatch']) {
    const start = tool === 'python' ? ['-m'] : ['run'];
    const run = () =>
      checkPythonCheckout(root, python, env, [...start, 'pytest', 'tests/test_cart.py'], tool);
    assert.throws(run, mismatch, tool);
    const launcher = tool === 'python' ? [] : ['run', 'python'];
    checkPythonCheckout(root, python, env, [...launcher, 'scripts/run.py', ...args], tool);
    direct(root);
    run();
    direct(old);
  }
});

test('a script, step PYTHONPATH or a root conftest leaves import selection to the project', (t) => {
  const { root, old, python, direct, check } = trial(t);
  direct(old);
  assert.throws(check, mismatch);
  checkPythonCheckout(root, python, {}, ['scripts/run_tests.py']);
  checkPythonCheckout(root, python, { PYTHONPATH: join(root, 'src') });
  put(join(root, 'conftest.py'), 'import sys\nsys.path.insert(0, "src")');
  check();
});

test('the tracked data and all Python modules decide whether an editable copy agrees', (t) => {
  const { root, old, direct, check } = trial(t);
  direct(old);
  for (const dir of [root, old]) {
    put(join(dir, 'src/water_meter/__init__.py'), 'value = 0');
    put(join(dir, 'src/water_meter/rate.dat'), '1');
  }
  check();
  put(join(old, 'src/water_meter/rate.dat'), '2');
  assert.throws(check, mismatch);
  put(join(old, 'src/water_meter/rate.dat'), '1');
  put(join(old, 'src/water_meter/removed.py'), 'stale');
  assert.throws(check, mismatch);
});

for (const second of [false, true])
  test(
    'RECORD identifies ' +
      (second ? 'a second package' : 'a differently named package') +
      ' without top_level.txt',
    (t) => {
      const { root, site, direct, check } = trial(t);
      const name = second ? 'water_meter' : 'acme_billing';
      if (!second) put(join(root, 'pyproject.toml'), '[project]\nname="acme-billing"');
      direct(root, false, name);
      const file = 'billing/__init__.py';
      put(
        join(site, name + '-1.0.dist-info/RECORD'),
        (second ? 'water_meter/__init__.py,,\n' : '') + file + ',,\n',
      );
      if (second) put(join(site, 'water_meter/__init__.py'), 'value = 0');
      put(join(site, file), 'total = 1');
      put(join(root, 'src', file), 'total = 2');
      assert.throws(check, mismatch);
      put(join(root, 'src', file), 'total = 1');
      check();
    },
  );

test('a flat import under a different distribution name wins with python -m', (t) => {
  const { root, site, old, direct, check, python } = trial(t, 'flat');
  put(join(root, 'pyproject.toml'), '[project]\nname="acme-billing"');
  put(join(root, 'billing/__init__.py'), 'local');
  put(join(root, 'tests/test_totals.py'), 'def test_total(): pass');
  put(join(site, '_editable.pth'), old + '\n');
  put(join(old, 'billing/__init__.py'), 'old');
  direct(old, true, 'acme_billing');
  put(join(site, 'acme_billing-1.0.dist-info/RECORD'), '_editable.pth,,\n');
  check();
  checkPythonCheckout(root, python, {}, ['scripts/tests.py']);
});

test('uv checks installed workspace members even when the root has no distribution', (t) => {
  const { root, old, python, prefix, direct } = trial(t);
  put(
    join(root, 'pyproject.toml'),
    '[tool.uv.workspace]\nmembers=[\n "libs/*",\n]\nexclude=["libs/other"]',
  );
  const member = join(root, 'libs/meter');
  put(join(member, 'pyproject.toml'), project);
  put(join(member, 'src/water_meter/__init__.py'), 'local');
  put(join(root, 'libs/other/pyproject.toml'), '[project]\nname="other"');
  direct(old, true, 'other');
  const run = () =>
    checkPythonCheckout(
      root,
      python,
      { UV_PROJECT_ENVIRONMENT: prefix },
      ['run', '--offline', '--no-sync', 'python', '-m', 'pytest'],
      'uv',
    );
  direct(join(old, 'libs/meter'));
  assert.throws(run, { ...mismatch, message: /uv sync --all-packages/u });
  direct(member);
  run();
});

test('the suggested Conda environment is accepted outside this checkout', (t) => {
  const { root, old, prefix, direct } = trial(t);
  const candidate = { repository: root, git: gitPath() };
  const select = (folder: string) => {
    put(join(folder, win ? 'python.exe' : 'bin/python'), 'not executed');
    installFixturePytest(folder);
    const env = { CONDA_PREFIX: folder };
    const python = resolvePythonEnvironment(candidate, env, process.platform);
    return () => checkPythonCheckout(root, python.executable, env);
  };
  assert.throws(() => select(join(root, 'inside')), { code: 'missing_python' });
  const check = select(prefix);
  direct(old);
  assert.throws(check, {
    ...mismatch,
    message: /outside this checkout.*conda create -p <new-folder>/u,
  });
  direct(root);
  check();
});

test('RECORD sees changed code in a namespace package without an initializer', (t) => {
  const { root, site, direct, check } = trial(t);
  const file = 'shared/billing/invoice.py';
  direct(root, false);
  put(join(site, 'water_meter-1.0.dist-info/RECORD'), '../../../outside.py,,\n' + file + ',,\n');
  put(join(site, file), 'total = 1');
  put(join(root, 'src', file), 'total = 2');
  assert.throws(check, mismatch);
  put(join(root, 'src', file), 'total = 1');
  check();
});

test('a shared tests package cannot hide the foreign editable source', (t) => {
  const { root, site, old, direct, check } = trial(t);
  put(join(root, 'pyproject.toml'), '[project]\nname="acme-billing"');
  for (const folder of [root, old]) {
    put(join(folder, 'tests/__init__.py'), '');
    put(join(folder, 'src/billing/__init__.py'), 'pass');
  }
  direct(old, true, 'acme_billing');
  put(join(site, '_editable.pth'), join(old, 'src') + '\n');
  assert.throws(check, mismatch);
  put(join(root, 'pytest.ini'), '[pytest]\npythonpath = src\n');
  check();
});
