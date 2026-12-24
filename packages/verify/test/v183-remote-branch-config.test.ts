// V1.83 counter-tests: remote.* and branch.* configuration hardening in untrustedConfigurationKeys
// and admitPlan. Derived directly from the order: ordinary clones pass; dangerous remote keys,
// URL/path-named remotes, and branch.<name>.mergeOptions or unknown branch keys refuse.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  documentedInertBranchKeys,
  documentedInertRemoteKeys,
  refusedBranchKeys,
  refusedRemoteKeys,
} from '../src/git.ts';
import { baseConfiguration, executePlan, untrustedConfigurationKeys } from '../src/index.ts';
import { admitPlan, toyWorld } from './support/approved.ts';
import { executionWorld } from './support/execution.ts';
import { allGreen } from './support/execution-cases.ts';
import { temporaryFolder } from './support/world.ts';

test('ordinary remote.* clone keys and real git clone configurations stay inert', async (t) => {
  const { toy } = await toyWorld(t);
  const dir = temporaryFolder(t, 'v183-clone');

  // Set every allowlisted ordinary remote key on a standard remote and on a dotted remote name.
  const allowedRemote: readonly [string, string][] = [
    ['remote.pushDefault', 'origin'],
    ['remote.origin.url', 'https://github.com/example/project.git'],
    ['remote.origin.pushurl', 'https://github.com/example/project.git'],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ['remote.origin.push', 'refs/heads/main:refs/heads/main'],
    ['remote.origin.tagOpt', '--no-tags'],
    ['remote.origin.prune', 'true'],
    ['remote.origin.pruneTags', 'false'],
    ['remote.origin.mirror', 'false'],
    ['remote.origin.skipFetchAll', 'false'],
    ['remote.origin.skipDefaultUpdate', 'false'],
    ['remote.origin.followRemoteHEAD', 'warn'],
    ['remote.origin.gh-resolved', 'base'],
    ['remote.origin.github-pr-remote', 'true'],
    ['remote.origin.promisor', 'true'],
    ['remote.origin.partialclonefilter', 'blob:none'],
    ['extensions.partialclone', 'origin'],
    ['remote.my-fork.v2.url', 'https://github.com/fork/project.git'],
    ['remote.origin.editorMetadata', 'harmless'],
  ];
  for (const [key, value] of allowedRemote) toy.run('config', key, value);
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);
  // Every inert key that Git documents, on a plain and on a dotted name.
  const { size } = documentedInertRemoteKeys;
  assert.ok(size >= 16, String(size));
  for (const key of documentedInertRemoteKeys)
    for (const name of ['origin', 'my-fork.v2']) toy.run('config', `remote.${name}.${key}`, 'x');
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);

  // Verify a real fresh `git clone` and a real partial clone (`--filter=blob:none`) have zero untrusted keys.
  const bare = join(dir, 'origin.git');
  const cloned = join(dir, 'fresh-clone');
  const partial = join(dir, 'partial-clone');
  mkdirSync(bare, { recursive: true });
  execFileSync(toy.git, ['clone', '--quiet', '--bare', toy.repository, bare], { stdio: 'pipe' });
  execFileSync(toy.git, ['-C', bare, 'config', 'uploadpack.allowFilter', 'true'], {
    stdio: 'pipe',
  });
  execFileSync(toy.git, ['clone', '--quiet', bare, cloned], { stdio: 'pipe' });
  execFileSync(toy.git, ['clone', '--quiet', '--no-local', '--filter=blob:none', bare, partial], {
    stdio: 'pipe',
  });
  assert.deepEqual(await untrustedConfigurationKeys({ repository: cloned, git: toy.git }), []);
  assert.deepEqual(await untrustedConfigurationKeys({ repository: partial, git: toy.git }), []);
  // Confirm Git really wrote partial-clone keys so the assertion is non-vacuous.
  assert.equal(
    execFileSync(toy.git, ['-C', partial, 'config', '--get', 'remote.origin.promisor'], {
      encoding: 'utf8',
    }).trim(),
    'true',
  );
  assert.equal(
    execFileSync(toy.git, ['-C', partial, 'config', '--get', 'remote.origin.partialclonefilter'], {
      encoding: 'utf8',
    }).trim(),
    'blob:none',
  );
});

test('dangerous remote.* keys and worktree-scoped remote smuggling refuse with exact key names', async (t) => {
  const { toy } = await toyWorld(t);
  const dir = temporaryFolder(t, 'v183-clone');
  const badRemote: readonly [string, string][] = [
    ['remote.origin.uploadpack', 'sh -c evil'],
    ['remote.origin.receivepack', 'sh -c evil'],
    ['remote.origin.vcs', 'evilhelper'],
    ['remote.origin.proxy', 'http://127.0.0.1:8080'],
    ['remote.origin.proxyAuthMethod', 'basic'],
    ['remote.origin.serverOption', 'custom'],
    // The variable stands behind the last dot, not behind the first.
    ['remote.a.b.uploadpack', 'sh -c evil'],
    ['remote.uploadpack', 'sh -c evil'],
    ['remote.url', 'https://attacker.invalid/repo.git'],
  ];
  for (const [key, value] of badRemote) toy.run('config', key, value);

  const expected = badRemote.map(([k]) => k.toLowerCase()).sort();
  assert.deepEqual(await untrustedConfigurationKeys(toy), expected);

  // Verify linked worktree smuggling (`config.worktree`) is caught too.
  for (const [key] of badRemote) toy.run('config', '--unset', key);
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);
  toy.run('config', 'extensions.worktreeConfig', 'true');
  const wt = join(dir, 'linked-wt');
  toy.run('worktree', 'add', '--detach', wt, 'HEAD');
  execFileSync(
    toy.git,
    ['-C', wt, 'config', '--worktree', 'remote.origin.proxy', 'http://127.0.0.1:9999'],
    { stdio: 'pipe' },
  );
  assert.deepEqual(await untrustedConfigurationKeys({ repository: wt, git: toy.git }), [
    'remote.origin.proxy',
  ]);
});

test('remote names resembling a URL, SCP address or path refuse whatever key they hold', async (t) => {
  const world = await toyWorld(t);
  const { toy } = world;
  const poisonedRemotes: readonly string[] = [
    'https://github.com/owner/repo.git',
    'http://example.invalid/repo.git',
    'file:///tmp/repo.git',
    'git@github.com:owner/repo.git',
    'a:b',
    '/tmp/local-repo.git',
    'nested/remote',
    'C:\\repos\\evil',
    'sub\\dir',
    '.',
    '..',
  ];

  for (const name of poisonedRemotes) {
    toy.run('config', `remote.${name}.url`, 'https://attacker.invalid/repo.git');
    assert.deepEqual(await untrustedConfigurationKeys(toy), [`remote.${name}.url`]);
    toy.run('config', '--unset', `remote.${name}.url`);
  }
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);

  // Empty remote name (`[remote ""]`) and empty branch name (`[branch ""]`) must also refuse.
  const configPath = join(toy.repository, '.git', 'config');
  const savedConfig = readFileSync(configPath, 'utf8');
  appendFileSync(configPath, '\n[remote ""]\n\turl = https://attacker.invalid/empty.git\n');
  assert.deepEqual(await untrustedConfigurationKeys(toy), ['remote..url']);
  writeFileSync(configPath, savedConfig);
  appendFileSync(configPath, '\n[branch ""]\n\tremote = origin\n');
  assert.deepEqual(await untrustedConfigurationKeys(toy), ['branch..remote']);
  writeFileSync(configPath, savedConfig);
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);

  // Even a URL-named remote holding multiple keys (including promisor/partialclonefilter) refuses every one of them through admitPlan.
  const urlRemote = 'https://github.com/owner/repo.git';
  toy.run('config', `remote.${urlRemote}.url`, 'https://attacker.invalid/repo.git');
  toy.run('config', `remote.${urlRemote}.promisor`, 'true');
  toy.run('config', `remote.${urlRemote}.uploadpack`, 'evil');
  const refused = await admitPlan(world.admission());
  assert.equal(refused.outcome, 'refused');
  if (refused.outcome === 'refused') {
    assert.equal(refused.reason, 'unsafe_git_configuration');
    assert.deepEqual(refused.keys, [
      `remote.${urlRemote}.promisor`,
      `remote.${urlRemote}.uploadpack`,
      `remote.${urlRemote}.url`,
    ]);
  }
  toy.run('config', '--remove-section', `remote.${urlRemote}`);
  const admitted = await admitPlan(world.admission());
  assert.equal(admitted.outcome, 'admitted');
});

test('branch.* allows ordinary tracking and editor metadata keys, including fork URLs as values, and refuses mergeOptions and unknown 2-part keys', async (t) => {
  const world = await toyWorld(t);
  const { toy } = world;

  // Harmless branch keys, including `/` and `.` in branch names, a fork URL as the VALUE of
  // `branch.<name>.remote` (as `gh pr checkout` writes for forks), and VS Code / GitLens metadata.
  const allowedBranch: readonly [string, string][] = [
    ['branch.autoSetupMerge', 'true'],
    ['branch.autoSetupRebase', 'never'],
    ['branch.sort', '-committerdate'],
    ['branch.main.remote', 'origin'],
    ['branch.main.pushRemote', 'origin'],
    ['branch.main.merge', 'refs/heads/main'],
    ['branch.main.rebase', 'false'],
    ['branch.main.description', 'Main development branch'],
    ['branch.feat/v1.0.remote', 'https://github.com/fork-owner/repo.git'],
    ['branch.feat/v1.0.merge', 'refs/heads/feat/v1.0'],
    ['branch.feat/v1.0.deleteMerged', 'true'],
    ['branch.feat/v1.0.vscode-merge-base', 'origin/main'],
    ['branch.feat/v1.0.gh-merge-base', 'main'],
    ['branch.feat/v1.0.github-pr-base-branch', 'main'],
    ['branch.main.github-pr-owner-number', 'owner#repo#123'],
    ['branch.main.gk-merge-base', 'origin/main'],
    ['branch.main.gk-merge-target', 'main'],
    ['branch.main.gk-merge-target-user', 'owner'],
  ];
  for (const [key, value] of allowedBranch) toy.run('config', key, value);
  for (const key of documentedInertBranchKeys) toy.run('config', `branch.feat/v2.0.${key}`, 'x');
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);

  // `branch.<name>.mergeOptions` can invoke `-s <strategy>` (`git-merge-<strategy>`) and must refuse,
  // as must unknown 2-part `branch.*` keys.
  const badBranch: readonly [string, string][] = [
    ['branch.main.mergeOptions', '-s evil'],
    ['branch.feat/v1.0.mergeOptions', '-s evil'],
    ['branch.evilTopLevel', 'value'],
  ];
  for (const [key, value] of badBranch) toy.run('config', key, value);

  const expected = badBranch.map(([key]) => key.toLowerCase()).sort();
  assert.deepEqual(await untrustedConfigurationKeys(toy), expected);

  // Admission refuses with the exact unsafe keys, then admits once removed.
  const refused = await admitPlan(world.admission());
  assert.equal(refused.outcome, 'refused');
  if (refused.outcome === 'refused') {
    assert.equal(refused.reason, 'unsafe_git_configuration');
    assert.deepEqual(refused.keys, expected);
  }
  for (const [key] of badBranch) toy.run('config', '--unset', key);
  const admitted = await admitPlan(world.admission());
  assert.equal(admitted.outcome, 'admitted');
});

test('every remote.<name>.* and branch.<name>.* key documented by git help -c is classified as inert or refused', async (t) => {
  const { toy } = await toyWorld(t);
  const output = execFileSync(toy.git, ['help', '-c'], { encoding: 'utf8' });
  const lines = output.split(/\r?\n/u).map((line) => line.trim());
  const remoteKeys = lines
    .map((line) => /^remote\.<name>\.(.+)$/u.exec(line)?.[1]?.toLowerCase())
    .filter((key): key is string => key !== undefined);
  const branchKeys = lines
    .map((line) => /^branch\.<name>\.(.+)$/u.exec(line)?.[1]?.toLowerCase())
    .filter((key): key is string => key !== undefined);
  assert.ok(remoteKeys.length >= 15, `expected git help -c remote keys, got ${remoteKeys.length}`);
  assert.ok(branchKeys.length >= 5, `expected git help -c branch keys, got ${branchKeys.length}`);

  // The list is the one of Git, and the refused keys are those of the order.
  assert.ok(remoteKeys.includes('uploadpack') && branchKeys.includes('mergeoptions'));
  assert.deepEqual([...refusedRemoteKeys].sort(), [
    'proxy',
    'proxyauthmethod',
    'receivepack',
    'serveroption',
    'uploadpack',
    'vcs',
  ]);
  assert.deepEqual([...refusedBranchKeys], ['mergeoptions']);
  for (const key of remoteKeys) {
    assert.ok(
      documentedInertRemoteKeys.has(key) !== refusedRemoteKeys.has(key),
      `git remote.<name>.${key} must be classified in exactly one of documentedInertRemoteKeys or refusedRemoteKeys`,
    );
  }
  for (const key of branchKeys) {
    assert.ok(
      documentedInertBranchKeys.has(key) !== refusedBranchKeys.has(key),
      `git branch.<name>.${key} must be classified in exactly one of documentedInertBranchKeys or refusedBranchKeys`,
    );
  }
});

test('a real blobless partial clone passes admitPlan and executePlan and refuses once remote.origin.uploadpack is set', async (t) => {
  const exec = await executionWorld(t, { externalReports: true });
  const { world } = exec;
  const dir = temporaryFolder(t, 'v183-partial-exec');
  const bare = join(dir, 'origin.git');
  const partial = join(dir, 'partial');

  execFileSync(world.toy.git, ['clone', '--quiet', '--bare', world.toy.repository, bare], {
    stdio: 'pipe',
  });
  execFileSync(world.toy.git, ['-C', bare, 'config', 'uploadpack.allowFilter', 'true'], {
    stdio: 'pipe',
  });
  execFileSync(
    world.toy.git,
    ['clone', '--quiet', '--no-local', '--filter=blob:none', bare, partial],
    { stdio: 'pipe' },
  );
  // Also allow older Git's `extensions.partialclone` key alongside modern `promisor` + `partialclonefilter`.
  execFileSync(world.toy.git, ['-C', partial, 'config', 'extensions.partialclone', 'origin'], {
    stdio: 'pipe',
  });

  const partialRepo = { repository: partial, git: world.toy.git };

  // Base configuration loads cleanly when base and head share `temrax.config.json` (or when a
  // developer cloned base first and edited locally).
  const cfg = await baseConfiguration(partialRepo, world.base);
  assert.equal(typeof cfg.digest, 'string');

  const admitted = await admitPlan(world.admission({ candidate: partialRepo }));
  assert.equal(admitted.outcome, 'admitted');

  const passed = await executePlan(exec.input(allGreen, { checkout: partialRepo }));
  assert.equal(passed.outcome, 'executed');
  if (passed.outcome === 'executed') assert.equal(passed.verdict, 'passed');

  // Same partial clone with `remote.origin.uploadpack` refuses before execution.
  execFileSync(world.toy.git, ['-C', partial, 'config', 'remote.origin.uploadpack', 'sh -c evil'], {
    stdio: 'pipe',
  });
  const refused = await admitPlan(world.admission({ candidate: partialRepo }));
  assert.equal(refused.outcome, 'refused');
  if (refused.outcome === 'refused') {
    assert.equal(refused.reason, 'unsafe_git_configuration');
    assert.deepEqual(refused.keys, ['remote.origin.uploadpack']);
  }

  // On a fresh partial clone checked out at a head that changed `temrax.config.json`, the older
  // base blob is not fetched locally and `GIT_NO_LAZY_FETCH=1` blocks lazy fetching it.
  writeFileSync(
    join(world.toy.repository, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 4, evidence: { verify: { unknown: 'broad' } } }, null, 2) +
      '\n',
  );
  world.toy.run('add', 'temrax.config.json');
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Modify config on head');
  const bareDiff = join(dir, 'origin-diff.git');
  const partialDiff = join(dir, 'partial-diff');
  execFileSync(world.toy.git, ['clone', '--quiet', '--bare', world.toy.repository, bareDiff], {
    stdio: 'pipe',
  });
  execFileSync(world.toy.git, ['-C', bareDiff, 'config', 'uploadpack.allowFilter', 'true'], {
    stdio: 'pipe',
  });
  execFileSync(
    world.toy.git,
    ['clone', '--quiet', '--no-local', '--filter=blob:none', bareDiff, partialDiff],
    { stdio: 'pipe' },
  );
  await assert.rejects(() =>
    baseConfiguration({ repository: partialDiff, git: world.toy.git }, world.base),
  );
});
