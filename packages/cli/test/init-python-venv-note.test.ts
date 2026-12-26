// V1.192 Step (A): `temrax init` immediately warns when a plain Python project has an active
// `VIRTUAL_ENV` inside the checkout or an in-project `.venv/` / `venv/` without an external venv,
// printing the two commands that work today without exposing host paths.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { pythonInProjectVenvNote } from '../src/python-init-note.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function setupProject(
  t: TestContext,
  files: Files,
  options: {
    readonly extraEnv?: (
      folder: string,
      root: string,
    ) => Readonly<Record<string, string | undefined>>;
    readonly untracked?: Readonly<Record<string, string>>;
  } = {},
) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  for (const [rel, content] of Object.entries(options.untracked ?? {})) {
    const full = join(folder, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  const shown: string[] = [];
  const env: Record<string, string | undefined> = { ...host.environment };
  delete env['VIRTUAL_ENV'];
  delete env['TEMRAX_PYTHON'];
  if (options.extraEnv) Object.assign(env, options.extraEnv(folder, root));
  const testHost = {
    ...host,
    environment: env,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => assert.fail('setup never prompts'),
    }),
  };
  return {
    root,
    folder,
    shown,
    platform: host.platform,
    async init(...args: string[]) {
      const exit = await run(['init', '--repository', folder, ...args], testHost);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
  };
}

const PLAIN_PYTHON: Files = {
  'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
  'tests/test_demo.py': 'def test_ok():\n    assert True\n',
};

const expectedTwoLines = (platform: NodeJS.Platform) =>
  platform === 'win32'
    ? /"python -m venv \.\.\\venv" and "\.\.\\venv\\Scripts\\activate"/u
    : /"python3 -m venv \.\.\/venv" and "source \.\.\/venv\/bin\/activate"/u;

test('V1.192 Step A: init warns when active VIRTUAL_ENV lies inside a plain Python checkout', async (t) => {
  const world = setupProject(t, PLAIN_PYTHON, {
    untracked: { 'custom-env/pyvenv.cfg': 'home = /usr/bin\n' },
    extraEnv: (folder) => ({ VIRTUAL_ENV: join(folder, 'custom-env') }),
  });
  const res = await world.init();
  assert.equal(res.exit, EXIT.passed, JSON.stringify(res.answer));
  const output = world.shown.join('\n');
  assert.match(output, /custom-env\//u);
  assert.match(output, expectedTwoLines(world.platform));
  assert.ok(!output.includes(world.folder), 'never prints host path');
});

test('V1.192 Step A: init warns on untracked .venv/ or venv/ with pyvenv.cfg and formats both POSIX and Windows lines', async (t) => {
  const dotVenv = setupProject(t, PLAIN_PYTHON, {
    untracked: { '.venv/pyvenv.cfg': 'home = /usr/bin\n' },
  });
  const res1 = await dotVenv.init();
  assert.equal(res1.exit, EXIT.passed, JSON.stringify(res1.answer));
  assert.match(dotVenv.shown.join('\n'), /\.venv\//u);
  assert.match(dotVenv.shown.join('\n'), expectedTwoLines(dotVenv.platform));
  assert.ok(!dotVenv.shown.join('\n').includes(dotVenv.folder));

  const namedVenv = setupProject(t, PLAIN_PYTHON, {
    untracked: { 'venv/pyvenv.cfg': 'home = /usr/bin\n' },
  });
  const res2 = await namedVenv.init();
  assert.equal(res2.exit, EXIT.passed, JSON.stringify(res2.answer));
  assert.match(namedVenv.shown.join('\n'), /venv\//u);

  const posixNote = pythonInProjectVenvNote(
    { platform: 'linux', environment: {} },
    dotVenv.folder,
    'python',
    [],
  );
  assert.match(
    posixNote ?? '',
    /"python3 -m venv \.\.\/venv" and "source \.\.\/venv\/bin\/activate"/u,
  );
  const winNote = pythonInProjectVenvNote(
    { platform: 'win32', environment: {} },
    namedVenv.folder,
    'python',
    [],
  );
  assert.match(winNote ?? '', /"python -m venv \.\.\\venv" and "\.\.\\venv\\Scripts\\activate"/u);
});

test('V1.192 Step A: init warns on tool: python command stack, stays silent for external VIRTUAL_ENV and non-Python commands', async (t) => {
  const mixed = setupProject(
    t,
    {
      'pyproject.toml': '[project]\nname = "mixed"\n',
      'tests/test_py.py': 'def test_ok():\n    assert True\n',
      'go.mod': 'module example.com/mixed\n\ngo 1.22\n',
      'sum_test.go': 'package mixed\nimport "testing"\nfunc TestOk(t *testing.T) {}\n',
    },
    {
      untracked: { '.venv/pyvenv.cfg': 'home = /usr/bin\n' },
    },
  );
  const mixedRes = await mixed.init();
  assert.equal(mixedRes.exit, EXIT.passed, JSON.stringify(mixedRes.answer));
  assert.equal(mixedRes.answer.stack, 'command');
  assert.match(mixed.shown.join('\n'), /\.venv\//u);
  assert.match(mixed.shown.join('\n'), expectedTwoLines(mixed.platform));

  // External VIRTUAL_ENV outside checkout -> no warning even if an old .venv sits inside.
  const extWorld = setupProject(t, PLAIN_PYTHON, {
    untracked: { '.venv/pyvenv.cfg': 'home = /usr/bin\n' },
    extraEnv: (_folder, root) => {
      const extDir = join(root, 'outside-venv');
      mkdirSync(extDir, { recursive: true });
      writeFileSync(join(extDir, 'pyvenv.cfg'), 'home = /usr/bin\n');
      return { VIRTUAL_ENV: extDir };
    },
  });
  const extRes = await extWorld.init();
  assert.equal(extRes.exit, EXIT.passed, JSON.stringify(extRes.answer));
  assert.doesNotMatch(extWorld.shown.join('\n'), /does not run a virtual environment/u);

  // Plain Python project with no in-project venv -> no warning.
  const cleanPy = setupProject(t, PLAIN_PYTHON);
  const cleanRes = await cleanPy.init();
  assert.equal(cleanRes.exit, EXIT.passed, JSON.stringify(cleanRes.answer));
  assert.doesNotMatch(cleanPy.shown.join('\n'), /does not run a virtual environment/u);

  // Non-python test tool (e.g. uv) -> no warning even when .venv sits inside.
  const uvCmd = setupProject(t, PLAIN_PYTHON, {
    untracked: { '.venv/pyvenv.cfg': 'home = /usr/bin\n' },
  });
  const uvRes = await uvCmd.init(
    '--test-command',
    'uv run --offline --no-sync python -B -m pytest --junitxml={reports}/pytest.xml',
    '--test-reports',
    '{reports}/pytest.xml',
  );
  assert.equal(uvRes.exit, EXIT.passed, JSON.stringify(uvRes.answer));
  assert.doesNotMatch(uvCmd.shown.join('\n'), /does not run a virtual environment/u);
});
