import assert from 'node:assert/strict';
import child from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { dropLive, inCommand } from '@temrax/core';
import { ownsCondaFolder } from '../src/conda.ts';
import { resolveConfiguredCommand } from '../src/commands/profile.ts';
import { toolFindings } from '../src/doctor.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { pythonInProjectVenvNote } from '../src/python-init-note.ts';
import { installFixturePytest } from './support/conda.ts';

const command = {
  name: 'tests',
  tool: 'python',
  args: ['-B', '-m', 'pytest', '--junitxml={reports}/pytest.xml'],
  format: 'junit-xml' as const,
  reports: [{ files: '{reports}/pytest.xml' }],
};

function executable(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'must never run', { mode: 0o755 });
  return file;
}

function fixture(t: TestContext, platform: NodeJS.Platform = process.platform) {
  const root = mkdtempSync(join(tmpdir(), 'conda-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'project');
  mkdirSync(repository);
  const candidate = { repository, git: '' };
  const prefix = join(root, 'trial');
  const python = join(prefix, platform === 'win32' ? 'python.exe' : 'bin/python');
  const environment = { CONDA_PREFIX: prefix, CONDA_DEFAULT_ENV: 'trial', PATH: '' };
  const host = { platform, environment, node: process.execPath };
  type Answer = boolean | 'timeout' | 'unavailable';
  let owned: Answer = true;
  let next: Answer | undefined;
  const timeouts: number[] = [];
  if (process.platform === 'win32') {
    t.mock.method(
      child,
      'execFileSync',
      (file: string, _args: string[], options: { timeout: number }) => {
        if (/whoami\.exe$/iu.test(file)) return '"HOST\\user","S-1-5-21-1-2-3-1001"\r\n';
        assert.match(file, /(?:cscript|powershell)\.exe$/iu);
        timeouts.push(options.timeout);
        const answer = next ?? owned;
        next = undefined;
        if (answer === 'unavailable') throw Object.assign(new Error(prefix), { code: 'ENOENT' });
        if (answer === 'timeout') throw Object.assign(new Error(prefix), { code: 'ETIMEDOUT' });
        return answer ? 'True\r\n' : 'False\r\n';
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
  } else {
    const uid = process.getuid!();
    t.mock.method(process as Required<Pick<NodeJS.Process, 'getuid'>>, 'getuid', () =>
      owned ? uid : uid + 1,
    );
  }
  const select = (extra: Record<string, string> = {}) =>
    resolvePythonEnvironment(candidate, { ...environment, ...extra }, platform);
  const configured = (extra: Record<string, string> = {}, args = command.args) =>
    resolveConfiguredCommand({
      host: { ...host, environment: { ...environment, ...extra } },
      candidate,
      command: { ...command, args },
      head: '',
      tree: ['test_a.py'],
      environment: { PATH: extra.PATH ?? '' },
      state: root,
    });
  return {
    host,
    repository,
    prefix,
    python,
    select,
    configured,
    timeouts,
    ownership(first: Answer, later: Answer = first) {
      owned = later;
      next = first;
    },
  };
}

for (const platform of ['linux', 'darwin', 'win32'] as const) {
  test(`plain pytest selects active Conda on ${platform}, behind VIRTUAL_ENV and TEMRAX_PYTHON`, (t) => {
    const { python, prefix, select, configured } = fixture(t, platform);
    executable(python);
    installFixturePytest(prefix, platform);
    const venv = join(dirname(prefix), 'venv');
    const active = executable(
      join(venv, platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    );
    assert.equal(select({ VIRTUAL_ENV: venv }).executable, active);
    assert.equal(JSON.parse(configured({ VIRTUAL_ENV: venv }).args[1]!).start, active);
    assert.equal(select({ VIRTUAL_ENV: venv, TEMRAX_PYTHON: python }).executable, python);
    assert.equal(select().executable, python);
    assert.equal(JSON.parse(configured().args[1]!).start, python);
  });
}

test('without a project environment, even an activated base supplies its own pytest', (t) => {
  const { prefix, python, select, configured } = fixture(t);
  const env = { CONDA_DEFAULT_ENV: 'base' };
  executable(python);
  installFixturePytest(prefix);
  assert.equal(select(env).executable, python);
  assert.equal(JSON.parse(configured(env).args[1]!).start, python);
});

for (const name of ['base', 'trial']) {
  test(`Conda ${name} needs its own pytest and gives the install command`, (t) => {
    const { python, prefix, select, configured } = fixture(t);
    executable(python);
    const env = { CONDA_DEFAULT_ENV: name };
    for (const resolve of [select, configured]) {
      assert.throws(
        () => resolve(env),
        (error: Error) => {
          assert.match(error.message, /conda install pytest/u);
          assert.doesNotMatch(error.message, /venv/u);
          return true;
        },
      );
    }
    installFixturePytest(prefix);
    assert.equal(select(env).executable, python);
    assert.equal(JSON.parse(configured(env).args[1]!).start, python);
  });
}

test('custom Python commands can use a named environment without pytest, but not an empty base', (t) => {
  const { python, configured } = fixture(t);
  executable(python);
  const check = (name: string) => configured({ CONDA_DEFAULT_ENV: name }, ['-m', 'unittest']);
  assert.throws(() => check('base'), /conda install pytest/u);
  assert.equal(JSON.parse(check('trial').args[1]!).start, python);
  const script = configured({}, ['check.py', '-m', 'pytest']);
  assert.equal(JSON.parse(script.args[1]!).start, python);
  assert.throws(() => configured({}, ['-B', '-mpytest']), /conda install pytest/u);
});

test('init diagnoses the active Conda prefix even without a project venv or environment.yml', (t) => {
  const { host, python, prefix, repository } = fixture(t);
  executable(python);
  const note = (adapter: string) =>
    pythonInProjectVenvNote(host, repository, adapter, adapter === 'python' ? [] : [command]);
  for (const adapter of ['python', 'command'])
    assert.match(String(note(adapter)), /conda install pytest/u);
  installFixturePytest(prefix);
  for (const adapter of ['python', 'command']) assert.equal(note(adapter), null);
});

test('doctor checks both Python adapters without relying on PATH', (t) => {
  const { host, python, prefix, repository } = fixture(t);
  executable(python);
  const findings = (adapter: 'command' | 'python') =>
    toolFindings(host, { adapter, commands: adapter === 'command' ? [command] : [] }, repository);
  for (const adapter of ['command', 'python'] as const)
    assert.match(findings(adapter).hints.join(' '), /conda install pytest/u);
  installFixturePytest(prefix);
  for (const adapter of ['command', 'python'] as const)
    assert.deepEqual(findings(adapter), { missing: [], hints: [] });
});

test('a checkout prefix cannot fall back to a different Python on PATH', (t) => {
  const { repository, prefix, python, configured, select } = fixture(t);
  executable(python);
  const local = join(repository, 'trial');
  executable(join(local, process.platform === 'win32' ? 'python.exe' : 'bin/python'));
  installFixturePytest(local);
  assert.throws(() => select({ CONDA_PREFIX: local }), /Conda/u);
  assert.throws(() => configured({ CONDA_PREFIX: local, PATH: dirname(python) }), /Conda/u);
  installFixturePytest(prefix);
  assert.equal(JSON.parse(configured().args[1]!).start, python);
});

test(
  'Windows shares one owner decision per folder per run and stops after two timeouts',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { prefix, python, configured, select, ownership, timeouts } = fixture(t);
    executable(python);
    installFixturePytest(prefix);
    ownership('timeout');
    const timeout = {
      code: 'missing_python',
      message:
        'Temrax could not determine in time who owns the Conda folder. Run the command again.',
    };
    await inCommand(async () => {
      assert.throws(() => configured({ PATH: dirname(python) }), timeout);
      dropLive();
      assert.throws(() => select(), timeout);
      assert.deepEqual(timeouts, [15_000, 15_000]);
    });
    ownership(true);
    await inCommand(async () => {
      assert.equal(select().executable, python);
      assert.equal(JSON.parse(configured().args[1]!).start, python);
      const other = join(dirname(prefix), 'other');
      const next = executable(join(other, 'python.exe'));
      installFixturePytest(other);
      assert.equal(select({ CONDA_PREFIX: other }).executable, next);
      assert.deepEqual(timeouts, [15_000, 15_000, 15_000, 15_000]);
    });
    ownership(false);
    await inCommand(async () => {
      assert.throws(() => select(), /folder you own/);
      assert.throws(() => configured(), /folder you own/);
      assert.equal(timeouts.length, 5);
    });
  },
);

test(
  'Windows retries a cold Conda owner query only on timeout and needs an explicit yes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { prefix, python, configured, select, ownership, timeouts } = fixture(t);
    executable(python);
    installFixturePytest(prefix);
    ownership('timeout', true);
    await inCommand(async () => {
      assert.equal(select().executable, python);
      assert.equal(JSON.parse(configured().args[1]!).start, python);
      assert.deepEqual(timeouts, [15_000, 15_000]);
    });
    ownership('timeout', false);
    await inCommand(async () => {
      assert.throws(() => select(), /folder you own/);
      assert.equal(timeouts.length, 4);
    });
    ownership('unavailable', true);
    await inCommand(async () => {
      assert.equal(select().executable, python);
      assert.equal(timeouts.length, 6);
    });
    ownership('unavailable', 'unavailable');
    await inCommand(async () => {
      assert.throws(() => select(), /Windows did not report the folder owner/u);
      assert.equal(timeouts.length, 8);
    });
  },
);

test('a foreign-owned Conda folder is refused before using its Python', (t) => {
  const { prefix, python, configured, select, ownership } = fixture(t);
  executable(python);
  installFixturePytest(prefix);
  ownership(false);
  assert.throws(() => configured(), /own/u);
  assert.throws(() => select(), /own/u);
  ownership(true);
  assert.equal(JSON.parse(configured().args[1]!).start, python);
});

test('Conda accepts a local version link but refuses a link into the checkout', (t) => {
  const { prefix, python, select, repository, configured } = fixture(t, 'linux');
  const binary = executable(join(prefix, 'bin/python3.13'));
  try {
    symlinkSync('python3.13', python, 'file');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
      return t.skip('Creating a file symlink needs permission');
    throw error;
  }
  installFixturePytest(prefix, 'linux');
  assert.equal(select().executable, python);
  assert.equal(JSON.parse(configured().args[1]!).start, python);
  rmSync(binary);
  symlinkSync(executable(join(repository, 'python3.13')), binary, 'file');
  assert.throws(() => select(), { code: 'missing_python' });
  assert.throws(() => configured(), { code: 'missing_python' });
});

test(
  'Windows cscript owner check accepts own folder and refuses Administrator, foreign and unreadable folders',
  { skip: process.platform !== 'win32' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'conda-real-owner-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const own = join(root, 'own env äöü');
    mkdirSync(own);
    const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
    assert.equal(ownsCondaFolder(own), true);
    assert.equal(ownsCondaFolder(systemRoot), false);
    assert.equal(ownsCondaFolder(process.env['ProgramData'] ?? 'C:\\ProgramData'), false);
    const unreadable = join(systemRoot.slice(0, 3), 'System Volume Information');
    let unreadableResult: ReturnType<typeof ownsCondaFolder> | 'skipped' = 'skipped';
    try {
      unreadableResult = ownsCondaFolder(unreadable);
    } catch {
      // System Volume Information may reject stat/realpath with EPERM or be absent.
    }
    if (unreadableResult !== 'skipped') assert.notEqual(unreadableResult, true);
  },
);

test(
  'Windows falls back once to PowerShell when cscript or whoami is blocked, and reports unavailable if both fail',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'conda-fallback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repository = join(root, 'project');
    mkdirSync(repository);
    const prefix = join(root, 'trial');
    const python = executable(join(prefix, 'python.exe'));
    installFixturePytest(prefix, 'win32');
    const calls: string[] = [];
    let cscriptMode: 'eacces' | 'wsh-disabled' | 'false' = 'eacces';
    let psMode: 'true' | 'false' | 'eacces' = 'true';
    t.mock.method(child, 'execFileSync', (file: string) => {
      if (/whoami\.exe$/iu.test(file)) {
        calls.push('whoami');
        return '"HOST\\user","S-1-5-21-1-2-3-1001"\r\n';
      }
      if (/cscript\.exe$/iu.test(file)) {
        calls.push('cscript');
        if (cscriptMode === 'eacces') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (cscriptMode === 'wsh-disabled')
          return 'Windows Script Host access is disabled on this machine.\r\n';
        return 'False\r\n';
      }
      if (/powershell\.exe$/iu.test(file)) {
        calls.push('powershell');
        if (psMode === 'eacces') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return psMode === 'true' ? 'True\r\n' : 'False\r\n';
      }
      throw new Error('unexpected executable: ' + file);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const select = () =>
      resolvePythonEnvironment(
        { repository, git: '' },
        { CONDA_PREFIX: prefix, CONDA_DEFAULT_ENV: 'trial', PATH: '' },
        'win32',
      );

    // 1. Blocked cscript (EACCES) falls back once to PowerShell and selects owned Conda.
    cscriptMode = 'eacces';
    psMode = 'true';
    assert.equal(select().executable, python);
    assert.deepEqual(calls, ['whoami', 'cscript', 'powershell']);

    // 2. WSH disabled text on stdout falls back to PowerShell; foreign owner stays refused.
    calls.length = 0;
    cscriptMode = 'wsh-disabled';
    psMode = 'false';
    assert.throws(() => select(), /folder you own/u);
    assert.deepEqual(calls, ['whoami', 'cscript', 'powershell']);

    // 3. Definite False from cscript never calls PowerShell.
    calls.length = 0;
    cscriptMode = 'false';
    psMode = 'true';
    assert.throws(() => select(), /folder you own/u);
    assert.deepEqual(calls, ['whoami', 'cscript']);

    // 4. Both cscript and PowerShell blocked -> clear owner-unreported message, never selected.
    calls.length = 0;
    cscriptMode = 'eacces';
    psMode = 'eacces';
    assert.throws(() => select(), /Windows did not report the folder owner/u);
    assert.deepEqual(calls, ['whoami', 'cscript', 'powershell']);
  },
);
