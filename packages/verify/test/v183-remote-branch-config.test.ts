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
import { temporaryFolder, type ToyRepository } from './support/world.ts';

// What Git documents below `remote.<name>` and `branch.<name>` and Temrax lets pass, written down here
// once more by hand. Source: `git help config` of Git 2.56.1.
const INERT_REMOTE = [
  ...['url', 'pushurl', 'fetch', 'push', 'tagOpt', 'prune', 'pruneTags', 'mirror'],
  ...['skipFetchAll', 'skipDefaultUpdate', 'followRemoteHEAD', 'promisor', 'partialclonefilter'],
  ...['advertisedAs', 'negotiationRestrict', 'negotiationInclude'],
];
const INERT_BRANCH = ['remote', 'pushRemote', 'merge', 'rebase', 'description', 'deleteMerged'];

// What four tools write there for themselves, and the file that writes it. No Git reads it.
const PULL_REQUESTS = 'microsoft/vscode-pull-request-github, src/github/pullRequestGitHelper.ts';
const VS_CODE = 'microsoft/vscode, extensions/git/src/repository.ts';
const GITHUB_CLI = 'cli/cli, git/client.go';
const GITLENS = 'gitkraken/vscode-gitlens, packages/git/src/providers/config.ts';
const TOOLS: readonly (readonly [string, string, string])[] = [
  ['remote.origin.github-pr-remote', 'true', PULL_REQUESTS],
  ['branch.main.github-pr-owner-number', 'owner#repo#123', PULL_REQUESTS],
  ['branch.feat/v1.0.github-pr-base-branch', 'main', PULL_REQUESTS],
  ['branch.feat/v1.0.vscode-merge-base', 'origin/main', VS_CODE],
  ['remote.origin.gh-resolved', 'base', GITHUB_CLI],
  ['branch.feat/v1.0.gh-merge-base', 'main', GITHUB_CLI],
  ['branch.main.gk-merge-base', 'origin/main', GITLENS],
  ['branch.main.gk-merge-target', 'main', GITLENS],
  ['branch.main.gk-merge-target-user', 'owner', GITLENS],
];

/** Asks with this one key in `.git/config` beside what `git init` wrote, and takes it away again. */
async function passesAlone(toy: ToyRepository, key: string, value: string, what = key) {
  const file = join(toy.repository, '.git', 'config');
  const before = readFileSync(file);
  toy.run('config', key, value);
  assert.notDeepEqual(readFileSync(file), before, what);
  assert.deepEqual(await untrustedConfigurationKeys(toy), [], what);
  writeFileSync(file, before);
}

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
    ['remote.origin.promisor', 'true'],
    ['remote.origin.partialclonefilter', 'blob:none'],
    ['extensions.partialclone', 'origin'],
    ['remote.my-fork.v2.url', 'https://github.com/fork/project.git'],
    ['remote.origin.editorMetadata', 'harmless'],
  ];
  // The filter of a partial clone needs no key beside it.
  await passesAlone(toy, 'remote.origin.partialclonefilter', 'blob:none');
  for (const [key, value] of allowedRemote) await passesAlone(toy, key, value);
  // Every inert key that Git documents, on a plain and on a dotted name.
  for (const key of INERT_REMOTE)
    for (const name of ['origin', 'my-fork.v2'])
      await passesAlone(toy, `remote.${name}.${key}`, 'x');
  for (const [key, value, source] of TOOLS) await passesAlone(toy, key, value, `${key}: ${source}`);
  // And all together, as a repository holds them.
  for (const [key, value] of [...allowedRemote, ...TOOLS]) toy.run('config', key, value);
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
  const refused: readonly [string, string][] = [
    ['uploadpack', 'sh -c evil'],
    ['receivepack', 'sh -c evil'],
    ['vcs', 'evilhelper'],
    ['proxy', 'http://127.0.0.1:8080'],
    ['proxyAuthMethod', 'basic'],
    ['serverOption', 'custom'],
  ];
  // The variable stands behind the last dot, not behind the first.
  const belowNames = ['origin', 'a.b'].flatMap((name) =>
    refused.map(([key, value]): [string, string] => [`remote.${name}.${key}`, value]),
  );
  const badRemote: readonly [string, string][] = [
    ...belowNames,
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
  for (const [key, value] of belowNames)
    execFileSync(toy.git, ['-C', wt, 'config', '--worktree', key, value], { stdio: 'pipe' });
  assert.deepEqual(
    await untrustedConfigurationKeys({ repository: wt, git: toy.git }),
    belowNames.map(([key]) => key.toLowerCase()).sort(),
  );
});

test('each setting that acts is named by itself, in the repository and in a worktree', async (t) => {
  const { toy } = await toyWorld(t);
  toy.run('config', 'extensions.worktreeConfig', 'true');
  const linked = join(temporaryFolder(t, 'v183-linked'), 'tree');
  toy.run('worktree', 'add', '--quiet', '--detach', linked, 'HEAD');
  const tree = { repository: linked, git: toy.git };
  const inTree = (...args: string[]) =>
    execFileSync(toy.git, ['-C', linked, 'config', '--worktree', ...args], { stdio: 'pipe' });
  const acting = ['uploadpack', 'receivepack', 'vcs', 'proxy', 'proxyauthmethod', 'serveroption'];
  for (const key of [
    ...['origin', 'a.b'].flatMap((name) => acting.map((variable) => `remote.${name}.${variable}`)),
    ...['branch.main.mergeoptions', 'branch.feat/v1.0.mergeoptions'],
    ...['branch.example', 'remote.example'],
  ]) {
    toy.run('config', key, 'x');
    assert.deepEqual(await untrustedConfigurationKeys(toy), [key]);
    toy.run('config', '--unset', key);
    assert.deepEqual(await untrustedConfigurationKeys(toy), [], key);
    inTree(key, 'x');
    assert.deepEqual(await untrustedConfigurationKeys(tree), [key], 'worktree');
    inTree('--unset', key);
    assert.deepEqual(await untrustedConfigurationKeys(tree), [], key);
  }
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
  // `branch.<name>.remote` (as `gh pr checkout` writes for forks). What editors write stands in `TOOLS`.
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
    ['branch.main.example', 'no Git knows it'],
  ];
  for (const [key, value] of allowedBranch) await passesAlone(toy, key, value);
  for (const key of INERT_BRANCH)
    for (const name of ['plain', 'feat/v2.0']) await passesAlone(toy, `branch.${name}.${key}`, 'x');
  for (const [key, value] of allowedBranch) toy.run('config', key, value);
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

test('of one configuration with everything that passes, exactly what is added is named', async (t) => {
  const { toy } = await toyWorld(t);
  const file = join(toy.repository, '.git', 'config');
  for (const key of ['remote.pushDefault', 'branch.autoSetupMerge', 'branch.autoSetupRebase'])
    toy.run('config', key, 'x');
  toy.run('config', 'branch.sort', '-committerdate');
  for (const name of ['origin', 'up.stream'])
    for (const key of [...INERT_REMOTE, 'example']) toy.run('config', `remote.${name}.${key}`, 'x');
  for (const name of ['main', 'release.1'])
    for (const key of [...INERT_BRANCH, 'example', 'gk-last-accessed'])
      toy.run('config', `branch.${name}.${key}`, 'x');
  toy.run('config', 'branch.fork.remote', 'https://example.invalid/fork.git');
  toy.run('config', 'branch.feature/a.remote', 'origin');
  for (const [key, value] of TOOLS) toy.run('config', key, value);
  assert.deepEqual(await untrustedConfigurationKeys(toy), []);

  const everyKey = readFileSync(file);
  const names = async (what: string, keys: readonly string[], more = '') => {
    for (const key of keys) toy.run('config', key, 'x');
    appendFileSync(file, more);
    const expected = keys.map((key) => {
      const at = key.lastIndexOf('.');
      return key.slice(0, at) + key.slice(at).toLowerCase();
    });
    if (more !== '') expected.push('remote..url', 'branch..remote');
    assert.deepEqual(await untrustedConfigurationKeys(toy), expected.sort(), what);
    writeFileSync(file, everyKey);
    assert.deepEqual(await untrustedConfigurationKeys(toy), [], `${what}, undone`);
  };
  const variables = ['uploadpack', 'receivepack', 'vcs', 'proxy', 'proxyAuthMethod'];
  await names('variables that act', [
    ...['origin', 'up.stream'].flatMap((name) =>
      [...variables, 'serverOption'].map((key) => `remote.${name}.${key}`),
    ),
    'branch.main.mergeOptions',
    'branch.feature/a.b.mergeOptions',
  ]);
  await names('directly below', ['branch.example', 'remote.example', 'remote.uploadpack']);
  await names(
    'names of a remote',
    [
      ...['.', '..', 'a/b', 'a\\b', 'a:b'].map((name) => `remote.${name}.url`),
      ...['fetch', 'gh-resolved', 'example'].map((key) => `remote.a/b.${key}`),
    ],
    '[remote ""]\n\turl = x\n[branch ""]\n\tremote = x\n',
  );
  // One of them in the configuration of the worktree alone.
  toy.run('config', 'extensions.worktreeConfig', 'true');
  toy.run('config', '--worktree', 'remote.side.uploadpack', 'x');
  assert.deepEqual(await untrustedConfigurationKeys(toy), ['remote.side.uploadpack']);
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
  const refused = ['proxy', 'proxyauthmethod', 'receivepack', 'serveroption', 'uploadpack', 'vcs'];
  assert.deepEqual([...refusedRemoteKeys].sort(), refused);
  assert.deepEqual([...refusedBranchKeys], ['mergeoptions']);
  assert.deepEqual(remoteKeys.filter((key) => refusedRemoteKeys.has(key)).sort(), refused);
  assert.deepEqual(
    branchKeys.filter((key) => refusedBranchKeys.has(key)),
    ['mergeoptions'],
  );
  // And the ones that pass are those written down above from Git's documentation.
  const lower = (keys: readonly string[]) => keys.map((key) => key.toLowerCase()).sort();
  assert.deepEqual([...documentedInertRemoteKeys].sort(), lower(INERT_REMOTE));
  assert.deepEqual([...documentedInertBranchKeys].sort(), lower(INERT_BRANCH));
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
