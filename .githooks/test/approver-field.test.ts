// A real commit in a throwaway repository exercises the staged blob. The oracle is a list
// of locations, independent of how the content scanner finds its account field.
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  HOOKS_FOLDER,
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
} from './sandbox.ts';

test('only the configured account by itself in the top-level project approvers can be public', (t) => {
  const box = createSandbox();
  t.after(() => box.dispose());
  const git = (...args: string[]) => box.git(args);
  const file = 'temrax.config.json';
  const own = PRIVATE_WORD;
  const allowed = JSON.stringify({ mergeGovernance: { approvers: [own] } });
  const attempt = (name: string, text: string, message = 'Set the approver') => {
    box.write(name, text);
    assert.equal(git('add', '--', name).status, 0);
    return git('commit', '-q', '-m', message, '--', name);
  };
  assert.equal(git('config', 'core.hooksPath', HOOKS_FOLDER).status, 0);
  assert.equal(
    git('config', 'temrax.privateCheck', writePrivateList(path.join(box.root, 'private'))).status,
    0,
  );
  assert.notEqual(attempt(file, allowed).status, 0);
  assert.equal(git('config', 'user.email', '1+' + own + '@users.noreply.github.com').status, 0);
  for (const value of [
    { approvers: [own] },
    { nested: { mergeGovernance: { approvers: [own] } } },
    { mergeGovernance: { approvers: [own, 'other'] } },
    { mergeGovernance: { approvers: [own] }, extra: own },
    { mergeGovernance: { approvers: [own + '-another'] } },
  ])
    assert.notEqual(attempt(file, JSON.stringify(value, null, 2)).status, 0);
  assert.notEqual(attempt(file, allowed + '!').status, 0);
  assert.notEqual(
    attempt(
      file,
      JSON.stringify({ mergeGovernance: { approvers: [own] }, token: fakeGithubToken() }),
    ).status,
    0,
  );
  assert.notEqual(attempt(file, allowed, own).status, 0);
  const platform = spawnSync(
    process.execPath,
    [path.join(HOOKS_FOLDER, 'temrax-hook.ts'), 'check-text', path.join(box.repository, file)],
    { env: box.env, cwd: box.repository, encoding: 'utf8' },
  );
  assert.match(platform.stderr, /private list/u);
  assert.notEqual(attempt('elsewhere.json', allowed).status, 0);
  const result = attempt(file, JSON.stringify(JSON.parse(allowed), null, 2));
  assert.equal(result.status, 0, result.stderr);
  const history = git('push', '--dry-run', '.', 'HEAD:refs/heads/another');
  assert.equal(history.status, 0, history.stderr);
});
