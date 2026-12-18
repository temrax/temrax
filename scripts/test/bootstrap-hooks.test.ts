import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  HOOKS_FOLDER,
  createSandbox,
  writePrivateList,
  type Sandbox,
} from '../../.githooks/test/sandbox.ts';

const BOOTSTRAP = path.resolve(import.meta.dirname, '..', 'bootstrap-hooks.ts');
const HOOK_FILES = [
  'pre-commit',
  'pre-merge-commit',
  'commit-msg',
  'pre-push',
  'temrax-hook.ts',
  'lib/entry.sh',
  'lib/checks.ts',
  'lib/gitleaks.ts',
  'lib/process.ts',
  'lib/report.ts',
  'lib/search-list.ts',
  'lists/general.txt',
];

/** A stand-in hook folder with every runtime file; the hooks themselves do nothing. */
function writeHookFolder(folder: string): void {
  for (const file of HOOK_FILES) {
    const full = path.join(folder, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, '#!/bin/sh\nexit 0\n');
    chmodSync(full, 0o755);
  }
}

/** A repository whose main worktree carries a complete `.githooks/`, plus one linked worktree. */
function repositoryWithWorktree(t: TestContext): { sandbox: Sandbox; worktree: string } {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  writeHookFolder(path.join(sandbox.repository, '.githooks'));
  sandbox.git(['add', '.']);
  sandbox.git(['commit', '-q', '-m', 'Start']);
  const worktree = path.join(sandbox.root, 'worktree');
  sandbox.git(['worktree', 'add', '-q', '-b', 'topic', worktree]);
  return { sandbox, worktree };
}

test('SessionStart uses only the registered main checkout and refuses unknown and bare roots', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const { repository, root } = sandbox;
  const hooks = JSON.parse(readFileSync(path.join(HOOKS_FOLDER, '../.agents/hooks.json'), 'utf8'));
  const command = hooks['temrax-bootstrap'].SessionStart[0].command;
  const warning =
    'Git hook check failed. Run node scripts/bootstrap-hooks.ts --check before committing or pushing.';
  const marker = path.join(root, 'unexpected');
  const script = (dir: string, body: string) => {
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    writeFileSync(path.join(dir, 'scripts/bootstrap-hooks.ts'), body);
  };
  const run = (cwd: string, expected: string) => {
    const child = spawnSync(command, {
      shell: true,
      cwd,
      env: {
        ...sandbox.env,
        Path: './tools',
        pAtH: './tools',
        PATH: ['./tools', process.env.PATH].join(path.delimiter),
      },
      input: JSON.stringify({ cwd, workspacePaths: [cwd], hookEventName: 'SessionStart' }),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: expected } }],
    });
    assert.ok(!existsSync(marker));
  };
  script(
    repository,
    "if(Object.keys(process.env).filter(k=>k.toUpperCase()==='PATH').length!==1)throw Error('duplicate search path');" +
      'console.log(JSON.stringify({injectSteps:[{systemMessage:{systemMessage:process.argv[2]}}]}));',
  );
  const canary =
    "import {writeFileSync} from 'node:fs';writeFileSync(" + JSON.stringify(marker) + ",'called')";
  script(worktree, canary);
  const planted = path.join(worktree, 'tools', 'git');
  mkdirSync(path.dirname(planted));
  writeFileSync(planted, '#!/bin/sh\n: > ../unexpected\n', { mode: 0o755 });
  run(worktree, '--antigravity-hook');
  run(repository, '--antigravity-hook');
  // Run the real bootstrap with the same mixed-case environment as the recorder.
  cpSync(BOOTSTRAP, path.join(repository, 'scripts', 'bootstrap-hooks.ts'));
  run(worktree, 'Git hooks verified.');
  assert.ok(sameFolder(value(sandbox, worktree), path.join(repository, '.githooks')));
  script(root, canary);
  run(root, warning);
  const bare = path.join(root, 'bare.git'),
    linked = path.join(root, 'linked');
  assert.equal(sandbox.git(['clone', '--bare', repository, bare], { cwd: root }).status, 0);
  assert.equal(
    sandbox.git(['worktree', 'add', '-b', 'probe', linked, 'main'], { cwd: bare }).status,
    0,
  );
  script(linked, canary);
  run(linked, warning);
});

function bootstrap(sandbox: Sandbox, cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [BOOTSTRAP, ...args], {
    cwd,
    env: sandbox.env,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function value(sandbox: Sandbox, cwd: string, ...scope: string[]): string {
  return sandbox.git(['config', ...scope, '--get', 'core.hooksPath'], { cwd }).stdout.trim();
}

function slashed(folder: string): string {
  return folder.replace(/\\/g, '/');
}

function sameFolder(left: string, right: string): boolean {
  const normalise = (folder: string) => {
    const resolved = slashed(path.resolve(folder));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalise(left) === normalise(right);
}

test('an unset value is set to .githooks of the main worktree and verified', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Git hooks: verified/);
  assert.ok(sameFolder(value(sandbox, worktree), path.join(sandbox.repository, '.githooks')));
});

test('a worktree-level value in config.worktree is fixed', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const expected = path.join(sandbox.repository, '.githooks');
  sandbox.git(['config', 'core.hooksPath', slashed(expected)]);
  sandbox.git(['config', 'extensions.worktreeConfig', 'true']);
  sandbox.git(['config', '--worktree', 'core.hooksPath', path.join(sandbox.root, 'stale')], {
    cwd: worktree,
  });

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /worktree-level core\.hooksPath fixed/);
  assert.ok(sameFolder(value(sandbox, worktree, '--worktree'), expected));
});

test('a foreign existing hook folder is kept without --switch', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const foreign = path.join(sandbox.root, 'other-hooks');
  writeHookFolder(foreign);
  sandbox.git(['config', 'core.hooksPath', slashed(foreign)]);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /another existing hook folder; kept/);
  assert.ok(sameFolder(value(sandbox, worktree), foreign));
});

test('--switch replaces a foreign hook folder and fixes every live worktree', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const foreign = path.join(sandbox.root, 'other-hooks');
  writeHookFolder(foreign);
  sandbox.git(['config', 'core.hooksPath', slashed(foreign)]);
  sandbox.git(['config', 'extensions.worktreeConfig', 'true']);
  sandbox.git(['config', '--worktree', 'core.hooksPath', slashed(foreign)], { cwd: worktree });
  const expected = path.join(sandbox.repository, '.githooks');

  const result = bootstrap(sandbox, sandbox.repository, '--switch');

  assert.equal(result.status, 0, result.stderr);
  assert.ok(sameFolder(value(sandbox, sandbox.repository, '--local'), expected));
  assert.ok(sameFolder(value(sandbox, worktree), expected));
  assert.ok(sameFolder(value(sandbox, worktree, '--worktree'), expected));
});

test('a value that points to a missing folder is replaced', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'core.hooksPath', slashed(path.join(sandbox.root, 'gone'))]);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(sameFolder(value(sandbox, worktree), path.join(sandbox.repository, '.githooks')));
});

test('--check changes nothing and fails on a wrong state', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);

  const result = bootstrap(sandbox, worktree, '--check');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Git hooks: FAILED/);
  assert.equal(value(sandbox, worktree), '');
});

test('an incomplete .githooks in the main worktree fails instead of disabling the hooks', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['rm', '-q', '.githooks/pre-push']);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /pre-push missing/);
  assert.equal(value(sandbox, worktree), '');
});

test('red case: after the switch a worktree whose branch predates .githooks is still protected', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.write('README.md', 'start\n');
  sandbox.git(['add', '.']);
  sandbox.git(['commit', '-q', '-m', 'Start without hooks']);
  const oldWorktree = path.join(sandbox.root, 'old');
  sandbox.git(['worktree', 'add', '-q', '-b', 'old', oldWorktree]);
  cpSync(HOOKS_FOLDER, path.join(sandbox.repository, '.githooks'), { recursive: true });
  sandbox.git(['add', '.']);
  sandbox.git([
    'update-index',
    '--chmod=+x',
    ...HOOK_FILES.slice(0, 4).map((f) => `.githooks/${f}`),
  ]);
  sandbox.git(['commit', '-q', '-m', 'Add hooks']);
  const foreign = path.join(sandbox.root, 'transition-hooks');
  writeHookFolder(foreign);
  sandbox.git(['config', 'core.hooksPath', slashed(foreign)]);

  const switched = bootstrap(sandbox, sandbox.repository, '--switch');
  writeFileSync(path.join(oldWorktree, 'leak.md'), ['DESKTOP', 'ABC1234'].join('-'));
  sandbox.git(['add', 'leak.md'], { cwd: oldWorktree });
  const commit = sandbox.git(['commit', '-q', '-m', 'Leak'], { cwd: oldWorktree });

  assert.equal(switched.status, 0, switched.stderr);
  assert.ok(!existsSync(path.join(oldWorktree, '.githooks')));
  assert.match(switched.stdout, /old: Git runs hooks from .* entry files present/);
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /general\.txt rule line \d+ \[Z2\]/);
});

test('a relative value is replaced, because older worktrees would run no hooks', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'core.hooksPath', '.githooks']);
  sandbox.git(['rm', '-q', '-r', '.githooks'], { cwd: worktree });
  sandbox.git(['commit', '-q', '-m', 'Branch without hooks'], { cwd: worktree });

  const checked = bootstrap(sandbox, sandbox.repository, '--check');
  const fixed = bootstrap(sandbox, sandbox.repository);

  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /worktree: Git runs no hooks there; .*merge main/);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.ok(sameFolder(value(sandbox, worktree), path.join(sandbox.repository, '.githooks')));
});

test('a hook folder without a library file or a list is never installed', (t) => {
  for (const file of ['lib/checks.ts', 'lists/general.txt']) {
    const { sandbox, worktree } = repositoryWithWorktree(t);
    sandbox.git(['rm', '-q', `.githooks/${file}`]);

    const result = bootstrap(sandbox, worktree);

    assert.equal(result.status, 1, file);
    assert.match(result.stderr, new RegExp(`${file.replace('.', '\\.')} missing`));
    assert.equal(value(sandbox, worktree), '', file);
  }
});

test('an incomplete main hook folder leaves existing worktree values untouched', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const working = path.join(sandbox.root, 'working-hooks');
  writeHookFolder(working);
  sandbox.git(['config', 'extensions.worktreeConfig', 'true']);
  sandbox.git(['config', '--worktree', 'core.hooksPath', slashed(working)], { cwd: worktree });
  sandbox.git(['rm', '-q', '.githooks/pre-push']);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 1);
  assert.ok(sameFolder(value(sandbox, worktree, '--worktree'), working));
});

test('a foreign hook folder with an incomplete main hook folder writes nothing', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const foreign = path.join(sandbox.root, 'foreign-hooks');
  const own = path.join(sandbox.root, 'own-hooks');
  writeHookFolder(foreign);
  writeHookFolder(own);
  sandbox.git(['config', 'core.hooksPath', slashed(foreign)]);
  sandbox.git(['config', 'extensions.worktreeConfig', 'true']);
  sandbox.git(['config', '--worktree', 'core.hooksPath', slashed(own)], { cwd: worktree });
  sandbox.git(['rm', '-q', '.githooks/lib/report.ts']);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /lib\/report\.ts missing/);
  assert.ok(sameFolder(value(sandbox, worktree, '--worktree'), own));
  assert.ok(sameFolder(value(sandbox, worktree, '--local'), foreign));
});

test('a relative value from an included worktree config ends absolute', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'core.hooksPath', slashed(path.join(sandbox.repository, '.githooks'))]);
  sandbox.git(['config', 'extensions.worktreeConfig', 'true']);
  const included = path.join(sandbox.root, 'included.gitconfig');
  writeFileSync(included, '[core]\n\thooksPath = ../repository/.githooks\n');
  sandbox.git(['config', '--worktree', 'include.path', slashed(included)], { cwd: worktree });

  const result = bootstrap(sandbox, worktree);
  const effective = value(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(path.isAbsolute(effective), effective);
  assert.ok(sameFolder(effective, path.join(sandbox.repository, '.githooks')));
});

test('a value with a trailing line break is replaced and the hooks then run', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const expected = slashed(path.join(sandbox.repository, '.githooks'));
  sandbox.git(['config', 'core.hooksPath', `${expected}\n`]);

  const result = bootstrap(sandbox, worktree);
  const exact = sandbox.git(['config', '-z', '--get', 'core.hooksPath'], { cwd: worktree }).stdout;
  writeFileSync(path.join(sandbox.repository, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 1\n');
  writeFileSync(path.join(worktree, 'probe.md'), 'probe\n');
  sandbox.git(['add', 'probe.md'], { cwd: worktree });
  const commit = sandbox.git(['commit', '-q', '-m', 'Probe'], { cwd: worktree });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(exact, `${expected}\0`);
  assert.notEqual(commit.status, 0, 'the pre-commit hook of the main worktree must run');
});

test(
  'outside Windows a trailing backslash is another folder: replaced, rejected by --check',
  { skip: process.platform === 'win32' && 'a backslash is a separator on Windows' },
  (t) => {
    const { sandbox, worktree } = repositoryWithWorktree(t);
    const expected = path.join(sandbox.repository, '.githooks');
    sandbox.git(['config', 'core.hooksPath', `${expected}\\`]);

    const checked = bootstrap(sandbox, worktree, '--check');
    const result = bootstrap(sandbox, worktree);
    const exact = sandbox.git(['config', '-z', '--get', 'core.hooksPath'], { cwd: worktree });
    writeFileSync(path.join(expected, 'pre-commit'), '#!/bin/sh\nexit 1\n');
    writeFileSync(path.join(worktree, 'probe.md'), 'probe\n');
    sandbox.git(['add', 'probe.md'], { cwd: worktree });
    const commit = sandbox.git(['commit', '-q', '-m', 'Probe'], { cwd: worktree });

    assert.equal(checked.status, 1);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(exact.stdout, `${expected}\0`);
    assert.notEqual(commit.status, 0, 'the pre-commit hook of the main worktree must run');
  },
);

test('a foreign hook folder given with ~ is read as Git reads it and kept', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  const home = path.join(sandbox.root, 'home');
  writeHookFolder(path.join(home, 'my-hooks'));
  sandbox.git(['config', 'core.hooksPath', '~/my-hooks']);
  const env = { ...sandbox.env, HOME: home, USERPROFILE: home };

  const result = spawnSync(process.execPath, [BOOTSTRAP], {
    cwd: worktree,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /another existing hook folder; kept/);
  assert.equal(value(sandbox, worktree, '--local'), '~/my-hooks');
});

test('a private check key whose file is missing fails the bootstrap', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'temrax.privateCheck', path.join(sandbox.root, 'absent.txt')]);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /temrax\.privateCheck is set but its file is missing/);
});

test('a private check key with its file reports the private part', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'temrax.privateCheck', writePrivateList(path.join(sandbox.root, 'p'))]);

  const result = bootstrap(sandbox, worktree);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /private part of the search list runs too/);
});

test('the Antigravity hook reports the outcome without sending local paths or diagnostics', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  function expectMessage(expected: string, ...args: string[]) {
    const result = bootstrap(sandbox, worktree, '--antigravity-hook', ...args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: expected } }],
    });
  }

  const warning =
    'Git hook check failed. Run node scripts/bootstrap-hooks.ts --check before committing or pushing.';
  expectMessage(warning, '--check');
  expectMessage(warning, '--unknown');
  expectMessage(warning, '--claude-hook');
  assert.equal(value(sandbox, worktree), '');

  expectMessage('Git hooks verified.');
  assert.ok(sameFolder(value(sandbox, worktree), path.join(sandbox.repository, '.githooks')));
  expectMessage('Git hooks verified.', '--check');
  sandbox.git(['rm', '-q', '.githooks/pre-push']);
  expectMessage(warning);
});

test('as a Claude Code hook a failure becomes a warning for user and agent', (t) => {
  const { sandbox, worktree } = repositoryWithWorktree(t);
  sandbox.git(['config', 'temrax.privateCheck', path.join(sandbox.root, 'absent.txt')]);

  const result = bootstrap(sandbox, worktree, '--claude-hook');
  const output = JSON.parse(result.stdout) as {
    systemMessage?: string;
    hookSpecificOutput: { hookEventName: string; additionalContext: string };
  };

  assert.equal(result.status, 0);
  assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(output.hookSpecificOutput.additionalContext, /Git hooks: FAILED/);
  assert.match(output.systemMessage ?? '', /Git hooks: FAILED/);
});

// ---- Path classes: the bootstrap's verdict must equal what Git itself does ----

const IS_WINDOWS = process.platform === 'win32';

interface PathClassRepository {
  readonly sandbox: Sandbox;
  readonly main: string;
  readonly worktrees: readonly string[];
  readonly hooks: string;
}

interface PathClass {
  readonly name: string;
  readonly skip?: string | false;
  /** Folder names of the main worktree and the linked worktree. */
  readonly folders?: readonly [string, string];
  /** The linked worktree starts on the commit before `.githooks/` exists. */
  readonly olderBranch?: boolean;
  /**
   * The linked worktree carries a stale worktree-level value, so only a bootstrap that really
   * finds that worktree in the list can repair it.
   */
  readonly staleLinkedOverride?: boolean;
  /** The repository-level `core.hooksPath` to start from; unset when absent. */
  readonly value?: (repository: PathClassRepository) => string;
}

/** A repository whose main worktree commits `.githooks/` on top of a start commit. */
function pathClassRepository(t: TestContext, row: PathClass): PathClassRepository {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const [mainName, linkedName] = row.folders ?? ['main', 'linked'];
  const main = path.join(sandbox.root, mainName);
  const linked = path.join(sandbox.root, linkedName);
  const inMain = (args: string[]) => sandbox.git(args, { cwd: main });
  sandbox.git(['init', '-q', '-b', 'main', main], { cwd: sandbox.root });
  inMain(['config', 'user.name', 'temrax-test']);
  inMain(['config', 'user.email', '1+temrax-test@users.noreply.github.com']);
  writeFileSync(path.join(main, 'README.md'), 'start\n');
  inMain(['add', '.']);
  inMain(['commit', '-q', '-m', 'Start']);
  writeHookFolder(path.join(main, '.githooks'));
  inMain(['add', '.']);
  inMain(['commit', '-q', '-m', 'Hooks']);
  inMain(['worktree', 'add', '-q', '-b', 'topic', linked, row.olderBranch ? 'HEAD~1' : 'HEAD']);
  const repository = {
    sandbox,
    main,
    worktrees: [main, linked],
    hooks: path.join(main, '.githooks'),
  };
  const start = row.value?.(repository);
  if (start !== undefined) inMain(['config', 'core.hooksPath', start]);
  if (row.staleLinkedOverride) {
    inMain(['config', 'extensions.worktreeConfig', 'true']);
    sandbox.git(['config', '--worktree', 'core.hooksPath', staleFolder(repository)], {
      cwd: linked,
    });
  }
  return repository;
}

function staleFolder(repository: PathClassRepository): string {
  return path.join(repository.sandbox.root, 'stale-hooks');
}

const HOOK_RAN = 'temrax-test-hook-ran';

/**
 * Makes the main worktree's pre-commit hook refuse with a marker, then commits in every worktree:
 * each commit must be refused by that hook, which proves Git really runs it there.
 */
function mainHookRefusesEverywhere(repository: PathClassRepository): boolean {
  const hook = path.join(repository.hooks, 'pre-commit');
  writeFileSync(hook, `#!/bin/sh\necho ${HOOK_RAN} >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
  return repository.worktrees.every((worktree, index) => {
    writeFileSync(path.join(worktree, `probe-${index}.txt`), 'probe\n');
    repository.sandbox.git(['add', `probe-${index}.txt`], { cwd: worktree });
    const commit = repository.sandbox.git(['commit', '-q', '-m', 'Probe'], { cwd: worktree });
    return commit.status !== 0 && commit.stderr.includes(HOOK_RAN);
  });
}

/** What Git does: every worktree's own hooks folder holds the entry files. */
function gitRunsHooksEverywhere(repository: PathClassRepository): boolean {
  return repository.worktrees.every((worktree) => {
    const answer = repository.sandbox.git(
      ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'],
      { cwd: worktree },
    ).stdout;
    const hooks = answer.endsWith('\n') ? answer.slice(0, -1) : answer;
    return ['pre-commit', 'pre-merge-commit', 'commit-msg', 'pre-push'].every((entry) =>
      existsSync(path.join(hooks, entry)),
    );
  });
}

function linkTo(repository: PathClassRepository): string {
  const link = path.join(repository.sandbox.root, 'hooks-link');
  symlinkSync(repository.hooks, link, IS_WINDOWS ? 'junction' : 'dir');
  return link;
}

const PATH_CLASSES: readonly PathClass[] = [
  { name: 'unset value', value: undefined },
  {
    name: 'space in the folder names',
    staleLinkedOverride: true,
    folders: ['main repo', 'linked tree'],
    value: (r) => r.hooks,
  },
  {
    name: 'quote in the folder names',
    staleLinkedOverride: true,
    folders: ["main'q", 'linked"q'],
    skip: IS_WINDOWS && 'a double quote is not allowed in Windows names',
    value: (r) => r.hooks,
  },
  {
    name: 'single quote in the folder names',
    staleLinkedOverride: true,
    folders: ["main'q", "linked'q"],
    value: (r) => r.hooks,
  },
  {
    name: 'non-ASCII folder names',
    folders: ['main-äöü', 'linked-ß-é'],
    staleLinkedOverride: true,
    value: (r) => r.hooks,
  },
  {
    name: 'line break in the linked folder name',
    staleLinkedOverride: true,
    folders: ['main', 'linked\nx'],
    skip: IS_WINDOWS && 'Windows names cannot hold a line break',
    value: (r) => r.hooks,
  },
  { name: 'trailing slash', value: (r) => `${r.hooks}/` },
  { name: 'trailing line break', value: (r) => `${r.hooks}\n` },
  { name: 'trailing backslash (a separator only on Windows)', value: (r) => `${r.hooks}\\` },
  {
    name: 'other case',
    skip: !IS_WINDOWS && 'case matters outside Windows',
    value: (r) => r.hooks.toUpperCase(),
  },
  { name: 'relative value with an older branch', olderBranch: true, value: () => '.githooks' },
  { name: 'symlink or junction to the folder', value: linkTo },
];

for (const row of PATH_CLASSES) {
  test(`path class: ${row.name}`, { skip: row.skip }, (t) => {
    const repository = pathClassRepository(t, row);
    const linked = repository.worktrees[1] ?? repository.main;

    const before = gitRunsHooksEverywhere(repository);
    const checked = bootstrap(repository.sandbox, repository.main, '--check');
    const repaired = bootstrap(repository.sandbox, repository.main);
    const after = gitRunsHooksEverywhere(repository);
    const linkedValue = repository.sandbox.git(['config', '-z', '--get', 'core.hooksPath'], {
      cwd: linked,
    }).stdout;

    assert.equal(checked.status === 0, before, `--check verdict: ${checked.stderr}`);
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(after, true, 'after the bootstrap every worktree has the entry files');
    assert.ok(!linkedValue.startsWith(staleFolder(repository)), 'the stale value is repaired');
    assert.equal(mainHookRefusesEverywhere(repository), true, 'Git runs the main hook everywhere');
  });
}
