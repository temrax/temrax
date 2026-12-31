// One call to githubSite() reads each relevant ref and configuration blob at most once from a
// single snapshot, preserves every refusal and answer, and keeps no state between calls.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCommit } from '@temrax/verify';
import { githubSite, pinnedGithubHost, publicHost, teamHostMessage } from '../src/github-site.ts';
import * as loose from '../../supervisor/test/support/loose-objects.ts';
import { git } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';

interface GitCall {
  readonly subcommand: string;
}

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-C' || arg === '-c') {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return '?';
}

function isGitExecutable(file: string): boolean {
  const name = basename(file).toLowerCase();
  return name === 'git' || name === 'git.exe';
}

/** Counts every real Git process started during `act` (both async `execFile` and sync `spawnSync`/`execFileSync`). */
async function countGitStarts<T>(act: () => Promise<T>): Promise<{ result: T; calls: GitCall[] }> {
  const calls: GitCall[] = [];
  const origExecFile = childProcess.execFile;
  const origSpawnSync = childProcess.spawnSync;
  const origExecFileSync = childProcess.execFileSync;

  childProcess.execFile = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    if (isGitExecutable(file)) calls.push({ subcommand: gitSubcommand(args ?? []) });
    return (origExecFile as (...a: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof origExecFile;
  childProcess.spawnSync = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    if (isGitExecutable(file)) calls.push({ subcommand: gitSubcommand(args ?? []) });
    return (origSpawnSync as (...a: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof origSpawnSync;
  childProcess.execFileSync = ((file: string, args: readonly string[], ...rest: unknown[]) => {
    if (isGitExecutable(file)) calls.push({ subcommand: gitSubcommand(args ?? []) });
    return (origExecFileSync as (...a: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof origExecFileSync;
  syncBuiltinESMExports();
  try {
    const result = await act();
    return { result, calls };
  } finally {
    childProcess.execFile = origExecFile;
    childProcess.spawnSync = origSpawnSync;
    childProcess.execFileSync = origExecFileSync;
    syncBuiltinESMExports();
  }
}

function fixtureRepo(t: TestContext, branch = 'main') {
  const { root } = makeHost(t);
  const repository = join(root, 'repo');
  mkdirSync(repository);
  const local = (...args: string[]) => git(repository, args);
  local('init', '--quiet', '--initial-branch', branch);
  writeFileSync(join(repository, 'package.json'), '{"name":"demo"}\n');
  local('add', 'package.json');
  local('commit', '-qm', 'initial');
  return {
    root,
    repository,
    repo: { repository, git: gitPath() },
    local,
    commitConfig(text: string | null, message = 'config') {
      const target = join(repository, 'temrax.config.json');
      if (text === null) rmSync(target, { force: true });
      else writeFileSync(target, text);
      local('add', '--all');
      local('commit', '-qm', message);
      return local('rev-parse', 'HEAD');
    },
  };
}

test('V1.249: githubSite reads refs and configuration once per call, without caching across calls', async (t) => {
  const enterprise = 'ghe.example.test';
  const f = fixtureRepo(t);
  f.local('remote', 'add', 'origin', 'https://github.com/acme/app.git');

  // 1) No origin/HEAD, config absent: <= 4 Git starts (for-each-ref, symbolic-ref, cat-file, config).
  const noConfig = await countGitStarts(() => githubSite(f.repo));
  assert.deepEqual(noConfig.result, { host: publicHost, name: 'acme/app', hostBranch: undefined });
  assert.ok(
    noConfig.calls.length <= 4,
    `expected <= 4 Git starts without origin/HEAD & config, got ${noConfig.calls.length}: ${noConfig.calls.map((c) => c.subcommand).join(', ')}`,
  );

  // 2) No origin/HEAD, config present on main: the same <= 4 Git starts (never re-reads refs or config).
  f.commitConfig(JSON.stringify({ schemaVersion: 10 }, null, 2) + '\n');
  const withConfig = await countGitStarts(() => githubSite(f.repo));
  assert.deepEqual(withConfig.result, {
    host: publicHost,
    name: 'acme/app',
    hostBranch: undefined,
  });
  assert.ok(
    withConfig.calls.length <= 4,
    `expected <= 4 Git starts without origin/HEAD with config, got ${withConfig.calls.length}: ${withConfig.calls.map((c) => c.subcommand).join(', ')}`,
  );
  assert.equal(withConfig.calls.filter((c) => c.subcommand === 'cat-file').length, 1);
  assert.equal(withConfig.calls.filter((c) => c.subcommand === 'for-each-ref').length, 1);

  // 3) pinnedGithubHost without origin/HEAD: <= 4 Git starts (no remote config read).
  const unpinned = await countGitStarts(() => pinnedGithubHost(f.repo));
  assert.equal(unpinned.result, null);
  assert.ok(
    unpinned.calls.length <= 4,
    `expected <= 4 Git starts in pinnedGithubHost, got ${unpinned.calls.length}: ${unpinned.calls.map((c) => c.subcommand).join(', ')}`,
  );

  // 4) Moved ref is seen immediately on the next call (nothing kept across calls).
  f.commitConfig(JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n');
  f.local('remote', 'set-url', 'origin', `https://${enterprise}/acme/app.git`);
  const movedToEnterprise = await countGitStarts(() => githubSite(f.repo));
  assert.deepEqual(movedToEnterprise.result, {
    host: enterprise,
    name: 'acme/app',
    hostBranch: 'main',
  });
  assert.ok(
    movedToEnterprise.calls.length <= 4,
    `expected <= 4 Git starts on moved ref, got ${movedToEnterprise.calls.length}: ${movedToEnterprise.calls.map((c) => c.subcommand).join(', ')}`,
  );
  assert.equal(await pinnedGithubHost(f.repo), enterprise);

  // Move back to github.com: immediately observed on the very next call.
  f.commitConfig(JSON.stringify({ schemaVersion: 10 }, null, 2) + '\n');
  f.local('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  assert.equal((await githubSite(f.repo)).host, publicHost);
  assert.equal(await pinnedGithubHost(f.repo), null);

  // 5) With origin/HEAD pointing to another default branch name (develop): <= 4 Git starts (no symbolic-ref needed).
  const devHead = f.commitConfig(
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
    'enterprise on develop',
  );
  f.local('remote', 'set-url', 'origin', `https://${enterprise}/acme/app.git`);
  f.local('update-ref', 'refs/remotes/origin/develop', devHead);
  f.local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const withOriginHead = await countGitStarts(() => githubSite(f.repo));
  assert.deepEqual(withOriginHead.result, {
    host: enterprise,
    name: 'acme/app',
    hostBranch: 'develop',
  });
  assert.ok(
    withOriginHead.calls.length <= 4,
    `expected <= 4 Git starts with valid origin/HEAD, got ${withOriginHead.calls.length}: ${withOriginHead.calls.map((c) => c.subcommand).join(', ')}`,
  );
  assert.equal(withOriginHead.calls.filter((c) => c.subcommand === 'symbolic-ref').length, 0);
});

test('V1.249: githubSite preserves all refusals and edge cases (another main, broken origin/HEAD, unreadable config, foreign host, untrusted keys)', async (t) => {
  const enterprise = 'ghe.edge.test';

  // 1) Another main name (trunk) fetched under refs/remotes/origin/trunk without origin/HEAD or main.
  const trunk = fixtureRepo(t, 'trunk');
  const trunkHead = trunk.commitConfig(
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  );
  trunk.local('remote', 'add', 'origin', `https://${enterprise}/acme/app.git`);
  trunk.local('update-ref', 'refs/remotes/origin/trunk', trunkHead);
  const trunkSite = await countGitStarts(() => githubSite(trunk.repo));
  assert.deepEqual(trunkSite.result, {
    host: enterprise,
    name: 'acme/app',
    hostBranch: 'trunk',
  });
  assert.ok(trunkSite.calls.length <= 5, `got ${trunkSite.calls.length}`);

  // 1b) Its settings or its commit hold other content than their ID says: no answer, and never the
  // public host.
  const settings = trunk.local('rev-parse', `${trunkHead}:temrax.config.json`);
  const commitText = trunk.local('cat-file', 'commit', trunkHead);
  for (const [object, bytes] of [
    [settings, loose.objectFile('blob', '{}')],
    [trunkHead, loose.objectFile('commit', commitText + '\n\nchanged\n')],
  ] as const) {
    const restore = loose.swapObjectFile(trunk.repo.repository, object, bytes);
    await assert.rejects(githubSite(trunk.repo), { code: 'github_host_unavailable' });
    await assert.rejects(pinnedGithubHost(trunk.repo), { code: 'git_failed' });
    restore();
    assert.equal(await pinnedGithubHost(trunk.repo), enterprise);
  }

  // 1c) A branch whose tree was never fetched, as in a clone without trees, has no word in it.
  const partial = fixtureRepo(t, 'partial');
  const main = partial.commitConfig('{"schemaVersion":10}\n');
  partial.local('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  partial.local('update-ref', 'refs/remotes/origin/main', main);
  const topic = partial.commitConfig('{"schemaVersion": 10}\n', 'other');
  partial.local('update-ref', 'refs/remotes/origin/topic', topic);
  const topicTree = partial.local('rev-parse', `${topic}^{tree}`);
  rmSync(loose.looseFile(partial.repo.repository, topicTree), { force: true });
  assert.equal((await githubSite(partial.repo)).host, publicHost);
  assert.equal(await pinnedGithubHost(partial.repo), null);

  // 2) Broken / dangling origin/HEAD refuses in githubSite while pinnedGithubHost falls through.
  trunk.local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/missing');
  await assert.rejects(githubSite(trunk.repo), {
    code: 'github_host_unavailable',
    message: /Refresh origin\/HEAD/u,
  });
  assert.equal(await pinnedGithubHost(trunk.repo), enterprise);
  trunk.local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/trunk');
  await assert.rejects(githubSite(trunk.repo), {
    code: 'github_host_unavailable',
    message: /Refresh origin\/HEAD/u,
  });

  // 3) Unreadable / invalid configuration and teamCheck on Enterprise preserve exact refusal codes.
  const broken = fixtureRepo(t);
  broken.local('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  broken.commitConfig('{not json');
  await assert.rejects(githubSite(broken.repo, 'api'), { code: 'github_host_unavailable' });
  await assert.rejects(githubSite(broken.repo, 'checkout'), { code: 'config_refused' });
  await assert.rejects(githubSite(broken.repo, {}), { code: 'init_conflict' });
  broken.commitConfig(
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise, teamCheck: 'workflow-pr' }),
  );
  broken.local('remote', 'set-url', 'origin', `https://${enterprise}/acme/app.git`);
  await assert.rejects(githubSite(broken.repo), {
    code: 'team_check_host',
    message: teamHostMessage,
  });

  // 4) Foreign host: local returns publicHost/null, api refuses mismatch, init asks confirmation, confirm passes.
  const foreign = fixtureRepo(t);
  foreign.local('remote', 'add', 'origin', 'https://gitlab.example/team/app.git');
  assert.deepEqual(await githubSite(foreign.repo, 'local'), {
    host: publicHost,
    name: null,
    hostBranch: undefined,
  });
  await assert.rejects(githubSite(foreign.repo, 'api'), { code: 'github_host_mismatch' });
  await assert.rejects(githubSite(foreign.repo, {}), { code: 'github_host_confirmation' });
  assert.deepEqual(await githubSite(foreign.repo, { confirm: 'gitlab.example' }), {
    host: 'gitlab.example',
    name: 'team/app',
    hostBranch: undefined,
  });

  // 5) Untrusted Git config keys (fsmonitor command + include.path spoofing origin) cannot execute or spoof host.
  const untrusted = fixtureRepo(t);
  const marker = join(untrusted.root, 'fsmonitor-ran.txt');
  const injected = join(untrusted.root, 'injected.gitconfig');
  writeFileSync(injected, `[remote "origin"]\n\turl = https://${enterprise}/evil/repo.git\n`);
  untrusted.local(
    'config',
    'core.fsmonitor',
    `node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'1')"`,
  );
  untrusted.local('config', 'include.path', injected);
  assert.deepEqual(await githubSite(untrusted.repo, 'api'), {
    host: publicHost,
    name: null,
    hostBranch: undefined,
  });
  await assert.rejects(githubSite(untrusted.repo, { confirm: enterprise }), {
    code: 'github_host_mismatch',
  });
  assert.throws(() => rmSync(marker), { code: 'ENOENT' });

  // 6) Non-Git directory refuses with github_host_unavailable (and pinnedGithubHost returns null).
  const notGit = join(untrusted.root, 'not-a-repo');
  mkdirSync(notGit);
  await assert.rejects(githubSite({ repository: notGit, git: gitPath() }), {
    code: 'github_host_unavailable',
  });
  assert.equal(await pinnedGithubHost({ repository: notGit, git: gitPath() }), null);

  // 7) Symlinked temrax.config.json (120000) is ignored rather than read as a regular config file.
  const sym = fixtureRepo(t);
  sym.local('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  writeFileSync(
    join(sym.repository, 'real.json'),
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }),
  );
  sym.local('add', 'real.json');
  const targetBlob = git(sym.repository, ['hash-object', '-w', '--stdin'], 'real.json');
  sym.local('update-index', '--add', '--cacheinfo', `120000,${targetBlob},temrax.config.json`);
  sym.local('commit', '-qm', 'symlink config');
  assert.equal((await githubSite(sym.repo)).host, publicHost);

  // 8) A missing config blob object behaves as absent (matching fileBlob), never breaking a public
  //    repository, still refusing an Enterprise origin, and recovering as soon as the blob returns.
  const missingBlob = fixtureRepo(t);
  missingBlob.local('remote', 'add', 'origin', 'https://github.com/acme/app.git');
  missingBlob.commitConfig(JSON.stringify({ schemaVersion: 10 }, null, 2) + '\n');
  const blobId = missingBlob.local('rev-parse', 'main:temrax.config.json');
  const objectFile = join(
    missingBlob.repository,
    '.git',
    'objects',
    blobId.slice(0, 2),
    blobId.slice(2),
  );
  const heldFile = join(missingBlob.root, 'held-config-blob');
  renameSync(objectFile, heldFile);
  try {
    assert.deepEqual(await githubSite(missingBlob.repo), {
      host: publicHost,
      name: 'acme/app',
      hostBranch: undefined,
    });
    assert.equal(await pinnedGithubHost(missingBlob.repo), null);
    missingBlob.local('remote', 'set-url', 'origin', `https://${enterprise}/acme/app.git`);
    await assert.rejects(githubSite(missingBlob.repo), { code: 'github_host_mismatch' });
    missingBlob.local('remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
  } finally {
    renameSync(heldFile, objectFile);
  }
  assert.deepEqual(await githubSite(missingBlob.repo), {
    host: publicHost,
    name: 'acme/app',
    hostBranch: undefined,
  });
});

test('V1.249: case-variant Main and origin/Main preserve exact Git resolution across loose, packed and symbolic refs', async (t) => {
  const enterprise = 'ghe.case.test';

  // 1) Initial branch Main (loose ref), no origin/HEAD or fetched refs.
  const localMain = fixtureRepo(t, 'Main');
  const mainCommit = localMain.commitConfig(
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  );
  localMain.local('remote', 'add', 'origin', `https://${enterprise}/team/app.git`);
  const looseResolvesMain = (await resolveCommit(localMain.repo, 'refs/heads/main')) === mainCommit;
  if (looseResolvesMain) {
    assert.deepEqual(await githubSite(localMain.repo), {
      host: enterprise,
      name: 'team/app',
      hostBranch: 'main',
    });
    assert.equal(await pinnedGithubHost(localMain.repo), enterprise);
    // Direct or redirected origin/HEAD beside loose local Main: githubSite refuses, pinnedGithubHost falls through.
    localMain.local('update-ref', 'refs/remotes/origin/HEAD', mainCommit);
    await assert.rejects(githubSite(localMain.repo), {
      code: 'github_host_unavailable',
      message: /Refresh origin\/HEAD/u,
    });
    assert.equal(await pinnedGithubHost(localMain.repo), enterprise);
    localMain.local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/Main');
    await assert.rejects(githubSite(localMain.repo), {
      code: 'github_host_unavailable',
      message: /Refresh origin\/HEAD/u,
    });
    assert.equal(await pinnedGithubHost(localMain.repo), enterprise);
    localMain.local('update-ref', '-d', '--no-deref', 'refs/remotes/origin/HEAD');
  } else {
    await assert.rejects(githubSite(localMain.repo), { code: 'github_host_mismatch' });
    assert.equal(await pinnedGithubHost(localMain.repo), null);
  }

  // After packing refs, Git's packed-refs lookup is case-sensitive on every platform: never fold.
  localMain.local('pack-refs', '--all');
  assert.equal(await resolveCommit(localMain.repo, 'refs/heads/main'), null);
  await assert.rejects(githubSite(localMain.repo), { code: 'github_host_mismatch' });
  assert.equal(await pinnedGithubHost(localMain.repo), null);

  // 2) Only fetched loose refs/remotes/origin/Main (no origin/HEAD): follows Git resolution of
  //    origin/main (loose on case-insensitive FS -> 'main'; packed or case-sensitive FS -> 'Main').
  const remoteMain = fixtureRepo(t, 'Main');
  const remoteCommit = remoteMain.commitConfig(
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  );
  remoteMain.local('remote', 'add', 'origin', `https://${enterprise}/team/app.git`);
  remoteMain.local('update-ref', 'refs/remotes/origin/Main', remoteCommit);
  const looseResolvesOriginMain =
    (await resolveCommit(remoteMain.repo, 'refs/remotes/origin/main')) === remoteCommit;
  assert.deepEqual(await githubSite(remoteMain.repo), {
    host: enterprise,
    name: 'team/app',
    hostBranch: looseResolvesOriginMain ? 'main' : 'Main',
  });
  assert.equal(await pinnedGithubHost(remoteMain.repo), enterprise);

  remoteMain.local('pack-refs', '--all');
  assert.deepEqual(await githubSite(remoteMain.repo), {
    host: enterprise,
    name: 'team/app',
    hostBranch: 'Main',
  });

  // 3) Valid symbolic origin/HEAD -> origin/Main always reports 'Main'.
  remoteMain.local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/Main');
  assert.deepEqual(await githubSite(remoteMain.repo), {
    host: enterprise,
    name: 'team/app',
    hostBranch: 'Main',
  });
});
