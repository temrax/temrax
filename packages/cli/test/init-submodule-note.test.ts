// V1.276: `temrax init` stays silent for initialized, clean submodules that `verify run` accepts,
// and warns with the exact `verify` command when a submodule is uninitialized or otherwise stops verification.
import assert from 'node:assert/strict';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';

const go = {
  'go.mod': 'module example.org/x\n',
  'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
};

const INIT_CMD = 'git submodule update --init --recursive --checkout';

function addInitializedSubmodule(repo: string, name: string): { readonly sub: string } {
  const sub = join(repo, name);
  mkdirSync(sub, { recursive: true });
  git(sub, ['init', '--quiet', '--initial-branch', 'main']);
  git(sub, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(sub, 'lib.txt'), 'clean\n');
  git(sub, ['add', 'lib.txt']);
  git(sub, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Seed submodule',
  ]);
  writeFileSync(
    join(repo, '.gitmodules'),
    `[submodule "${name}"]\n\tpath = ${name}\n\turl = https://example.invalid/${name}.git\n`,
  );
  git(repo, ['add', name, '.gitmodules']);
  git(repo, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    `Pin ${name}`,
  ]);
  git(repo, ['submodule', 'absorbgitdirs', '--', name]);
  git(repo, ['submodule', 'init', '--', name]);
  return { sub };
}

test('setup advises the verify init command for uninitialized submodules and stays silent for clean initialized ones', async (t) => {
  // 1. Project without submodules: no submodules field, no submodule note.
  const one = project(t, go);
  assert.equal((await one.init()).answer.submodules, undefined);
  assert.doesNotMatch(one.shown(), /submodule/iu);

  // 2. Uninitialized submodule: advises the exact verify command and no longer says submodules are unsupported.
  const two = project(t, go);
  const commit = git(two.folder, ['rev-parse', 'HEAD']);
  git(two.folder, ['update-index', '--add', '--cacheinfo', `160000,${commit},libs/a b`]);
  git(two.folder, ['commit', '--quiet', '--message', 'Add a submodule']);
  const uninit = await two.init();
  assert.equal(uninit.exit, EXIT.passed);
  assert.deepEqual(uninit.answer.submodules, ['libs/a b']);
  const uninitShown = two.shown();
  assert.doesNotMatch(uninitShown, /cannot verify a project with a Git submodule yet/u);
  assert.match(uninitShown, /libs\/a b/u);
  assert.ok(uninitShown.includes('"temrax verify run"'), uninitShown);
  assert.ok(uninitShown.includes(`"${INIT_CMD}"`), uninitShown);

  // 3. Initialized, clean submodule that verify accepts: stays silent in terminal.
  const three = project(t, go);
  const { sub } = addInitializedSubmodule(three.folder, 'library');
  const cleanInit = await three.init();
  assert.equal(cleanInit.exit, EXIT.passed);
  assert.deepEqual(cleanInit.answer.submodules, ['library']);
  assert.doesNotMatch(three.shown(), /submodule/iu);

  // 4. Initialized submodule with uncommitted changes: warns with verify's stop reason, then clears once clean.
  const dirtyFile = join(sub, 'stray.txt');
  writeFileSync(dirtyFile, 'untracked\n');
  const dirtyInit = await three.init();
  assert.equal(dirtyInit.exit, EXIT.passed);
  const dirtyShown = three.shown();
  assert.match(dirtyShown, /Commit or set aside local changes in this submodule\./u);
  assert.ok(dirtyShown.includes('"temrax verify run"'), dirtyShown);
  assert.doesNotMatch(dirtyShown, /not initialized/iu);
  unlinkSync(dirtyFile);
  assert.equal((await three.init()).exit, EXIT.passed);
  assert.doesNotMatch(three.shown(), /submodule/iu);

  // 5. Nested uninitialized submodule inside an initialized parent: warns with the exact init command.
  const nestedCommit = git(sub, ['rev-parse', 'HEAD']);
  git(sub, ['update-index', '--add', '--cacheinfo', `160000,${nestedCommit},nested`]);
  git(sub, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Add nested uninitialized submodule',
  ]);
  git(three.folder, ['add', 'library']);
  git(three.folder, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Bump library with nested gitlink',
  ]);
  const nestedInit = await three.init();
  assert.equal(nestedInit.exit, EXIT.passed);
  const nestedShown = three.shown();
  assert.match(nestedShown, /library\/nested/u);
  assert.ok(nestedShown.includes(`"${INIT_CMD}"`), nestedShown);
});
