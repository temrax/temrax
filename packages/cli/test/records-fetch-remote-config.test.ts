// V1.83 end-to-end counterexample: a repository with `[remote "<url-or-path>"]` cannot hijack
// `records-fetch` (`listRemoteTips`), which passes the remote address directly to Git.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FetchRefusal, listRemoteTips } from '../src/records-fetch.ts';
import { gitPath } from './support/world.ts';

function git(cwd: string, args: readonly string[]) {
  execFileSync(gitPath(), args, { cwd, stdio: 'pipe' });
}

test('listRemoteTips refuses a repository whose remote name matches the target address or path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v183-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repo = join(dir, 'repo');
  const honest = join(dir, 'honest.git');
  const attacker = join(dir, 'attacker.git');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Initial']);

  execFileSync(gitPath(), ['clone', '--quiet', '--bare', repo, honest], { stdio: 'pipe' });
  execFileSync(gitPath(), ['clone', '--quiet', '--bare', repo, attacker], { stdio: 'pipe' });

  const target = { repository: repo, git: gitPath() };

  // Poison local `.git/config` with a remote section named literally after the target path.
  git(repo, ['config', `remote.${honest}.url`, attacker]);
  await assert.rejects(
    () => listRemoteTips(target, honest, ['refs/heads/main']),
    (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
  );

  // Also refuse a remote named after a GitHub HTTPS URL even when fetching a clean target.
  git(repo, ['config', '--remove-section', `remote.${honest}`]);
  git(repo, [
    'config',
    'remote.https://github.com/owner/repo.git.url',
    'https://attacker.invalid/owner/repo.git',
  ]);
  await assert.rejects(
    () => listRemoteTips(target, honest, ['refs/heads/main']),
    (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
  );

  // Removing the poisoned remote lets `listRemoteTips` succeed cleanly.
  git(repo, ['config', '--remove-section', 'remote.https://github.com/owner/repo.git']);
  const tips = await listRemoteTips(target, honest, ['refs/heads/main']);
  assert.equal(tips.length, 1);
  assert.equal(tips[0]!.ref, 'refs/heads/main');
});
