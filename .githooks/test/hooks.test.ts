// End-to-end: real `git commit` and `git push` in a sandbox repository whose core.hooksPath is
// this folder. gitleaks must be on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  HOOKS_FOLDER,
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  fakeRequirementId,
  fakeSessionId,
  fakeTicketId,
  pathWithoutGitleaks,
  writePrivateList,
  type Sandbox,
} from './sandbox.ts';

const HOOK_PROGRAM = path.join(HOOKS_FOLDER, 'temrax-hook.ts');

function hookedSandbox(t: TestContext): Sandbox {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  return sandbox;
}

function commitFile(sandbox: Sandbox, file: string, content: string, message = 'Add a file') {
  sandbox.write(file, content);
  sandbox.git(['add', '--', file]);
  return sandbox.git(['commit', '-q', '-m', message]);
}

function setPrivateList(sandbox: Sandbox): void {
  const privateFile = writePrivateList(path.join(sandbox.root, 'private'));
  sandbox.git(['config', 'temrax.privateCheck', privateFile]);
}

function bareRemote(sandbox: Sandbox): string {
  const remote = path.join(sandbox.root, 'remote.git');
  sandbox.git(['init', '-q', '--bare', remote], { cwd: sandbox.root });
  return remote;
}

test('public identifiers pass in a file and in the body of a commit message', (t) => {
  const sandbox = hookedSandbox(t);
  const number = ['#', '312'].join('');
  const result = commitFile(
    sandbox,
    'notes.md',
    `Job ${fakeSessionId()} covers ${fakeRequirementId()} and ${fakeTicketId()}.\n`,
    `Reference the change\n\nSee ${number}`,
  );
  assert.equal(result.status, 0, result.stderr);
});

test('key set and its target missing: the hook blocks fail-closed', (t) => {
  const sandbox = hookedSandbox(t);
  sandbox.git(['config', 'temrax.privateCheck', path.join(sandbox.root, 'absent', 'private.txt')]);

  const result = commitFile(sandbox, 'notes.md', 'plain text\n');

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /blocked \(fail closed\): private list missing or unreadable/);
});

test('a private list named after a private word never shows that name', (t) => {
  const sandbox = hookedSandbox(t);
  const folder = path.join(sandbox.root, 'lists');
  sandbox.write(`../lists/${PRIVATE_WORD}.txt`, `Z3 i ${PRIVATE_WORD}\n`);
  sandbox.git(['config', 'temrax.privateCheck', path.join(folder, `${PRIVATE_WORD}.txt`)]);

  const hit = commitFile(sandbox, 'notes.md', `by ${PRIVATE_WORD}\n`);
  sandbox.git(['reset', '-q']);
  sandbox.git(['config', 'temrax.privateCheck', path.join(folder, `${PRIVATE_WORD}-gone.txt`)]);
  const missing = commitFile(sandbox, 'clean.md', 'plain\n');

  assert.match(hit.stderr, /blocked: private list rule line 1 \[Z3\]/);
  assert.match(missing.stderr, /blocked \(fail closed\): private list missing/);
  for (const result of [hit, missing]) {
    assert.notEqual(result.status, 0);
    assert.ok(!result.stderr.includes(PRIVATE_WORD));
  }
});

test('key set: a private word blocks in content, file name and message; names stay withheld', (t) => {
  const sandbox = hookedSandbox(t);
  setPrivateList(sandbox);

  const inContent = commitFile(sandbox, 'notes.md', `by ${PRIVATE_WORD}\n`);
  sandbox.git(['reset', '-q']);
  const inName = commitFile(sandbox, `${PRIVATE_WORD}.md`, 'plain\n');
  sandbox.git(['reset', '-q']);
  const inMessage = commitFile(sandbox, 'clean.md', 'plain\n', `Thanks ${PRIVATE_WORD}`);

  assert.match(inContent.stderr, /private list rule line 2 \[Z3\] in file notes\.md line 1/);
  assert.match(inName.stderr, /private list rule line 2 \[Z3\] in file name \[name withheld\]/);
  assert.match(inMessage.stderr, /private list rule line 2 \[Z3\] in commit message/);
  for (const result of [inContent, inName, inMessage]) {
    assert.notEqual(result.status, 0);
    assert.ok(!result.stderr.includes(PRIVATE_WORD));
  }
});

test('a secret-shaped line is blocked by gitleaks', (t) => {
  const sandbox = hookedSandbox(t);

  const result = commitFile(sandbox, 'config.md', `token = ${fakeGithubToken()}\n`);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /gitleaks rule [\w-]+ \[Z0\]/);
});

test('an inline gitleaks allow marker does not silence a secret', (t) => {
  const sandbox = hookedSandbox(t);
  const marker = ['gitleaks', 'allow'].join(':');

  const result = commitFile(sandbox, 'config.md', `api = ${fakeGithubToken()} # ${marker}\n`);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /gitleaks rule [\w-]+ \[Z0\]/);
});

test('push: a noreply address that carries a private word is blocked', (t) => {
  const sandbox = hookedSandbox(t);
  setPrivateList(sandbox);
  const remote = bareRemote(sandbox);
  commitFile(sandbox, 'a.md', 'one\n');
  assert.equal(sandbox.git(['push', '-q', remote, 'main']).status, 0);
  sandbox.git(['config', 'user.email', `${PRIVATE_WORD}@users.noreply.github.com`]);
  commitFile(sandbox, 'b.md', 'two\n');
  sandbox.git(['config', 'user.email', '1+temrax-test@users.noreply.github.com']);

  const result = sandbox.git(['push', '-q', remote, 'main']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /private list rule line 2 \[Z3\] in author or committer address/);
  assert.ok(!result.stderr.includes(PRIVATE_WORD));
});

test('a secret in a binary file is found and attributed to that file', (t) => {
  const sandbox = hookedSandbox(t);
  sandbox.write('clean.md', 'plain\n');
  sandbox.git(['add', 'clean.md']);

  const result = commitFile(
    sandbox,
    'blob.bin',
    `\u0000\u0001binary\ntoken = ${fakeGithubToken()}\n`,
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /gitleaks rule [\w-]+ \[Z0\] in file blob\.bin/);
  assert.ok(!/in file clean\.md/.test(result.stderr));
});

test('gitleaks missing: the hook blocks fail-closed', (t) => {
  const sandbox = hookedSandbox(t);
  sandbox.write('notes.md', 'plain text\n');
  sandbox.git(['add', 'notes.md']);

  const result = sandbox.git(['commit', '-q', '-m', 'Add notes'], {
    env: { ...sandbox.env, PATH: pathWithoutGitleaks() },
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /blocked \(fail closed\): gitleaks could not run/);
});

test('push: a clean branch passes, a private word in a branch name blocks', (t) => {
  const sandbox = hookedSandbox(t);
  setPrivateList(sandbox);
  const remote = bareRemote(sandbox);
  assert.equal(commitFile(sandbox, 'notes.md', 'plain\n').status, 0);

  const clean = sandbox.git(['push', '-q', remote, 'main']);
  sandbox.git(['branch', `topic-${PRIVATE_WORD}`]);
  const named = sandbox.git(['push', '-q', remote, `topic-${PRIVATE_WORD}`]);
  const refs = sandbox.git(['for-each-ref', '--format=%(refname)'], { cwd: remote });

  assert.equal(clean.status, 0, clean.stderr);
  assert.notEqual(named.status, 0);
  assert.match(named.stderr, /\[Z3\] in local ref name \[name withheld\]/);
  assert.equal(refs.stdout.trim(), 'refs/heads/main');
});

test('push: a rewritten branch, a moved tag and a foreign address are refused', (t) => {
  const sandbox = hookedSandbox(t);
  const remote = bareRemote(sandbox);
  commitFile(sandbox, 'a.md', 'one\n');
  sandbox.git(['tag', 'v0.0.1']);
  assert.equal(sandbox.git(['push', '-q', remote, 'main', 'v0.0.1']).status, 0);

  sandbox.git(['commit', '-q', '--amend', '-m', 'Rewrite']);
  const rewritten = sandbox.git(['push', '-q', '--force', remote, 'main']);
  sandbox.git(['tag', '-f', 'v0.0.1']);
  const movedTag = sandbox.git(['push', '-q', '--force', remote, 'v0.0.1']);
  sandbox.git(['config', 'user.email', 'someone@example.org']);
  commitFile(sandbox, 'b.md', 'two\n');
  const foreign = sandbox.git(['push', '-q', remote, 'HEAD:refs/heads/other']);

  assert.match(rewritten.stderr, /push rule non-fast-forward/);
  assert.match(movedTag.stderr, /push rule existing-tag/);
  assert.match(foreign.stderr, /identity rule noreply-address \[S0\]/);
  for (const result of [rewritten, movedTag, foreign]) assert.notEqual(result.status, 0);
});

test('push: a secret in an earlier commit of a new branch is found', (t) => {
  const sandbox = hookedSandbox(t);
  const remote = bareRemote(sandbox);
  commitFile(sandbox, 'a.md', 'one\n');
  assert.equal(sandbox.git(['push', '-q', remote, 'main']).status, 0);
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  commitFile(sandbox, 'b.md', `token = ${fakeGithubToken()}\n`);
  commitFile(sandbox, 'b.md', 'removed again\n');
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);

  const result = sandbox.git(['push', '-q', remote, 'HEAD:refs/heads/topic']);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\[Z0\]/);
});

test('scan-history: an app bot needs an ID as author and as committer', (t) => {
  const sandbox = hookedSandbox(t);
  const tree = sandbox.git(['mktree'], { input: '' });
  assert.equal(tree.status, 0, tree.stderr);
  const scan = (author: string, committer: string) => {
    const commit = sandbox.git(['commit-tree', tree.stdout.trim(), '-m', 'Queue merge'], {
      env: { ...sandbox.env, GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_EMAIL: committer },
    });
    assert.equal(commit.status, 0, commit.stderr);
    return runHook(sandbox, ['scan-history', commit.stdout.trim()]);
  };
  const service = 'noreply@github.com';
  const withoutId = 'example-app[bot]@users.noreply.github.com';
  const bot = `12345678+${withoutId}`;

  for (const result of [scan(bot, service), scan(service, bot)]) {
    assert.equal(result.status, 0, result.stderr);
  }
  for (const result of [scan(withoutId, service), scan(service, withoutId)]) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /identity rule noreply-address \[S0\] in author or committer/);
  }
});

test('check-text and scan-history report clean input as clean', (t) => {
  const sandbox = hookedSandbox(t);
  commitFile(sandbox, 'a.md', 'one\n');
  sandbox.write('../body.md', 'A clean pull request text.\n');

  const checkText = runHook(sandbox, ['check-text', path.join(sandbox.root, 'body.md')]);
  const history = runHook(sandbox, ['scan-history', 'HEAD']);

  assert.equal(checkText.status, 0, checkText.stderr);
  assert.match(checkText.stderr, /check-text: clean \(general part only\)/);
  assert.equal(history.status, 0, history.stderr);
});

function runHook(sandbox: Sandbox, args: readonly string[]) {
  return spawnSync(process.execPath, [HOOK_PROGRAM, ...args], {
    cwd: sandbox.repository,
    env: sandbox.env,
    encoding: 'utf8',
    windowsHide: true,
  });
}
