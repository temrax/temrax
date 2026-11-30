import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
  'lib/checks.ts',
  'lib/gitleaks.ts',
  'lib/process.ts',
  'lib/report.ts',
  'lib/search-list.ts',
  'lists/general.txt',
  'lists/exceptions.txt',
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
  writeFileSync(path.join(oldWorktree, 'leak.md'), `session ${randomUUID()}\n`);
  sandbox.git(['add', 'leak.md'], { cwd: oldWorktree });
  const commit = sandbox.git(['commit', '-q', '-m', 'Leak'], { cwd: oldWorktree });

  assert.equal(switched.status, 0, switched.stderr);
  assert.ok(!existsSync(path.join(oldWorktree, '.githooks')));
  assert.match(switched.stdout, /old: Git runs hooks from .* entry files present/);
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /general\.txt rule line \d+ \[Z12\]/);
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
  for (const file of ['lib/checks.ts', 'lists/exceptions.txt']) {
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
