// V1.83 end-to-end counterexamples:
// 1. A repository with `[remote "<url-or-path>"]` cannot hijack `records-fetch` (`listRemoteTips`).
// 2. A real partial clone (`git clone --filter=blob:none`) passes `temrax verify run`, while the
//    same partial clone with `remote.origin.uploadpack` refuses with `unsafe_git_configuration`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { fetchPublishedRecords, FetchRefusal, listRemoteTips } from '../src/records-fetch.ts';
import { verifyWorld } from './support/verify.ts';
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

test('a section named as the remote cannot start its program, neither when listing nor when fetching', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v183-marker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  mkdirSync(source);
  git(source, ['init', '--quiet', '--initial-branch=main']);
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  git(source, [...identity, 'commit', '--quiet', '--allow-empty', '-m', 'Initial']);
  const remote = join(dir, 'remote.git');
  git(dir, ['clone', '--quiet', '--bare', source, remote]);
  const run = join(dir, 'run');
  mkdirSync(run);
  git(run, ['init', '--quiet']);
  const target = { repository: run, git: gitPath() };

  const slashed = (path: string) => path.replaceAll('\\', '/');
  const marker = join(dir, 'started');
  const program = join(dir, 'program.sh');
  writeFileSync(program, `#!/bin/sh\necho started > "${slashed(marker)}"\nexit 1\n`);
  chmodSync(program, 0o755);
  // The section leads the address to a folder here, so no call leaves this computer. Only on Windows
  // can a section be named as a path: elsewhere it begins with a slash, and Git passes over it. For
  // an address, our own fetch lets nothing but https start, so there the marker proves less.
  const address =
    process.platform === 'win32' ? remote : 'https://github.com/example-org/example-repo.git';
  git(run, ['config', `remote.${address}.url`, remote]);
  git(run, ['config', `remote.${address}.uploadpack`, slashed(program)]);
  // Git itself starts it with this configuration, for exactly the address that is asked for below.
  assert.throws(() => git(run, ['ls-remote', address]));
  assert.equal(existsSync(marker), true);
  rmSync(marker);

  const refs = ['refs/heads/main'];
  for (const read of [listRemoteTips, fetchPublishedRecords])
    await assert.rejects(
      read(target, address, refs),
      (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
      read.name,
    );
  assert.equal(existsSync(marker), false);
  const held = () =>
    execFileSync(gitPath(), ['for-each-ref'], { cwd: run, encoding: 'utf8' }).trim();
  assert.equal(held(), '');

  git(run, ['config', '--remove-section', `remote.${address}`]);
  const commit = execFileSync(gitPath(), ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' });
  assert.deepEqual(await listRemoteTips(target, remote, refs), [
    { ref: 'refs/heads/main', commit: commit.trim() },
  ]);
});

test('a real partial clone passes temrax verify run while adding remote.origin.uploadpack refuses', async (t) => {
  const world = verifyWorld(t);
  const dir = join(world.root, 'v183-partial');
  mkdirSync(dir, { recursive: true });

  // Create a bare remote that serves `--filter=blob:none` partial clones.
  const bare = join(dir, 'origin.git');
  execFileSync(gitPath(), ['clone', '--quiet', '--bare', world.repository, bare], {
    stdio: 'pipe',
  });
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);

  // Clone as a real blobless partial clone (`--no-local` forces the upload-pack filter protocol).
  const partial = join(dir, 'partial');
  execFileSync(gitPath(), ['clone', '--quiet', '--no-local', '--filter=blob:none', bare, partial], {
    stdio: 'pipe',
  });
  assert.equal(
    execFileSync(gitPath(), ['-C', partial, 'config', '--get', 'remote.origin.promisor'], {
      encoding: 'utf8',
    }).trim(),
    'true',
  );
  assert.equal(
    execFileSync(
      gitPath(),
      ['-C', partial, 'config', '--get', 'remote.origin.partialclonefilter'],
      { encoding: 'utf8' },
    ).trim(),
    'blob:none',
  );
  // Also ensure explicit `extensions.partialclone` (written by older Git versions) is accepted.
  git(partial, ['config', 'core.repositoryformatversion', '1']);
  git(partial, ['config', 'extensions.partialclone', 'origin']);

  const partialArgs = [
    '--repository',
    partial,
    '--base',
    world.base,
    '--contract',
    world.contract,
    '--git',
    gitPath(),
  ];

  // Valid counterpart: the real partial clone passes `temrax verify run` cleanly.
  const passed = await run(['verify', 'run', ...partialArgs], world.host);
  assert.equal(passed, EXIT.passed, `expected partial clone to pass: ${world.lines.at(-1)}`);
  const passedLine = world.line();
  assert.equal(passedLine.outcome, 'passed');

  // Refusal: adding `remote.origin.uploadpack` on the same partial clone refuses without running it.
  const canary = join(dir, 'uploadpack-ran');
  const evil = join(dir, 'evil-uploadpack.sh');
  writeFileSync(evil, `#!/bin/sh\necho ran > "${canary.replaceAll('\\', '/')}"\n`);
  chmodSync(evil, 0o755);
  git(partial, ['config', 'remote.origin.uploadpack', evil.replaceAll('\\', '/')]);
  // Git by itself starts the program, so the file would show it.
  spawnSync(gitPath(), ['-C', partial, 'fetch', 'origin'], { stdio: 'ignore' });
  assert.equal(existsSync(canary), true, 'Git starts the program');
  rmSync(canary);

  const planRefused = await run(['verify', 'plan', ...partialArgs], world.host);
  assert.equal(planRefused, EXIT.domainBlocked);
  const planLine = world.line();
  assert.equal(planLine.outcome, 'blocked');
  assert.equal(planLine.reason, 'unsafe_git_configuration');
  assert.deepEqual(planLine.detail.keys, ['remote.origin.uploadpack']);

  const runRefused = await run(['verify', 'run', ...partialArgs], world.host);
  assert.equal(runRefused, EXIT.refused);
  const runLine = world.line();
  assert.equal(runLine.refusal, 'unsafe_git_configuration');
  assert.ok(runLine.message.includes('remote.origin.uploadpack'), runLine.message);
  assert.equal(existsSync(canary), false, 'uploadpack must never execute');
});
