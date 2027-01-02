import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
import { installationHint } from '../src/python-checkout.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { git } from './support/gate-world.ts';
import { commitAll, writeFiles } from './support/test-command.ts';
import { gitPath } from './support/world.ts';

const project = '[project]\nname = "Water-Meter"\n';
const moduleFile = 'src/water_meter/__init__.py';
function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-python-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  mkdirSync(root);
  git(root, ['init', '--quiet']);
  const head = commitAll(root, { 'pyproject.toml': project, [moduleFile]: 'value = 0\n' });
  const win = process.platform === 'win32';
  const prefix = join(dir, 'shared');
  writeFiles(prefix, { [win ? 'Scripts/python.exe' : 'bin/python']: 'must not run' });
  if (!win) chmodSync(join(prefix, 'bin/python'), 0o755);
  const site = join(prefix, win ? 'Lib' : 'lib/python3.13', 'site-packages');
  function planned(commandTool = 'python') {
    const bin = join(prefix, win ? 'Scripts' : 'bin');
    if (commandTool === 'pytest') {
      writeFiles(bin, { [win ? 'pytest.exe' : 'pytest']: 'must not run' });
      if (!win) chmodSync(join(bin, 'pytest'), 0o755);
    }
    const environment = { VIRTUAL_ENV: prefix, PATH: commandTool === 'pytest' ? bin : '' };
    const tool = resolveConfiguredCommand({
      candidate: { repository: root, git: gitPath() },
      host: { environment, node: process.execPath, platform: process.platform },
      environment,
      state: dir,
      head,
      tree: [moduleFile, 'pyproject.toml'],
      command: {
        name: 'tests',
        tool: commandTool,
        args: [
          ...(commandTool === 'pytest' ? [] : ['-m', 'pytest']),
          '--junitxml={reports}/pytest.xml',
        ],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    });
    return JSON.parse(tool.args[1]!).pythonFolders;
  }
  return { root, site, planned, dir };
}

test('an empty worktree names the installation of the checkout and tests for its manager', (t) => {
  const { root } = trial(t);
  const missing = () =>
    resolvePythonEnvironment({ repository: root, git: gitPath() }, {}, process.platform);
  assert.throws(missing, { code: 'missing_python', message: /install -e \. pytest/iu });
  writeFiles(root, { 'uv.lock': '' });
  assert.throws(missing, { code: 'missing_python', message: /uv sync/u });
});

test('a nested worktree maps its source once, only when tracked files differ', (t) => {
  const { root, site, planned } = trial(t);
  const other = join(root, 'nested');
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  writeFiles(site, {
    'active.pth': 'import never_run\n' + join(other, 'src') + '\n',
    'water_meter.dist-info/direct_url.json': editable(other),
  });
  writeFiles(other, { [moduleFile]: 'value = 0\r\n', 'src/water_meter/_version.py': 'generated' });
  assert.equal(planned(), undefined);
  writeFiles(other, { [moduleFile]: 'value = 1\n' });
  assert.deepEqual(planned(), ['src']);
  commitAll(root, { 'src/rate.txt': '10' });
  assert.deepEqual(planned(), ['src']);
});

test('a pytest launcher uses the editable from its own environment', (t) => {
  const { root, site, dir, planned } = trial(t);
  const other = join(dir, 'other');
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
  assert.equal(planned('pytest'), undefined);
  writeFiles(other, { [moduleFile]: 'value = 1\n' });
  assert.deepEqual(planned('pytest'), ['src']);
});

for (const side of ['here', 'there'])
  test('a finder skips src when it is a package ' + side, (t) => {
    const { root, site, dir, planned } = trial(t);
    const other = join(dir, 'other');
    git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
    writeFiles(site, { 'water_meter.dist-info/direct_url.json': editable(other) });
    writeFiles(other, { [moduleFile]: 'value = 1\n' });
    assert.deepEqual(planned(), ['src']);
    writeFiles(side === 'here' ? root : other, { 'src/__init__.py': '' });
    assert.equal(planned(), undefined);
  });

test('a setup.cfg alone cannot justify an editable pip install', (t) => {
  const { dir } = trial(t);
  writeFiles(dir, { 'setup.cfg': '[flake8]\n' });
  assert.equal(installationHint(dir), '');
  writeFiles(dir, { 'setup.py': 'from setuptools import setup\nsetup()\n' });
  assert.match(installationHint(dir), /pip install -e \. pytest/u);
});

for (const marker of ['setup.cfg', 'setup.py'])
  test('a nested project root with ' + marker + ' stays off the Python path', (t) => {
    const { root, site, dir, planned } = trial(t);
    const other = join(dir, 'other');
    commitAll(root, { ['backend/' + marker]: '', 'backend/types.py': 'value = 0\n' });
    git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
    writeFiles(site, { 'active.pth': join(other, 'backend') + '\n' });
    writeFiles(other, { 'backend/types.py': 'value = 1\n' });
    assert.equal(planned(), undefined);
  });

function editable(folder: string) {
  return JSON.stringify({ url: pathToFileURL(folder).href, dir_info: { editable: true } });
}

test('finder maps the same project in a separate clone and leaves a stranger alone', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  git(root, ['clone', '--quiet', '--no-local', root, other]);
  writeFiles(site, { 'water_meter.dist-info/direct_url.json': editable(other) });
  writeFiles(other, { [moduleFile]: 'value = 2\n' });
  assert.deepEqual(planned(), ['src']);
  writeFiles(other, { 'pyproject.toml': '[project]\nname="other"' });
  assert.equal(planned(), undefined);
});

for (const layout of ['copy', 'gone', 'strict'])
  test('editable project location: ' + layout, (t) => {
    const { root, site, planned, dir } = trial(t);
    const old = join(dir, 'other');
    if (layout === 'strict') git(root, ['clone', '--quiet', '--no-local', root, old]);
    if (layout !== 'gone')
      writeFiles(old, { 'pyproject.toml': project, [moduleFile]: 'value = 2\n' });
    const row = join(old, layout === 'strict' ? 'build/__editable__.water' : 'src');
    if (layout === 'strict') {
      mkdirSync(row, { recursive: true });
    }
    writeFiles(site, {
      'water_meter-1.0.dist-info/direct_url.json': editable(old),
      'active.pth': row + '\n',
    });
    assert.deepEqual(planned(), ['src']);
  });

for (const layout of ['worktree', 'copy'])
  test('a deleted module in this checkout differs from the editable ' + layout, (t) => {
    const { root, site, planned, dir } = trial(t);
    const other = join(dir, 'other');
    if (layout === 'worktree') git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
    else
      writeFiles(other, {
        'pyproject.toml': project,
        [moduleFile]: 'value = 0\n',
        'src/water_meter/__pycache__/generated.py': '',
        'src/water_meter/generated.txt': '',
      });
    writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
    assert.equal(planned(), undefined);
    const legacy = { 'src/water_meter/legacy.py': 'value = 1\n' };
    if (layout === 'worktree') commitAll(other, legacy);
    else writeFiles(other, legacy);
    assert.deepEqual(planned(), ['src']);
  });

test('a flat editable project cannot put types.py ahead of the standard library', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  commitAll(root, { 'types.py': 'value = 1\n' });
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  writeFiles(other, { 'types.py': 'value = 0\n' });
  writeFiles(site, { 'active.pth': other + '\n' });
  assert.equal(planned(), undefined);
});
