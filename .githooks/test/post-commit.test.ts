// A real commit leaves the mark of the session that made it, in every worktree of the repository
// that owns the hooks and nowhere else. The home folder of the test takes the place of the user's.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  const commit = (folder: string, session: string | undefined, more: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...owner.env, HOME: home, USERPROFILE: home, ...more };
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
  return { owner, commit, heads, marks };
}

/** The folders of PATH that hold no Node, with Git from a folder of its own where both share one. */
function pathWithoutNode(root: string): string {
  const [node, git] = process.platform === 'win32' ? ['node.exe', 'git.exe'] : ['node', 'git'];
  const all = (process.env['PATH'] ?? '').split(path.delimiter);
  const left = all.filter((folder) => !existsSync(path.join(folder, node)));
  const held = (folder: string) => existsSync(path.join(folder, git));
  if (!left.some(held)) {
    const own = path.join(root, 'git-only');
    mkdirSync(own);
    symlinkSync(path.join(all.find(held)!, git), path.join(own, git));
    left.push(own);
  }
  return left.join(path.delimiter);
}

test('a commit passes as before without Node, with a broken checkout and without a folder for marks', (t) => {
  const { owner, commit, heads, marks } = world(t);
  const session = fakeSessionId();
  commit(owner.repository, session, { PATH: pathWithoutNode(owner.root) });
  owner.write('scripts/mark-session.ts', 'this is no program {\n');
  commit(owner.repository, session);
  rmSync(path.join(owner.repository, 'scripts'), { recursive: true });
  commit(owner.repository, session);
  assert.deepEqual(heads(), []);
  owner.write('scripts/mark-session.ts', `await import(${JSON.stringify(SCRIPT)});\n`);
  mkdirSync(path.dirname(marks), { recursive: true });
  writeFileSync(marks, 'A file in place of the folder');
  commit(owner.repository, session);
  assert.equal(readFileSync(marks, 'utf8'), 'A file in place of the folder');
  // The twin: with everything in place the same commit leaves its mark.
  rmSync(marks);
  assert.deepEqual([commit(owner.repository, session)], heads());
});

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
