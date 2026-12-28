// End-to-end: pushing new refs to a destination that advertises >800 known commits.
// Exercises real `git push` with `core.hooksPath` pointing at `.githooks` and gitleaks on PATH.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';

import { temporary } from '../../packages/supervisor/test/support/temporary.ts';
import { assertSameCommitSet } from '../lib/checks.ts';
import { HookBlocked } from '../lib/process.ts';
import { HOOKS_FOLDER, createSandbox, fakeGithubToken, type Sandbox } from './sandbox.ts';

const KNOWN_COMMIT_COUNT = 850;
const OVERSIZED_BOUNDARY_COUNT = 400;
const TEST_AUTHOR = 'temrax-test <1+temrax-test@users.noreply.github.com>';
const STORE_AUTHOR = 'Temrax verify <verify@temrax.invalid>';

interface SeededTemplate {
  readonly root: string;
  readonly repoTemplate: string;
  readonly remoteTemplate: string;
  readonly mainTip: string;
  readonly sideTip: string;
  readonly recordOnlyTip: string;
}

function fastImport(sandbox: Sandbox, stream: string): void {
  const result = sandbox.git(['fast-import', '--quiet'], { input: stream });
  assert.equal(result.status, 0, `fast-import failed: ${result.stderr}`);
}

function refSha(sandbox: Sandbox, ref: string, cwd?: string): string {
  const result = sandbox.git(['rev-parse', '--verify', ref], { cwd });
  assert.equal(result.status, 0, `rev-parse ${ref} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function buildManyRefsStream(recordSecret: string): string {
  const lines: string[] = [];
  let mark = 1;
  const baseTime = 1700000000;

  // Build KNOWN_COMMIT_COUNT distinct commits on refs/pull/1/head..refs/pull/N/head,
  // with refs/heads/main pointing to the last one.
  for (let i = 1; i <= KNOWN_COMMIT_COUNT; i += 1) {
    const t = baseTime + i;
    const content = `line ${i}\n`;
    lines.push(`commit refs/pull/${i}/head`);
    lines.push(`mark :${mark}`);
    lines.push(`author ${TEST_AUTHOR} ${t} +0000`);
    lines.push(`committer ${TEST_AUTHOR} ${t} +0000`);
    lines.push(`data 12\nCommit #${String(i).padStart(4, '0')}`);
    if (i > 1) lines.push(`from :${mark - 1}`);
    lines.push(`M 100644 inline file.txt`);
    lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
    lines.push('');
    mark += 1;
  }
  const mainMark = mark - 1;
  lines.push(`reset refs/heads/main`);
  lines.push(`from :${mainMark}`);
  lines.push('');

  // A divergent known branch (refs/heads/side) branching from commit #100 for the two-boundary merge.
  const sideContent = 'side branch content\n';
  lines.push(`commit refs/heads/side`);
  lines.push(`mark :${mark}`);
  lines.push(`author ${TEST_AUTHOR} ${baseTime + 2000} +0000`);
  lines.push(`committer ${TEST_AUTHOR} ${baseTime + 2000} +0000`);
  lines.push(`data 11\nSide branch`);
  lines.push(`from :100`);
  lines.push(`M 100644 inline side.txt`);
  lines.push(`data ${Buffer.byteLength(sideContent)}\n${sideContent}`);
  lines.push('');
  mark += 1;

  // A commit advertised at the destination ONLY under a record ref (`refs/temrax/decisions`).
  // It uses the store identity (forbidden on branches) and contains a secret token so both
  // identity and gitleaks scanning must still inspect it when pushed to a branch.
  const recContent = `record-token = ${recordSecret}\n`;
  lines.push(`commit refs/temrax/decisions`);
  lines.push(`mark :${mark}`);
  lines.push(`author ${STORE_AUTHOR} ${baseTime + 3000} +0000`);
  lines.push(`committer ${STORE_AUTHOR} ${baseTime + 3000} +0000`);
  lines.push(`data 22\nTemrax decision record`);
  lines.push(`M 100644 inline decision.txt`);
  lines.push(`data ${Buffer.byteLength(recContent)}\n${recContent}`);
  lines.push('');

  return lines.join('\n');
}

function cloneSeededSandbox(
  t: TestContext,
  seed: SeededTemplate,
): { readonly sandbox: Sandbox; readonly remote: string } {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  rmSync(sandbox.repository, { recursive: true, force: true });
  cpSync(seed.repoTemplate, sandbox.repository, { recursive: true });
  const remote = path.join(sandbox.root, 'remote.git');
  cpSync(seed.remoteTemplate, remote, { recursive: true });
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  return { sandbox, remote };
}

let seeded: SeededTemplate;

before(() => {
  const root = mkdtempSync(path.join(temporary(), 'temrax-v1251-seed-'));
  const builder = createSandbox();
  try {
    fastImport(builder, buildManyRefsStream(fakeGithubToken()));
    assert.equal(builder.git(['checkout', '-q', 'main']).status, 0);
    const remoteTemplate = path.join(root, 'remote.git');
    const clone = builder.git(['clone', '-q', '--mirror', builder.repository, remoteTemplate], {
      cwd: root,
    });
    assert.equal(clone.status, 0, clone.stderr);
    const advertised = builder
      .git(['ls-remote', '--', remoteTemplate])
      .stdout.trim()
      .split(/\r?\n/);
    assert.ok(advertised.length > 800, `expected >800 advertised refs, got ${advertised.length}`);
    assert.ok(advertised.some((line) => line.endsWith('\trefs/temrax/decisions')));
    const repoTemplate = path.join(root, 'repo');
    cpSync(builder.repository, repoTemplate, { recursive: true });
    seeded = {
      root,
      repoTemplate,
      remoteTemplate,
      mainTip: refSha(builder, 'refs/heads/main'),
      sideTip: refSha(builder, 'refs/heads/side'),
      recordOnlyTip: refSha(builder, 'refs/temrax/decisions'),
    };
  } finally {
    builder.dispose();
  }
});

after(() => {
  if (seeded) rmSync(seeded.root, { recursive: true, force: true });
});

test('a clean new branch passes when the destination advertises more than 800 known commits', (t) => {
  const { sandbox, remote } = cloneSeededSandbox(t, seeded);
  assert.equal(sandbox.git(['checkout', '-q', '-b', 'topic-clean', 'main']).status, 0);
  sandbox.write('added.txt', 'clean change\n');
  assert.equal(sandbox.git(['add', 'added.txt']).status, 0);
  assert.equal(sandbox.git(['commit', '-q', '-m', 'Add clean file']).status, 0);

  const pushed = sandbox.git(['push', '-q', remote, 'topic-clean']);

  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(refSha(sandbox, 'refs/heads/topic-clean', remote), refSha(sandbox, 'HEAD'));
});

test('a planted secret in the one new commit is still found among more than 800 known commits', (t) => {
  const { sandbox, remote } = cloneSeededSandbox(t, seeded);
  assert.equal(sandbox.git(['checkout', '-q', '-b', 'topic-secret', 'main']).status, 0);
  // Create the secret commit before re-enabling hooks so pre-push is what catches it.
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  sandbox.write('secret.txt', `token = ${fakeGithubToken()}\n`);
  assert.equal(sandbox.git(['add', 'secret.txt']).status, 0);
  assert.equal(sandbox.git(['commit', '-q', '-m', 'Add config']).status, 0);
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);

  const pushed = sandbox.git(['push', '-q', remote, 'topic-secret']);

  assert.notEqual(pushed.status, 0);
  assert.match(pushed.stderr, /gitleaks rule [\w-]+ \[Z0\] in file @[0-9a-f]{12} secret\.txt/);
  assert.match(pushed.stderr, /gitleaks rule [\w-]+ \[Z0\] in commit @[0-9a-f]{12} secret\.txt/);
  assert.notEqual(
    sandbox.git(['rev-parse', '--verify', 'refs/heads/topic-secret'], { cwd: remote }).status,
    0,
  );
});

test('a commit known at the destination only under a record ref is still checked', (t) => {
  const { sandbox, remote } = cloneSeededSandbox(t, seeded);
  assert.equal(
    sandbox.git(['checkout', '-q', '-b', 'from-record', seeded.recordOnlyTip]).status,
    0,
  );
  sandbox.write('note.txt', 'clean follow-up\n');
  assert.equal(sandbox.git(['add', 'note.txt']).status, 0);
  assert.equal(sandbox.git(['commit', '-q', '-m', 'Follow-up on record commit']).status, 0);

  const pushed = sandbox.git(['push', '-q', remote, 'from-record']);

  assert.notEqual(pushed.status, 0);
  assert.match(pushed.stderr, /identity rule noreply-address \[S0\]/);
  assert.match(pushed.stderr, /gitleaks rule [\w-]+ \[Z0\] in file @[0-9a-f]{12} decision\.txt/);
  assert.match(pushed.stderr, /gitleaks rule [\w-]+ \[Z0\] in commit @[0-9a-f]{12} decision\.txt/);
  assert.notEqual(
    sandbox.git(['rev-parse', '--verify', 'refs/heads/from-record'], { cwd: remote }).status,
    0,
  );
});

test('a merge with two boundaries passes when clean and blocks a planted secret', (t) => {
  const { sandbox, remote } = cloneSeededSandbox(t, seeded);
  assert.equal(sandbox.git(['checkout', '-q', '-b', 'merge-clean', 'main']).status, 0);
  const merged = sandbox.git(['merge', '-q', '--no-edit', 'side']);
  assert.equal(merged.status, 0, merged.stderr);

  const cleanPush = sandbox.git(['push', '-q', remote, 'merge-clean']);
  assert.equal(cleanPush.status, 0, cleanPush.stderr);
  assert.equal(refSha(sandbox, 'refs/heads/merge-clean', remote), refSha(sandbox, 'HEAD'));

  // Now merge the same two boundaries with a planted secret in the merge commit itself.
  assert.equal(sandbox.git(['checkout', '-q', '-b', 'merge-secret', 'main']).status, 0);
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  assert.equal(sandbox.git(['merge', '-q', '--no-commit', '--no-ff', 'side']).status, 0);
  sandbox.write('merge-secret.txt', `token = ${fakeGithubToken()}\n`);
  assert.equal(sandbox.git(['add', 'merge-secret.txt']).status, 0);
  assert.equal(sandbox.git(['commit', '-q', '-m', 'Merge side with secret']).status, 0);
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);

  const secretPush = sandbox.git(['push', '-q', remote, 'merge-secret']);
  assert.notEqual(secretPush.status, 0);
  assert.match(
    secretPush.stderr,
    /gitleaks rule [\w-]+ \[Z0\] in file @[0-9a-f]{12} merge-secret\.txt/,
  );
});

test('a tag on a known commit passes when the destination advertises more than 800 known commits', (t) => {
  const { sandbox, remote } = cloneSeededSandbox(t, seeded);
  assert.equal(
    sandbox.git(['tag', '-a', 'v1.2.0-known', '-m', 'Release tag', seeded.mainTip]).status,
    0,
  );

  const pushed = sandbox.git(['push', '-q', remote, 'v1.2.0-known']);

  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(refSha(sandbox, 'refs/tags/v1.2.0-known^{commit}', remote), seeded.mainTip);
});

test('an oversized boundary blocks with a clear message and never scans less', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const lines: string[] = [];
  const baseTime = 1700010000;
  for (let i = 1; i <= OVERSIZED_BOUNDARY_COUNT; i += 1) {
    const content = `root ${i}\n`;
    lines.push(`commit refs/heads/root-${i}`);
    lines.push(`mark :${i}`);
    lines.push(`author ${TEST_AUTHOR} ${baseTime + i} +0000`);
    lines.push(`committer ${TEST_AUTHOR} ${baseTime + i} +0000`);
    lines.push(`data 10\nRoot #${String(i).padStart(4, '0')}`);
    lines.push(`M 100644 inline root-${i}.txt`);
    lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
    lines.push('');
  }
  fastImport(sandbox, lines.join('\n'));

  const remote = path.join(sandbox.root, 'remote.git');
  const clone = sandbox.git(['clone', '-q', '--mirror', sandbox.repository, remote], {
    cwd: sandbox.root,
  });
  assert.equal(clone.status, 0, clone.stderr);

  // Build one octopus merge commit whose OVERSIZED_BOUNDARY_COUNT parents are all known at remote.
  const mergeLines: string[] = [];
  const note = 'octopus\n';
  mergeLines.push('commit refs/heads/octopus-too-wide');
  mergeLines.push(`author ${TEST_AUTHOR} ${baseTime + 9000} +0000`);
  mergeLines.push(`committer ${TEST_AUTHOR} ${baseTime + 9000} +0000`);
  mergeLines.push('data 13\nOctopus merge');
  mergeLines.push(`from refs/heads/root-1`);
  for (let i = 2; i <= OVERSIZED_BOUNDARY_COUNT; i += 1) {
    mergeLines.push(`merge refs/heads/root-${i}`);
  }
  mergeLines.push(`M 100644 inline octopus.txt`);
  mergeLines.push(`data ${Buffer.byteLength(note)}\n${note}`);
  mergeLines.push('');
  fastImport(sandbox, mergeLines.join('\n'));

  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  const pushed = sandbox.git(['push', '-q', remote, 'octopus-too-wide']);

  assert.notEqual(pushed.status, 0);
  assert.match(pushed.stderr, /blocked \(fail closed\):.*boundary|too long/i);
  assert.notEqual(
    sandbox.git(['rev-parse', '--verify', 'refs/heads/octopus-too-wide'], { cwd: remote }).status,
    0,
  );
});

test('assertSameCommitSet blocks when the short range differs from the full commit list', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const c = 'c'.repeat(40);

  assert.doesNotThrow(() => assertSameCommitSet([a, b], [b, a]));
  assert.throws(() => assertSameCommitSet([a, b], [a]), HookBlocked);
  assert.throws(() => assertSameCommitSet([a], [a, c]), HookBlocked);
});
