// End-to-end: real `git commit` and `git push` in a sandbox repository whose core.hooksPath is
// this folder. gitleaks must be on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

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

test('key unset: a clean commit passes', (t) => {
  const sandbox = hookedSandbox(t);

  const result = commitFile(sandbox, 'notes.md', 'plain text\n');

  assert.equal(result.status, 0, result.stderr);
});

test('key unset: a general hit in a file blocks and the hit text is not printed', (t) => {
  const sandbox = hookedSandbox(t);
  const sessionId = fakeSessionId();

  const result = commitFile(sandbox, 'notes.md', `session ${sessionId}\n`);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /general\.txt rule line \d+ \[Z12\] in file notes\.md line 1/);
  assert.ok(!result.stderr.includes(sessionId));
});

test('key unset: a general hit in a commit message blocks', (t) => {
  const sandbox = hookedSandbox(t);

  const result = commitFile(sandbox, 'notes.md', 'plain\n', `Fix ${fakeTicketId()}`);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /\[Z8\] in commit message line 1/);
});

test('a full requirement ID passes, a bare ticket-style ID blocks', (t) => {
  const sandbox = hookedSandbox(t);

  const full = commitFile(
    sandbox,
    'a.md',
    `Covers ${fakeRequirementId()}.\n`,
    `Cover ${fakeRequirementId()}`,
  );
  const bare = commitFile(sandbox, 'b.md', `Covers ${fakeTicketId()}.\n`);

  assert.equal(full.status, 0, full.stderr);
  assert.notEqual(bare.status, 0);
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

// Pull request numbers are built at run time, so this file does not match the rule it tests.
const squashSuffix = (digits: string): string => ` (${['#', digits].join('')})`;

/** Commits without hooks, as GitHub does when it squashes a pull request. */
function commitWithoutHooks(sandbox: Sandbox, file: string, content: string, message: string) {
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  const result = commitFile(sandbox, file, content, message);
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  assert.equal(result.status, 0, result.stderr);
}

test('commit-msg: the squash suffix on line 1 passes, the same suffix in the body blocks', (t) => {
  const sandbox = hookedSandbox(t);

  const subject = commitFile(sandbox, 'a.md', 'one\n', `Fix the scan${squashSuffix('100')}`);
  const body = commitFile(sandbox, 'b.md', 'two\n', `Fix the scan\n\nSee${squashSuffix('100')}`);

  assert.equal(subject.status, 0, subject.stderr);
  assert.notEqual(body.status, 0);
  assert.match(body.stderr, /\[Z10\] in commit message line 3/);
});

test('scan-history: a squash subject is clean, extra text after the suffix is a hit', (t) => {
  const sandbox = hookedSandbox(t);
  commitWithoutHooks(sandbox, 'a.md', 'one\n', `Fix the scan${squashSuffix('100')}`);
  const clean = runHook(sandbox, ['scan-history', 'HEAD']);
  commitWithoutHooks(sandbox, 'b.md', 'two\n', `Fix the scan${squashSuffix('101')} again`);

  const hit = runHook(sandbox, ['scan-history', 'HEAD']);

  assert.equal(clean.status, 0, clean.stderr);
  assert.notEqual(hit.status, 0);
  assert.match(hit.stderr, /\[Z10\] in message of [0-9a-f]{12} line 1/);
  assert.equal([...hit.stderr.matchAll(/\[Z10\]/g)].length, 1);
});

test('push: an existing branch that merged main is not blocked by main commits', (t) => {
  const sandbox = hookedSandbox(t);
  const remote = bareRemote(sandbox);
  commitFile(sandbox, 'a.md', 'one\n');
  sandbox.git(['branch', 'topic']);
  assert.equal(sandbox.git(['push', '-q', remote, 'main', 'topic']).status, 0);
  // main receives a commit that today's list would block, as an older squash did.
  commitWithoutHooks(sandbox, 'b.md', 'two\n', `Old squash\n\nSee${squashSuffix('100')}`);
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  assert.equal(sandbox.git(['push', '-q', remote, 'main']).status, 0);
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  sandbox.git(['switch', '-q', 'topic']);
  commitFile(sandbox, 'c.md', 'three\n', 'Topic work');
  assert.equal(sandbox.git(['merge', '-q', '--no-edit', 'main']).status, 0);

  const merged = sandbox.git(['push', '-q', remote, 'topic']);
  commitWithoutHooks(sandbox, 'd.md', 'four\n', `Topic\n\nSee${squashSuffix('101')}`);
  const ownHit = sandbox.git(['push', '-q', remote, 'topic']);

  assert.equal(merged.status, 0, merged.stderr);
  assert.notEqual(ownHit.status, 0);
  assert.match(ownHit.stderr, /\[Z10\] in message of [0-9a-f]{12} line 3/);
  assert.equal([...ownHit.stderr.matchAll(/\[Z10\]/g)].length, 1);
});

test('push: a commit below an advertised ref of a shallow destination is never sent', (t) => {
  // The hook leaves out what any advertised ref reaches. Git's own push sends the same set, so a
  // commit the hook leaves out never reaches the destination, even when that one lacks it.
  const sandbox = hookedSandbox(t);
  commitFile(sandbox, 'a.md', 'one\n');
  sandbox.git(['branch', 'topic']);
  commitWithoutHooks(sandbox, 'b.md', 'two\n', `Below main\n\nSee${squashSuffix('100')}`);
  const below = sandbox.git(['rev-parse', 'HEAD']).stdout.trim();
  commitFile(sandbox, 'm.md', 'three\n', 'Main tip');
  const remote = path.join(sandbox.root, 'shallow.git');
  const source = pathToFileURL(sandbox.repository).href;
  const clone = sandbox.git(
    ['clone', '-q', '--bare', '--depth', '1', '--no-single-branch', source, remote],
    { cwd: sandbox.root },
  );
  assert.equal(clone.status, 0, clone.stderr);
  sandbox.git(['switch', '-q', 'topic']);
  sandbox.git(['merge', '-q', '--ff-only', below]);
  commitFile(sandbox, 'c.md', 'four\n', 'Topic work');

  const push = sandbox.git(['push', '-q', remote, 'topic']);
  const arrived = sandbox.git(['cat-file', '-e', `${below}^{commit}`], { cwd: remote });

  assert.notEqual(push.status, 0);
  assert.ok(!/\[Z10\]/.test(push.stderr), push.stderr);
  assert.notEqual(arrived.status, 0, 'the commit below the advertised ref reached the destination');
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
