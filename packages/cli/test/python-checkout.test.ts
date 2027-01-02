import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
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
  return { root, site, planned, dir, prefix };
}

const unix = { skip: process.platform === 'win32' };
test('a Conda compatibility link names the same Python library', unix, (t) => {
  const { root, site, planned, dir, prefix } = trial(t);
  const other = join(dir, 'other');
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
  symlinkSync('python3.13', join(prefix, 'lib/python3.1'));
  assert.equal(planned(), undefined);
  writeFiles(root, { [moduleFile]: 'value = 1\n' });
  assert.deepEqual(planned(), ['src']);
});

for (const tool of ['python', 'pytest'])
  test('two distinct Python libraries need a matching interpreter for ' + tool, unix, (t) => {
    const { site, planned, dir, prefix } = trial(t);
    const other = join(dir, 'other');
    writeFiles(other, { 'pyproject.toml': project, [moduleFile]: 'value = 1\n' });
    writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
    mkdirSync(join(prefix, 'lib/python3.12/site-packages'), { recursive: true });
    assert.equal(planned(tool), undefined);
    const python = join(prefix, 'bin/python');
    renameSync(python, python + '3.13');
    symlinkSync('python3.13', python);
    writeFiles(prefix, { 'pyvenv.cfg': 'home = ' + join(prefix, 'bin') + '\n' });
    assert.deepEqual(planned(tool), ['src']);
    writeFiles(other, { [moduleFile]: 'value = 0\n' });
    assert.equal(planned(tool), undefined);
  });

test('a project at the checkout root wins over a fixture with the same name', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  git(root, ['clone', '--quiet', '--no-local', root, other]);
  writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
  commitAll(root, { 'tests/pyproject.toml': project, ['tests/' + moduleFile]: 'value = 1\n' });
  assert.equal(planned(), undefined);
  writeFiles(root, { [moduleFile]: 'value = 2\n' });
  assert.deepEqual(planned(), ['src']);
});

test('equally near projects do not decide the import folder of a separate copy', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  writeFiles(other, { 'pyproject.toml': project, [moduleFile]: 'value = 1\n' });
  writeFiles(site, { 'active.pth': join(other, 'src') + '\n' });
  commitAll(root, {
    'pyproject.toml': '[project]\nname = "other"\n',
    'one/pyproject.toml': project,
    ['one/' + moduleFile]: 'value = 0\n',
    'two/pyproject.toml': project,
    ['two/' + moduleFile]: 'value = 0\n',
  });
  assert.equal(planned(), undefined);
});

test('an untracked build folder leaves the editable import name in use', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  const build = 'build/__editable__.water_meter';
  for (const path of [root, other]) writeFiles(join(path, build), { 'water_meter.py': '' });
  writeFiles(site, {
    'active.pth': join(other, build) + '\n',
    'water_meter.dist-info/direct_url.json': editable(other),
    'water_meter.dist-info/top_level.txt': 'water_meter\n',
  });
  assert.equal(planned(), undefined);
  writeFiles(root, { [moduleFile]: 'value = 1\n' });
  assert.deepEqual(planned(), ['src']);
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

for (const regular of [false, true])
  test('a package named src beside an installed library, regular = ' + regular, (t) => {
    const { root, site, dir, planned } = trial(t);
    const other = join(dir, 'other');
    commitAll(root, {
      'src/mylib.py': 'value = 7\n',
      ...(regular ? { 'src/__init__.py': '' } : {}),
    });
    git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
    writeFiles(site, {
      'mylib.py': 'value = 7\n',
      'water_meter.dist-info/direct_url.json': editable(other),
      'water_meter.dist-info/top_level.txt': 'src\n',
    });
    commitAll(root, { 'src/mylib.py': 'value = 8\n' });
    assert.equal(planned(), undefined);
  });

test('a finder needs an import name under src from the same installation', (t) => {
  const { root, site, dir, planned } = trial(t);
  const other = join(dir, 'other');
  git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
  commitAll(root, { 'src/wheel_meter.py': 'value = 8\n' });
  const names = 'water_meter.dist-info/top_level.txt';
  writeFiles(site, {
    'water_meter.dist-info/direct_url.json': editable(other),
    'unrelated.dist-info/top_level.txt': 'water_meter\n',
  });
  assert.equal(planned(), undefined);
  writeFiles(site, { [names]: 'absent\n' });
  assert.equal(planned(), undefined);
  writeFiles(site, { [names]: 'absent\r\nwheel_meter\r\n' });
  assert.deepEqual(planned(), ['src']);
  writeFiles(other, { 'src/old_meter.py': 'value = 7\n' });
  writeFiles(site, { [names]: 'old_meter\n' });
  assert.deepEqual(planned(), ['src']);
  writeFiles(site, { [names]: 'water_meter\n' });
  assert.deepEqual(planned(), ['src']);
});

const projectMarkers = [
  ['none', '', '', false],
  ['ruff', 'pyproject.toml', '[tool.ruff]\nline-length = 88\n', false],
  ['pytest', 'pyproject.toml', '[tool.pytest.ini_options]\n', false],
  ['empty', 'pyproject.toml', '', false],
  ['project', 'pyproject.toml', '[project]\n', true],
  ['poetry', 'pyproject.toml', '[tool.poetry]\n', true],
  ['build', 'pyproject.toml', '[build-system]\n', true],
  ['setuptools', 'pyproject.toml', '[tool.setuptools]\n', true],
  ['flake8', 'setup.cfg', '[flake8]\nmax-line-length = 88\n', false],
  ['unnamed', 'setup.cfg', '[metadata]\nversion = 1\n[other]\nname = tool\n', false],
  ['named', 'setup.cfg', '[metadata]\nname = backend\n', true],
  ['setup.py', 'setup.py', '', true],
] as const;

for (const folder of ['src', 'backend'])
  for (const [label, marker, contents, projectRoot] of projectMarkers)
    test(`editable folder ${folder} with ${label}`, (t) => {
      const { root, site, dir, planned } = trial(t);
      const other = join(dir, 'other');
      const source = folder + '/water_meter/__init__.py';
      commitAll(root, {
        [source]: 'value = 7\n',
        ...(marker ? { [folder + '/' + marker]: contents } : {}),
      });
      git(root, ['worktree', 'add', '--quiet', '--detach', other, 'HEAD']);
      writeFiles(site, { 'active.pth': join(other, folder) + '\n' });
      commitAll(root, { [source]: 'value = 8\n' });
      assert.deepEqual(planned(), projectRoot ? undefined : [folder]);
    });

function editable(folder: string) {
  return JSON.stringify({ url: pathToFileURL(folder).href, dir_info: { editable: true } });
}

test('finder maps the same project in a separate clone and leaves a stranger alone', (t) => {
  const { root, site, planned, dir } = trial(t);
  const other = join(dir, 'other');
  git(root, ['clone', '--quiet', '--no-local', root, other]);
  writeFiles(site, {
    'water_meter.dist-info/direct_url.json': editable(other),
    'water_meter.dist-info/top_level.txt': 'water_meter\n',
  });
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
      'water_meter-1.0.dist-info/top_level.txt': 'water_meter\n',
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
