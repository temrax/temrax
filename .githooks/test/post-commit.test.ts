// A real commit leaves the mark of the session that made it, in every worktree of the repository
// that owns the hooks and nowhere else. The home folder of the test takes the place of the user's.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { HOOKS_FOLDER, createSandbox, fakeSessionId } from './sandbox.ts';

const SCRIPT = pathToFileURL(path.join(HOOKS_FOLDER, '..', 'scripts', 'mark-session.ts')).href;

function world(t: TestContext) {
  const owner = createSandbox();
  t.after(() => owner.dispose());
  // The sandbox owns a copy of the hook. Its script is the real one.
  const hooks = path.join(owner.repository, '.githooks');
  mkdirSync(hooks);
  copyFileSync(path.join(HOOKS_FOLDER, 'post-commit'), path.join(hooks, 'post-commit'));
  owner.write('scripts/mark-session.ts', `await import(${JSON.stringify(SCRIPT)});\n`);
  const home = path.join(owner.root, 'home');
  mkdirSync(home);
  const marks = path.join(home, '.temrax', 'state', 'session-marks');
  const commit = (folder: string, session: string | undefined) => {
    const env: NodeJS.ProcessEnv = { ...owner.env, HOME: home, USERPROFILE: home };
    for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID'])
      delete env[name];
    if (session !== undefined) env['CLAUDE_CODE_SESSION_ID'] = session;
    const args = ['-c', `core.hooksPath=${hooks}`, 'commit', '-q', '--allow-empty', '-m', 'Work'];
    const { status, stdout, stderr } = owner.git(args, { cwd: folder, env });
    assert.deepEqual([status, stdout, stderr], [0, '', '']);
    return owner.git(['rev-parse', 'HEAD'], { cwd: folder }).stdout.trim();
  };
  const heads = () =>
    existsSync(marks)
      ? readdirSync(marks)
          .map((name) => JSON.parse(readFileSync(path.join(marks, name), 'utf8')).head)
          .sort()
      : [];
  return { owner, commit, heads };
}

test('a commit marks its session in each worktree, and no other commit does', (t) => {
  const { owner, commit, heads } = world(t);
  commit(owner.repository, undefined);
  commit(owner.repository, 'not a session');
  const worktree = path.join(owner.root, 'worktree');
  assert.equal(owner.git(['worktree', 'add', '-q', worktree]).status, 0);
  const foreign = createSandbox();
  t.after(() => foreign.dispose());
  commit(foreign.repository, fakeSessionId());
  assert.deepEqual(heads(), []);

  const made = [owner.repository, worktree].map((folder) => commit(folder, fakeSessionId()));
  assert.deepEqual(heads(), made.sort());
});
