// `temrax init` says before the first verification that a submodule will stop it. The project is invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';

const go = {
  'go.mod': 'module example.org/x\n',
  'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
};

test('setup names the submodules that a verification cannot take yet', async (t) => {
  const one = project(t, go);
  assert.equal((await one.init()).answer.submodules, undefined);
  assert.doesNotMatch(one.shown(), /submodule/u);
  const two = project(t, go);
  const commit = git(two.folder, ['rev-parse', 'HEAD']);
  git(two.folder, ['update-index', '--add', '--cacheinfo', `160000,${commit},libs/a b`]);
  git(two.folder, ['commit', '--quiet', '--message', 'Add a submodule']);
  const { exit, answer } = await two.init();
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(answer.submodules, ['libs/a b']);
  assert.match(
    two.shown(),
    /cannot verify a project with a Git submodule yet, and this one has libs\/a b\./u,
  );
});
