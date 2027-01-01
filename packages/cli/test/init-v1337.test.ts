import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { renderTeamWorkflow } from '../src/init-team-template.ts';
import { resolveOptionalPythonEnvironment } from '../src/python-env.ts';
import { createInitPythonLookup, pythonInProjectVenvNote } from '../src/python-init-note.ts';
import { setupHint } from '../src/setup-hint.ts';
import { installFixturePytest } from './support/conda.ts';
import { commitAll } from './support/test-command.ts';
import { project } from './support/init-project.ts';
import { makeHost } from './support/world.ts';

// Custom python_files already causes `temrax init` on main to emit `adapter: "command"` with `tool: "python"`.
const customPythonFilesProject = {
  'pyproject.toml':
    '[project]\nname = "toy"\nversion = "0.1.0"\n[tool.pytest.ini_options]\npython_files = ["check_*.py"]\n',
  'requirements.txt': 'requests==2.32.0\n',
  'tests/check_stock.py': 'def test_stock():\n    assert True\n',
  '.gitignore': '.venv/\n',
};

function makeFakeExecutable(file: string): void {
  writeFileSync(file, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\n');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
}

test('V1.337 fault 1: init on command-mode tool:python does not emit false PATH hint when TEMRAX_PYTHON, VIRTUAL_ENV, or .venv is valid', async (t) => {
  const { root: outside } = makeHost(t);
  const fakePy = join(outside, process.platform === 'win32' ? 'python.exe' : 'python3');
  makeFakeExecutable(fakePy);

  const extVenv = join(outside, 'ext-venv');
  const extBin = join(extVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(extBin, { recursive: true });
  makeFakeExecutable(join(extBin, process.platform === 'win32' ? 'python.exe' : 'python'));

  // End-to-end `temrax init` with TEMRAX_PYTHON and empty PATH on a real command-mode Python repo.
  const repoEnv = project(t, customPythonFilesProject);
  const { host: hostEnv, lines: envLines } = makeHost(t);
  const envExit = await run(['init', '--repository', repoEnv.folder], {
    ...hostEnv,
    environment: { PATH: '', TEMRAX_PYTHON: fakePy },
  });
  const envAnswer = JSON.parse(envLines.at(-1)!);
  assert.equal(envExit, 0, JSON.stringify(envAnswer));
  assert.equal(envAnswer.stack, 'command');
  assert.equal(envAnswer.commands?.[0]?.tool, 'python');
  assert.equal(envAnswer.hint, undefined, `unexpected false hint: ${envAnswer.hint}`);

  // End-to-end `temrax init` with external VIRTUAL_ENV and empty PATH.
  const repoVirtualEnv = project(t, customPythonFilesProject);
  const { host: hostVe, lines: veLines } = makeHost(t);
  const veExit = await run(['init', '--repository', repoVirtualEnv.folder], {
    ...hostVe,
    environment: { PATH: '', VIRTUAL_ENV: extVenv },
  });
  const veAnswer = JSON.parse(veLines.at(-1)!);
  assert.equal(veExit, 0, JSON.stringify(veAnswer));
  assert.equal(veAnswer.stack, 'command');
  assert.equal(veAnswer.hint, undefined, `unexpected false hint: ${veAnswer.hint}`);

  // End-to-end `temrax init` (first run editing .gitignore AND repeat run after commit) with untracked gitignored .venv and empty PATH.
  const repoVenv = project(t, customPythonFilesProject);
  const binDir = join(repoVenv.folder, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(repoVenv.folder, '.venv', 'pyvenv.cfg'), `home = ${outside}\n`);
  makeFakeExecutable(join(binDir, process.platform === 'win32' ? 'python.exe' : 'python'));
  const { host: hostVenv, lines: venvLines } = makeHost(t);
  const firstShown: string[] = [];
  const venvExit = await run(['init', '--repository', repoVenv.folder], {
    ...hostVenv,
    environment: { PATH: '' },
    terminal: () => ({
      show: (text: string) => firstShown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
  });
  const venvAnswer = JSON.parse(venvLines.at(-1)!);
  assert.equal(venvExit, 0, JSON.stringify(venvAnswer));
  assert.equal(venvAnswer.stack, 'command');
  assert.equal(
    venvAnswer.hint,
    undefined,
    `unexpected false hint on first init: ${venvAnswer.hint}`,
  );
  assert.match(firstShown.join('\n'), /Commit "\.gitignore" first/u);

  commitAll(repoVenv.folder, {});
  const repeatShown: string[] = [];
  const venvAgainExit = await run(['init', '--repository', repoVenv.folder], {
    ...hostVenv,
    environment: { PATH: '' },
    terminal: () => ({
      show: (text: string) => repeatShown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
  });
  const venvAgainAnswer = JSON.parse(venvLines.at(-1)!);
  assert.equal(venvAgainExit, 0, JSON.stringify(venvAgainAnswer));
  assert.equal(
    venvAgainAnswer.hint,
    undefined,
    `unexpected false hint on repeat init: ${venvAgainAnswer.hint}`,
  );
  assert.doesNotMatch(repeatShown.join('\n'), /Commit "\.gitignore" first/u);

  // Broken .venv (pyvenv.cfg with no interpreter binary) and empty PATH -> hint stays.
  const repoBrokenVenv = project(t, customPythonFilesProject);
  mkdirSync(join(repoBrokenVenv.folder, '.venv'), { recursive: true });
  writeFileSync(join(repoBrokenVenv.folder, '.venv', 'pyvenv.cfg'), `home = ${outside}\n`);
  const { host: hostBrokenVenv, lines: brokenVenvLines } = makeHost(t);
  const brokenVenvExit = await run(['init', '--repository', repoBrokenVenv.folder], {
    ...hostBrokenVenv,
    environment: { PATH: '' },
  });
  const brokenVenvAnswer = JSON.parse(brokenVenvLines.at(-1)!);
  assert.equal(brokenVenvExit, 0, JSON.stringify(brokenVenvAnswer));
  assert.match(String(brokenVenvAnswer.hint), /cannot find a usable "python" on its PATH/u);

  // End-to-end `temrax init` with external CONDA_PREFIX and empty PATH (Conda project).
  const condaDir = join(outside, 'conda-env');
  const condaBin = process.platform === 'win32' ? condaDir : join(condaDir, 'bin');
  installFixturePytest(condaDir);
  mkdirSync(condaBin, { recursive: true });
  makeFakeExecutable(join(condaBin, process.platform === 'win32' ? 'python.exe' : 'python'));
  const repoConda = project(t, {
    'environment.yml': 'name: toy\ndependencies:\n  - python=3.12\n  - pytest\n',
    'tests/test_stock.py': 'def test_stock():\n    assert True\n',
  });
  const { host: hostConda, lines: condaLines } = makeHost(t);
  const condaExit = await run(['init', '--repository', repoConda.folder], {
    ...hostConda,
    environment: { PATH: '', CONDA_PREFIX: condaDir },
  });
  const condaAnswer = JSON.parse(condaLines.at(-1)!);
  assert.equal(condaExit, 0, JSON.stringify(condaAnswer));
  assert.equal(condaAnswer.stack, 'command');
  assert.equal(condaAnswer.commands?.[0]?.tool, 'python');
  assert.equal(condaAnswer.hint, undefined, `unexpected false hint: ${condaAnswer.hint}`);

  // Valid counterpart 1: truly no Python anywhere -> hint stays.
  const bare = project(t, customPythonFilesProject);
  const { host: hostBare, lines: bareLines } = makeHost(t);
  const bareExit = await run(['init', '--repository', bare.folder], {
    ...hostBare,
    environment: { PATH: '' },
  });
  const bareAnswer = JSON.parse(bareLines.at(-1)!);
  assert.equal(bareExit, 0, JSON.stringify(bareAnswer));
  assert.equal(bareAnswer.stack, 'command');
  assert.match(String(bareAnswer.hint), /cannot find a usable "python" on its PATH/u);

  // Valid counterpart 2: broken TEMRAX_PYTHON (nonexistent) and empty PATH -> hint stays.
  const broken = setupHint(
    {
      platform: process.platform,
      environment: { PATH: '', TEMRAX_PYTHON: join(outside, 'does-not-exist-python') },
    },
    bare.folder,
    'command',
    bareAnswer.commands,
    [],
    { paths: Object.keys(customPythonFilesProject), read: () => null },
  );
  assert.match(String(broken), /cannot find a usable "python" on its PATH/u);
});

test('V1.337 fault 2: team workflow template creates venv and installs pytest for command-mode tool:python, leaving uv and tool:pytest unchanged', async (t) => {
  // Reachable on main today: custom python_files project produces command-mode `tool: "python"` with requirements.txt lacking pytest.
  const repo = project(t, customPythonFilesProject);
  const initRes = await repo.init();
  assert.equal(initRes.exit, 0, JSON.stringify(initRes.answer));
  assert.equal(initRes.answer.stack, 'command');
  assert.equal(repo.commands()[0]?.tool, 'python');

  const wf = renderTeamWorkflow({
    version: '1.5.0',
    stack: initRes.answer.stack,
    commands: repo.commands(),
    paths: Object.keys(customPythonFilesProject),
    root: repo.folder,
  });
  assert.match(wf, /python -m venv --copies "\$RUNNER_TEMP\/venv"/u);
  assert.match(
    wf,
    /"\$RUNNER_TEMP\/venv\/bin\/python" -m pip install -r requirements\.txt pytest/u,
  );
  assert.match(wf, /echo "VIRTUAL_ENV=\$RUNNER_TEMP\/venv" >> "\$GITHUB_ENV"/u);

  // Valid counterpart 1: uv project stays unchanged.
  const uvWf = renderTeamWorkflow({
    version: '1.5.0',
    stack: 'command',
    commands: [
      {
        name: 'pytest',
        tool: 'uv',
        args: ['run', '--offline', '--no-sync', 'python', '-B', '-m', 'pytest'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ],
    paths: ['pyproject.toml', 'uv.lock', 'tests/test_stock.py'],
  });
  assert.match(uvWf, /uv sync --frozen/u);
  assert.match(uvWf, /UV_PROJECT_ENVIRONMENT=\$RUNNER_TEMP\/uv-venv/u);
  assert.doesNotMatch(uvWf, /\$RUNNER_TEMP\/venv/u);

  // Valid counterpart 2: explicit `tool: "pytest"` keeps the simpler pip install block.
  const pytestToolWf = renderTeamWorkflow({
    version: '1.5.0',
    stack: 'command',
    commands: [
      {
        name: 'pytest',
        tool: 'pytest',
        args: ['--junitxml={reports}/pytest.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ],
    paths: ['requirements.txt', 'tests/test_stock.py'],
  });
  assert.match(pytestToolWf, /python -m pip install -r requirements\.txt\n/u);
  assert.doesNotMatch(pytestToolWf, /python -m venv --copies/u);
});

test('V1.337: setupHint and pythonInProjectVenvNote share Python resolution per tool and cwd without checking twice', (t) => {
  const { root: outside } = makeHost(t);
  const repo = project(t, customPythonFilesProject);
  const binDir = join(repo.folder, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(repo.folder, '.venv', 'pyvenv.cfg'), `home = ${outside}\n`);
  makeFakeExecutable(join(binDir, process.platform === 'win32' ? 'python.exe' : 'python'));
  // Simulate `init` editing .gitignore right before setupHint and pythonInProjectVenvNote run.
  writeFileSync(join(repo.folder, '.gitignore'), '.venv/\n.pytest_cache/\n');

  const commands = [
    {
      name: 'pytest-a',
      tool: 'python',
      cwd: '.',
      args: ['-B', '-m', 'pytest'],
      format: 'junit-xml' as const,
      reports: [{ files: '{reports}/a.xml' }],
    },
    {
      name: 'pytest-b',
      tool: 'python',
      cwd: '.',
      args: ['-B', '-m', 'pytest', 'tests'],
      format: 'junit-xml' as const,
      reports: [{ files: '{reports}/b.xml' }],
    },
    {
      name: 'pytest-sub',
      tool: 'python',
      cwd: 'pkg',
      args: ['-B', '-m', 'pytest'],
      format: 'junit-xml' as const,
      reports: [{ files: '{reports}/sub.xml' }],
    },
  ];
  const presetProject = { paths: Object.keys(customPythonFilesProject), read: () => null };
  const host = { platform: process.platform, environment: { PATH: '' } };

  // Refusal path (`python_env_unignored`): cached across duplicate commands and both consumers.
  const refusalCalls: string[] = [];
  const refusalLookup = createInitPythonLookup(
    host,
    repo.folder,
    (candidate, env, platform, opt) => {
      refusalCalls.push(`${opt?.toolName}:${opt?.cwd}:${opt?.requiresPytest}`);
      return resolveOptionalPythonEnvironment(candidate, env, platform, opt);
    },
  );
  assert.equal(
    setupHint(host, repo.folder, 'command', commands, [], presetProject, refusalLookup),
    null,
  );
  const note = pythonInProjectVenvNote(host, repo.folder, 'command', commands, refusalLookup);
  assert.match(String(note), /Commit "\.gitignore" first/u);
  assert.deepEqual(refusalCalls, ['python:.:true', 'python:pkg:true']);

  // Resolved path (committed .gitignore): cached across duplicate commands and both consumers.
  commitAll(repo.folder, {});
  const resolvedCalls: string[] = [];
  const resolvedLookup = createInitPythonLookup(
    host,
    repo.folder,
    (candidate, env, platform, opt) => {
      resolvedCalls.push(`${opt?.toolName}:${opt?.cwd}:${opt?.requiresPytest}`);
      return resolveOptionalPythonEnvironment(candidate, env, platform, opt);
    },
  );
  assert.equal(
    setupHint(host, repo.folder, 'command', commands, [], presetProject, resolvedLookup),
    null,
  );
  assert.equal(
    pythonInProjectVenvNote(host, repo.folder, 'command', commands, resolvedLookup),
    null,
  );
  assert.deepEqual(resolvedCalls, ['python:.:true', 'python:pkg:true']);

  // TEMRAX_PYTHON refusal path: checked once across both consumers.
  const overrideHost = {
    platform: process.platform,
    environment: { PATH: '', TEMRAX_PYTHON: join(outside, 'does-not-exist-python') },
  };
  const overrideCalls: string[] = [];
  const overrideLookup = createInitPythonLookup(
    overrideHost,
    repo.folder,
    (candidate, env, platform, opt) => {
      overrideCalls.push(`${opt?.toolName}:${opt?.cwd}:${opt?.requiresPytest}`);
      return resolveOptionalPythonEnvironment(candidate, env, platform, opt);
    },
  );
  assert.match(
    String(
      setupHint(overrideHost, repo.folder, 'command', commands, [], presetProject, overrideLookup),
    ),
    /cannot find a usable "python" on its PATH/u,
  );
  assert.match(
    String(pythonInProjectVenvNote(overrideHost, repo.folder, 'command', commands, overrideLookup)),
    /Set TEMRAX_PYTHON/u,
  );
  assert.equal(overrideCalls.length, 1);
});
