import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { checkPythonCheckout } from '../src/python-checkout.ts';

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

function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-python-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'change');
  const prefix = join(dir, 'shared');
  const old = join(dir, 'old checkout');
  const site = join(prefix, win ? 'Lib' : 'lib/python3.13', 'site-packages');
  const python = join(prefix, win ? 'Scripts/python.exe' : 'bin/python');
  put(python, 'must not run');
  put(join(root, 'pyproject.toml'), project);
  put(join(root, 'src/water_meter/__init__.py'), 'value = 0');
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
