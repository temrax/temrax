// Unit tests for owner-approved in-project Python virtual environments (V1.192 Step B, #542):
// untracked, committed-gitignored, regular pyvenv.cfg with external home, active or sole venv,
// named in results, specific refusal per broken condition, and clean worktree refusal without
// falling back to system Python on PATH.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { commandTool } from '../src/commands/adapter.ts';
import { commandProfile } from '../src/commands/profile.ts';
import { toolFindings } from '../src/doctor.ts';
import { createInitPythonLookup } from '../src/python-init-note.ts';
import type { Host } from '../src/host.ts';
import { resolveOptionalPythonEnvironment, resolvePythonEnvironment } from '../src/python-env.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { installFixturePytest } from './support/conda.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

function tempRoot(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-py-venv-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeBasePython(parent: string): { readonly dir: string; readonly exe: string } {
  const dir = join(parent, 'external-python-home');
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(exe, '#!/bin/sh\necho base\n', { mode: 0o755 });
  return { dir, exe };
}

function makeVenv(
  venvDir: string,
  base: { readonly dir: string; readonly exe: string },
  options: {
    readonly symlink?: boolean;
    readonly home?: string | null;
    readonly selfHide?: boolean;
  } = {},
): { readonly dir: string; readonly exe: string; readonly cfg: string } {
  const binDir = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  const exe = join(binDir, process.platform === 'win32' ? 'python.exe' : 'python');
  const cfg = join(venvDir, 'pyvenv.cfg');
  if (options.home !== null) {
    writeFileSync(
      cfg,
      `home = ${options.home ?? base.dir}\ninclude-system-site-packages = false\n`,
    );
  }
  if (options.selfHide) {
    writeFileSync(join(venvDir, '.gitignore'), '# Created by venv\n*\n');
  }
  if (options.symlink) {
    symlinkSync(base.exe, exe, 'file');
  } else {
    writeFileSync(exe, '#!/bin/sh\necho venv\n', { mode: 0o755 });
  }
  return { dir: venvDir, exe, cfg };
}

function makeRepo(
  parent: string,
  name: string,
  files: Readonly<Record<string, string>>,
): { readonly repository: string; readonly git: string; readonly head: string } {
  const repo = join(parent, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Example']);
  git(repo, ['config', 'user.email', 'example@users.noreply.github.com']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'Initial commit']);
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  return { repository: repo, git: gitPath(), head };
}

const PY_COMMAND_CONFIG = JSON.stringify({
  schemaVersion: 10,
  evidence: {
    verify: { effectLevel: 'required' },
    stack: {
      adapter: 'command',
      commands: [
        {
          name: 'pytest',
          tool: 'python',
          args: ['-B', '-m', 'pytest', '--junitxml={reports}/pytest.xml'],
          format: 'junit-xml',
          reports: [{ files: '{reports}/pytest.xml' }],
        },
      ],
      environment: ['VIRTUAL_ENV', 'CONDA_PREFIX'],
    },
  },
  mergeGovernance: { gate: { effectLevel: 'required' } },
});

const hostFor = (
  environment: Readonly<Record<string, string | undefined>>,
): Pick<Host, 'platform' | 'environment' | 'node'> => ({
  platform: process.platform,
  environment,
  node: process.execPath,
});

test('an automatically activated Conda base never displaces the sole project environment', (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const repo = makeRepo(root, 'app', { '.gitignore': '.venv/\n' });
  const venv = makeVenv(join(repo.repository, '.venv'), base);
  const prefix = join(root, 'conda');
  const python = join(prefix, process.platform === 'win32' ? 'python.exe' : 'bin/python');
  mkdirSync(dirname(python), { recursive: true });
  writeFileSync(python, '#!/bin/sh\necho conda\n', { mode: 0o755 });
  const host = hostFor({ CONDA_PREFIX: prefix, CONDA_DEFAULT_ENV: 'base' });

  const checked = resolvePythonEnvironment(repo, host.environment, process.platform);
  assert.equal(checked.executable, venv.exe);
  assert.deepEqual(checked.files, [venv.cfg]);
  assert.deepEqual(createInitPythonLookup(host, repo.repository).resolve('python', '.', true), {
    outcome: 'resolved',
    environment: checked,
  });
  assert.deepEqual(toolFindings(host, { adapter: 'python' }, repo.repository), {
    missing: [],
    hints: [],
  });
});

test('V1.192 Step B: accepts untracked committed-gitignored in-project venv (active or sole) for both adapter and command stacks', async (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const repo = makeRepo(root, 'app', {
    '.gitignore': '__pycache__/\n.venv\n',
    'temrax.config.json': PY_COMMAND_CONFIG,
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
  });
  const venv = makeVenv(join(repo.repository, '.venv'), base, { selfHide: true });

  // Active VIRTUAL_ENV inside checkout
  const active = resolvePythonEnvironment(repo, { VIRTUAL_ENV: venv.dir }, process.platform, {
    head: repo.head,
  });
  assert.equal(active.executable, venv.exe);
  assert.deepEqual(active.files, [venv.cfg]);
  assert.equal(active.projectEnvironment, '.venv/');

  // Sole auto-discovered venv when VIRTUAL_ENV is unset
  const sole = resolvePythonEnvironment(repo, {}, process.platform, { head: repo.head });
  assert.equal(sole.executable, venv.exe);
  assert.deepEqual(sole.files, [venv.cfg]);
  assert.equal(sole.projectEnvironment, '.venv/');

  // Command stack (`tool: "python"`) uses the validated in-project venv, binds pyvenv.cfg, and names `.venv/`.
  const configuration = await checkedBase(repo, repo.head);
  const profile = await commandProfile({
    host: hostFor({ PATH: process.env['PATH'], VIRTUAL_ENV: venv.dir }),
    candidate: repo,
    configuration,
    base: repo.head,
    tools: new Map(),
    state: join(root, 'state'),
  });
  assert.deepEqual(profile.pythonEnvironments, ['.venv/']);
  const tool = profile.tools.get(commandTool('pytest'));
  assert.ok(tool);
  assert.deepEqual(tool.files, [venv.cfg, realpathSync.native(venv.exe)]);
  const runnable = JSON.parse(tool.args[1]!);
  assert.equal(runnable.start, venv.exe);
});

test('V1.192 Step B: refuses tracked in-project venv (HEAD tree and staged index) with python_env_tracked', (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);

  // Case 1: tracked in HEAD (even when .gitignore ignores .venv/, force-added files remain tracked)
  const committed = makeRepo(root, 'tracked-head', {
    '.gitignore': '.venv/\n',
  });
  const committedVenv = makeVenv(join(committed.repository, '.venv'), base);
  writeFileSync(join(committedVenv.dir, 'marker.txt'), 'committed\n');
  git(committed.repository, ['add', '-f', '.venv/marker.txt']);
  git(committed.repository, ['commit', '--quiet', '-m', 'Track venv file']);
  const committedHead = git(committed.repository, ['rev-parse', 'HEAD']).trim();
  for (const env of [{ VIRTUAL_ENV: committedVenv.dir }, {}] as const) {
    assert.throws(
      () => resolvePythonEnvironment(committed, env, process.platform, { head: committedHead }),
      { code: 'python_env_tracked', message: /tracked by Git/u },
    );
  }

  // Case 2: staged in index via git add -f
  const staged = makeRepo(root, 'tracked-staged', { '.gitignore': '.venv/\n' });
  const stagedVenv = makeVenv(join(staged.repository, '.venv'), base);
  git(staged.repository, ['add', '-f', '.venv/pyvenv.cfg']);
  assert.throws(
    () =>
      resolvePythonEnvironment(staged, { VIRTUAL_ENV: stagedVenv.dir }, process.platform, {
        head: staged.head,
      }),
    { code: 'python_env_tracked' },
  );
});

test('V1.192 Step B: refuses unignored, self-hiding-only, info/exclude-only, and uncommitted-.gitignore venvs with python_env_unignored', (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);

  // Case 1: self-hiding .venv/.gitignore (*) alone without root .gitignore
  const selfOnly = makeRepo(root, 'self-only', { 'README.md': 'hi\n' });
  const selfVenv = makeVenv(join(selfOnly.repository, '.venv'), base, { selfHide: true });
  assert.throws(
    () => resolvePythonEnvironment(selfOnly, { VIRTUAL_ENV: selfVenv.dir }, process.platform),
    { code: 'python_env_unignored', message: /committed \.gitignore/u },
  );

  // Case 2: .git/info/exclude only (not part of the committed project)
  const excludeOnly = makeRepo(root, 'exclude-only', { '.gitignore': '__pycache__/\n' });
  writeFileSync(join(excludeOnly.repository, '.git', 'info', 'exclude'), '.venv/\n');
  const excludeVenv = makeVenv(join(excludeOnly.repository, '.venv'), base);
  assert.throws(
    () => resolvePythonEnvironment(excludeOnly, { VIRTUAL_ENV: excludeVenv.dir }, process.platform),
    { code: 'python_env_unignored' },
  );

  // Case 3: uncommitted edit to committed .gitignore adding .venv/
  const dirtyIgnore = makeRepo(root, 'dirty-ignore', { '.gitignore': '__pycache__/\n' });
  writeFileSync(join(dirtyIgnore.repository, '.gitignore'), '__pycache__/\n.venv/\n');
  const dirtyVenv = makeVenv(join(dirtyIgnore.repository, '.venv'), base);
  assert.throws(
    () => resolvePythonEnvironment(dirtyIgnore, { VIRTUAL_ENV: dirtyVenv.dir }, process.platform),
    {
      code: 'python_env_unignored',
      message: /ignored by "\.gitignore", which has uncommitted changes.*Commit "\.gitignore"/u,
    },
  );

  // Case 4 (V1.211): .venv/ is already committed in .gitignore, but init added another rule and .gitignore is uncommitted.
  const initEdited = makeRepo(root, 'init-edited', { '.gitignore': '.venv/\n' });
  writeFileSync(
    join(initEdited.repository, '.gitignore'),
    '.venv/\n**/.claude/settings.local.json\n',
  );
  const initVenv = makeVenv(join(initEdited.repository, '.venv'), base);
  assert.throws(
    () => resolvePythonEnvironment(initEdited, { VIRTUAL_ENV: initVenv.dir }, process.platform),
    (error: unknown) => {
      assert.equal((error as { code?: unknown }).code, 'python_env_unignored');
      const msg = (error as Error).message;
      assert.match(
        msg,
        /ignored by "\.gitignore", which has uncommitted changes.*Commit "\.gitignore"/u,
      );
      assert.doesNotMatch(msg, /Add "\.venv\/" to \.gitignore/u);
      return true;
    },
  );
});

test('V1.192 Step B: refuses pyvenv.cfg home inside checkout, symlinked home into checkout, invalid cfg, and symlinked interpreter into checkout', (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const repo = makeRepo(root, 'unsafe', { '.gitignore': '.venv/\nvenv-bad/\n' });

  // Case 1: pyvenv.cfg home points inside checkout
  const insideHome = join(repo.repository, 'local-bin');
  mkdirSync(insideHome, { recursive: true });
  const homeInsideVenv = makeVenv(join(repo.repository, '.venv'), base, { home: insideHome });
  assert.throws(
    () => resolvePythonEnvironment(repo, { VIRTUAL_ENV: homeInsideVenv.dir }, process.platform),
    { code: 'python_env_unsafe_home', message: /home inside the checkout/u },
  );

  // Case 2: missing home key or non-existent external home in pyvenv.cfg
  writeFileSync(homeInsideVenv.cfg, 'include-system-site-packages = false\n');
  assert.throws(
    () => resolvePythonEnvironment(repo, { VIRTUAL_ENV: homeInsideVenv.dir }, process.platform),
    { code: 'python_env_invalid', message: /no valid pyvenv\.cfg/u },
  );
  writeFileSync(
    homeInsideVenv.cfg,
    `home = ${join(root, 'missing-python-home')}\ninclude-system-site-packages = false\n`,
  );
  assert.throws(
    () => resolvePythonEnvironment(repo, { VIRTUAL_ENV: homeInsideVenv.dir }, process.platform),
    { code: 'python_env_invalid', message: /no valid pyvenv\.cfg/u },
  );

  // Case 3: symlinked home outside checkout pointing back into checkout + symlinked python inside checkout
  try {
    const extLinkToInside = join(root, 'link-to-checkout');
    symlinkSync(insideHome, extLinkToInside, 'dir');
    writeFileSync(homeInsideVenv.cfg, `home = ${extLinkToInside}\n`);
    assert.throws(
      () => resolvePythonEnvironment(repo, { VIRTUAL_ENV: homeInsideVenv.dir }, process.platform),
      { code: 'python_env_unsafe_home' },
    );

    // Valid external home, but interpreter symlink resolves to a file inside the checkout
    const planted = join(repo.repository, 'planted.py');
    writeFileSync(planted, '#!/bin/sh\n', { mode: 0o755 });
    const badSymVenv = makeVenv(
      join(repo.repository, 'venv-bad'),
      { dir: base.dir, exe: planted },
      { symlink: true, home: base.dir },
    );
    assert.throws(
      () => resolvePythonEnvironment(repo, { VIRTUAL_ENV: badSymVenv.dir }, process.platform),
      { code: 'python_env_unsafe_home' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating symlinks');
      return;
    }
    throw error;
  }
});

test('V1.192 Step B: refuses ambiguous multiple venvs when VIRTUAL_ENV is unset and resolves once activated', async (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const repo = makeRepo(root, 'multi', { '.gitignore': '.venv/\nvenv/\n' });
  const first = makeVenv(join(repo.repository, '.venv'), base);
  makeVenv(join(repo.repository, 'venv'), base);

  assert.throws(() => resolvePythonEnvironment(repo, {}, process.platform), {
    code: 'python_env_ambiguous',
    message: /\.venv\/.*venv\//u,
  });

  const chosen = resolvePythonEnvironment(repo, { VIRTUAL_ENV: first.dir }, process.platform);
  assert.equal(chosen.projectEnvironment, '.venv/');

  // Nested command cwd: root `.venv/` alone works, adding `api/.venv/` refuses `python_env_ambiguous`,
  // and both explicit `VIRTUAL_ENV` choices select their respective environment.
  const nestedConfig = JSON.stringify({
    schemaVersion: 10,
    evidence: {
      verify: { effectLevel: 'required' },
      stack: {
        adapter: 'command',
        commands: [
          {
            name: 'api-pytest',
            cwd: 'api',
            tool: 'python',
            args: ['-B', '-m', 'pytest', '--junitxml={reports}/pytest.xml'],
            format: 'junit-xml',
            reports: [{ files: '{reports}/pytest.xml' }],
          },
        ],
        environment: ['VIRTUAL_ENV', 'CONDA_PREFIX'],
      },
    },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  });
  const nested = makeRepo(root, 'nested-multi', {
    '.gitignore': '.venv/\n',
    'temrax.config.json': nestedConfig,
    'api/test_ok.py': 'def test_ok():\n    assert True\n',
  });
  const nestedCfg = await checkedBase(nested, nested.head);
  const rootVenv = makeVenv(join(nested.repository, '.venv'), base);
  const soleRoot = await commandProfile({
    host: hostFor({ PATH: process.env['PATH'] }),
    candidate: nested,
    configuration: nestedCfg,
    base: nested.head,
    tools: new Map(),
    state: join(root, 'state-nested-sole'),
  });
  assert.deepEqual(soleRoot.pythonEnvironments, ['.venv/']);

  const apiVenv = makeVenv(join(nested.repository, 'api', '.venv'), base);
  await assert.rejects(
    commandProfile({
      host: hostFor({ PATH: process.env['PATH'] }),
      candidate: nested,
      configuration: nestedCfg,
      base: nested.head,
      tools: new Map(),
      state: join(root, 'state-nested-ambiguous'),
    }),
    { code: 'python_env_ambiguous', message: /\.venv\/.*api\/\.venv\//u },
  );

  for (const [venvDir, expectedLabel] of [
    [rootVenv.dir, '.venv/'],
    [apiVenv.dir, 'api/.venv/'],
  ] as const) {
    const activeNested = await commandProfile({
      host: hostFor({ PATH: process.env['PATH'], VIRTUAL_ENV: venvDir }),
      candidate: nested,
      configuration: nestedCfg,
      base: nested.head,
      tools: new Map(),
      state: join(root, 'state-nested-active'),
    });
    assert.deepEqual(activeNested.pythonEnvironments, [expectedLabel]);
  }
});

test('V1.192 Step B: second worktree without an environment gets missing_python (never system PATH python), and external Conda works', async (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const repo = makeRepo(root, 'main-wt', {
    '.gitignore': '.venv/\n',
    'temrax.config.json': PY_COMMAND_CONFIG,
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
  });
  makeVenv(join(repo.repository, '.venv'), base);

  // Create a second git worktree that has NO .venv/
  const wt2 = join(root, 'wt2');
  git(repo.repository, ['worktree', 'add', '--quiet', '-b', 'second', wt2]);
  const wt2Repo = { repository: wt2, git: repo.git };
  const wt2Head = git(wt2, ['rev-parse', 'HEAD']).trim();

  // Put a real executable `python` on PATH to prove Temrax NEVER silently falls back to it.
  const fakeSystemBin = join(root, 'fake-usr-bin');
  mkdirSync(fakeSystemBin, { recursive: true });
  writeFileSync(
    join(fakeSystemBin, process.platform === 'win32' ? 'python.exe' : 'python'),
    '#!/bin/sh\necho system\n',
    { mode: 0o755 },
  );

  // Adapter check: optional returns null (so docs-only changes pass), required throws missing_python without --python on deliver.
  assert.equal(
    resolveOptionalPythonEnvironment(wt2Repo, { PATH: fakeSystemBin }, process.platform),
    null,
  );
  assert.throws(
    () =>
      resolvePythonEnvironment(wt2Repo, { PATH: fakeSystemBin }, process.platform, {
        allowFlagHint: false,
      }),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'missing_python' &&
      !/--python/u.test(error.message),
  );

  // Command stack (`tool: "python"`): refuses cleanly with missing_python, NEVER runs fakeSystemBin/python.
  const configuration = await checkedBase(wt2Repo, wt2Head);
  await assert.rejects(
    commandProfile({
      host: hostFor({ PATH: fakeSystemBin }),
      candidate: wt2Repo,
      configuration,
      base: wt2Head,
      tools: new Map(),
      state: join(root, 'state-wt2'),
    }),
    { code: 'missing_python' },
  );

  // External CONDA_PREFIX still works for commandProfile `tool: "python"`
  const condaDir = join(root, 'miniconda-env');
  installFixturePytest(condaDir);
  const condaBin = process.platform === 'win32' ? condaDir : join(condaDir, 'bin');
  mkdirSync(condaBin, { recursive: true });
  const condaPy = join(condaBin, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(condaPy, '#!/bin/sh\necho conda\n', { mode: 0o755 });
  const condaProfile = await commandProfile({
    host: hostFor({ PATH: fakeSystemBin, CONDA_PREFIX: condaDir }),
    candidate: wt2Repo,
    configuration,
    base: wt2Head,
    tools: new Map(),
    state: join(root, 'state-conda'),
  });
  assert.equal(condaProfile.pythonEnvironments, undefined);
  const condaTool = condaProfile.tools.get(commandTool('pytest'));
  assert.ok(condaTool);
  assert.equal(JSON.parse(condaTool.args[1]!).start, condaPy);
});

test('V1.538: healthy in-project venv works below a linked parent while linked venvs stay refused', (t) => {
  const root = tempRoot(t);
  const base = makeBasePython(root);
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const realParent = join(root, 'real-parent');
  const repo = makeRepo(realParent, 'app', {
    '.gitignore': '.venv/\nvenv/\nsub/.venv/\nother-venv/\nfake-home/\n',
  });
  const linkParent = join(root, 'link-parent');
  const otherLinkParent = join(root, 'other-link-parent');
  symlinkSync(realParent, linkParent, dirLinkType);
  symlinkSync(realParent, otherLinkParent, dirLinkType);
  const linkedRepo = {
    repository: join(linkParent, 'app'),
    git: repo.git,
    head: repo.head,
  };

  // Healthy auto-discovery and active VIRTUAL_ENV (same link, other linked parent, and real path).
  const venv = makeVenv(join(repo.repository, '.venv'), base);
  for (const env of [
    {},
    { VIRTUAL_ENV: join(linkedRepo.repository, '.venv') },
    { VIRTUAL_ENV: join(otherLinkParent, 'app', '.venv') },
    { VIRTUAL_ENV: venv.dir },
  ]) {
    const checked = resolvePythonEnvironment(linkedRepo, env, process.platform, {
      head: repo.head,
    });
    assert.equal(checked.projectEnvironment, '.venv/');
    assert.equal(checked.executable, venv.exe);
  }

  // Ambiguous venvs below a linked parent report relative labels without leaking host paths.
  const secondVenv = makeVenv(join(repo.repository, 'venv'), base);
  assert.throws(
    () => resolvePythonEnvironment(linkedRepo, {}, process.platform, { head: repo.head }),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'python_env_ambiguous' &&
      error.message.includes('.venv/') &&
      error.message.includes('venv/') &&
      !error.message.includes('link-parent') &&
      !error.message.includes('real-parent'),
  );
  rmSync(secondVenv.dir, { recursive: true, force: true });

  // Refused twin: external link pointing directly into the checkout's .venv stays refused.
  const outsideLinkToVenv = join(root, 'outside-link-to-venv');
  symlinkSync(venv.dir, outsideLinkToVenv, dirLinkType);
  assert.throws(
    () =>
      resolvePythonEnvironment(linkedRepo, { VIRTUAL_ENV: outsideLinkToVenv }, process.platform, {
        head: repo.head,
      }),
    { code: 'python_env_invalid' },
  );

  // Refused twin: pyvenv.cfg home inside the checkout (even spelled via linked parent) stays refused.
  const fakeHome = join(repo.repository, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(
    venv.cfg,
    `home = ${join(linkedRepo.repository, 'fake-home')}\ninclude-system-site-packages = false\n`,
  );
  assert.throws(
    () => resolvePythonEnvironment(linkedRepo, {}, process.platform, { head: repo.head }),
    { code: 'python_env_unsafe_home' },
  );

  // Refused twin: .venv itself is a link pointing outside the checkout.
  rmSync(venv.dir, { recursive: true, force: true });
  const externalVenv = makeVenv(join(root, 'external-venv'), base);
  symlinkSync(externalVenv.dir, join(repo.repository, '.venv'), dirLinkType);
  assert.throws(
    () =>
      resolvePythonEnvironment(
        linkedRepo,
        { VIRTUAL_ENV: join(linkedRepo.repository, '.venv') },
        process.platform,
        { head: repo.head },
      ),
    { code: 'python_env_invalid' },
  );

  // Refused twin: .venv itself is a link pointing to another directory inside the checkout.
  rmSync(join(repo.repository, '.venv'), { recursive: true, force: true });
  const innerOther = makeVenv(join(repo.repository, 'other-venv'), base);
  symlinkSync(innerOther.dir, join(repo.repository, '.venv'), dirLinkType);
  assert.throws(
    () =>
      resolvePythonEnvironment(
        linkedRepo,
        { VIRTUAL_ENV: join(linkedRepo.repository, '.venv') },
        process.platform,
        { head: repo.head },
      ),
    { code: 'python_env_invalid' },
  );

  // Refused twin: intermediate folder inside the checkout is a link.
  const externalSub = join(root, 'external-sub');
  makeVenv(join(externalSub, '.venv'), base);
  symlinkSync(externalSub, join(repo.repository, 'sub'), dirLinkType);
  assert.throws(
    () =>
      resolvePythonEnvironment(
        linkedRepo,
        { VIRTUAL_ENV: join(linkedRepo.repository, 'sub', '.venv') },
        process.platform,
        { head: repo.head },
      ),
    { code: 'python_env_invalid' },
  );
});
