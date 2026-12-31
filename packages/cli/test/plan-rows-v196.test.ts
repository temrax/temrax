// Targeted regression and row-gap proofs for V1.196 Part B (Findings 1-7 and B1-B11 boundaries).
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import {
  buildBatchSshCommand,
  classifyPushFailure,
  gitPushCommand,
  parseLsRemoteBranchState,
  parsePorcelainPushStatus,
  parsePushOrigin,
  pushConditionally,
  pushTransportArgs,
  pushTransportEnvironment,
  readUserSshCommand,
  resolveSshConfigHost,
} from '../src/git-push.ts';
import { pinnedGithubHost } from '../src/github-site.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { gateWorld, git } from './support/gate-world.ts';
import { makeFakeRemote, typedWithoutGh } from './support/git-host.ts';
import { typedIn } from './support/typed-in.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('Finding 1 (blocker): reused green for commit B cannot authorize pushing commit A after A -> B -> A movement', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  const base = world.base;
  // Commit A (current HEAD on feature/race) — intentionally NOT verified.
  git(world.work, ['branch', '-m', 'feature/race']);
  git(world.work, ['remote', 'add', 'origin', 'https://gitlab.example/team/sub/app.git']);
  const commitA = world.head;

  // Create commit B on the SAME base with a DIFFERENT tree, and verify B to populate the green store.
  git(world.work, ['checkout', '--quiet', '-b', 'feature/verified-b', base]);
  writeFileSync(join(world.work, 'verified-only.txt'), 'tree B\n');
  git(world.work, ['add', 'verified-only.txt']);
  git(world.work, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Commit B (verified)',
  ]);
  const commitB = git(world.work, ['rev-parse', 'HEAD']);
  assert.notEqual(commitA, commitB);

  const verifyExit = await run(
    ['verify', 'run', '--repository', world.work, '--git', gitPath(), '--base', base],
    world.host,
  );
  assert.equal(verifyExit, EXIT.passed, world.world.lines.at(-1));

  // Switch back to feature/race at unverified commit A.
  git(world.work, ['checkout', '--quiet', 'feature/race']);
  assert.equal(git(world.work, ['rev-parse', 'HEAD']), commitA);

  const remote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: base,
    branchName: 'feature/race',
    branchTip: commitA,
  });

  // Reproduce A -> B right before verifyMerge, then B -> A right after reuse succeeds (as ownCheckout leaves).
  let movedToB = false;
  let movedBackToA = false;
  const origRenameSync = fs.renameSync;
  fs.renameSync = new Proxy(origRenameSync, {
    apply(fn, self, args) {
      const result = Reflect.apply(fn, self, args);
      const targetPath = String(args[1]);
      if (movedToB && !movedBackToA && targetPath.includes('removed-')) {
        movedBackToA = true;
        git(world.work, ['reset', '--quiet', '--hard', commitA]);
      }
      return result;
    },
  });
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = origRenameSync;
    syncBuiltinESMExports();
  });

  typedIn(t, world.work);
  const exit = await run(['deliver'], {
    ...world.host,
    terminal: () => ({
      show: () => {
        if (!movedToB) {
          movedToB = true;
          git(world.work, ['reset', '--quiet', '--hard', commitB]);
        }
      },
      ask: async () => '',
    }),
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => remote.runner,
  });
  const answer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(movedToB, true, 'expected A -> B movement before verifyMerge');
  assert.equal(movedBackToA, true, 'expected B -> A movement after reused green read');
  assert.equal(exit, EXIT.refused, JSON.stringify(answer));
  assert.equal(answer.refusal, 'head_changed', JSON.stringify(answer));
  assert.equal(remote.pushInvocations.length, 0);
});

test('Finding 2 (major): Enterprise trunk with fetched origin/trunk pin and no origin/HEAD or main makes zero Git transport calls', async (t) => {
  const enterprise = 'ghe.trunk.example';
  const world = await gateWorld(t, {
    config: {
      version: 10,
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: {
        githubHost: enterprise,
        evidence: { verify: { effectLevel: 'required' } },
      },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  // Rename branch to feature/x, delete local main, ensure no origin/HEAD and no origin/main,
  // and record ONLY refs/remotes/origin/trunk pointing to the Enterprise-pinned base.
  git(world.work, ['branch', '-m', 'feature/x']);
  git(world.work, ['update-ref', '-d', 'refs/heads/main']);
  git(world.work, ['update-ref', '-d', 'refs/remotes/origin/main']);
  git(world.work, ['update-ref', '-d', 'refs/remotes/origin/HEAD']);
  git(world.work, ['remote', 'add', 'origin', `https://${enterprise}/acme/app.git`]);
  git(world.work, ['update-ref', 'refs/remotes/origin/trunk', world.base]);

  typedWithoutGh(t, world.work);
  let transportCalls = 0;
  const exit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    github: () => assert.fail('gh is absent'),
    gitPush: () => {
      transportCalls += 1;
      return assert.fail('Enterprise trunk checkout must make zero Git transport calls');
    },
  });
  const answer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.refused, JSON.stringify(answer));
  assert.equal(transportCalls, 0);
  assert.notEqual(answer.refusal, 'branch_unpushed');
});

test('Finding 3 (major): ssh.github.com (incl. port 443) and ~/.ssh/config alias resolving to github.com make zero Git transport calls', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  git(world.work, ['branch', '-m', 'feature/ssh-routing']);
  const sshDir = join(world.host.home, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(
    join(sshDir, 'config'),
    [
      'Host work',
      '  HostName GitHub.COM',
      '  User git',
      '',
      'Host gitlab-work',
      '  HostName gitlab.com',
      '  User git',
      '',
    ].join('\n'),
    'utf8',
  );

  typedWithoutGh(t, world.work);
  for (const githubOrigin of [
    'git@work:acme/demo.git',
    'ssh://git@work/acme/demo.git',
    'ssh://git@ssh.github.com:443/acme/demo.git',
    'git@ssh.github.com:acme/demo.git',
    'https://ssh.github.com/acme/demo.git',
  ]) {
    git(world.work, ['config', 'remote.origin.url', githubOrigin]);
    let transportCalls = 0;
    const exit = await run(['deliver'], {
      ...world.host,
      environment: { ...world.host.environment, PATH: '' },
      github: () => assert.fail('gh is absent'),
      gitPush: () => {
        transportCalls += 1;
        return assert.fail(`gitPush must NEVER be called for ${githubOrigin}`);
      },
    });
    const answer = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.refused, `${githubOrigin}: ${JSON.stringify(answer)}`);
    assert.equal(answer.refusal, 'missing_gh', `${githubOrigin}: ${JSON.stringify(answer)}`);
    assert.equal(transportCalls, 0, githubOrigin);
  }
  assert.deepEqual(parsePushOrigin('https://ssh.github.com/acme/demo.git'), { kind: 'github' });
  assert.deepEqual(parsePushOrigin('https://ssh.github.com:443/acme/demo.git'), { kind: 'github' });
  assert.equal(parsePushOrigin('https://github.com-work/acme/demo.git').kind, 'push');
});

test('Finding 4 (major): porcelain = [up to date] with matching confirmation never reports merged', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  git(world.work, ['branch', '-m', 'feature/already-landed']);
  git(world.work, ['remote', 'add', 'origin', 'https://gitlab.example/team/sub/app.git']);
  const head = world.head;
  const remote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: 'feature/already-landed',
    branchTip: head,
    pushOutcome: () => ({
      exit: 0,
      stdout: `To https://gitlab.example/team/sub/app.git\n=\t${head}:refs/heads/main\t[up to date]\nDone\n`,
      stderr: '',
    }),
    confirmOutcome: () => ({
      exit: 0,
      stdout: `${head}\trefs/heads/main\n`,
      stderr: '',
    }),
  });
  typedIn(t, world.work);
  const exit = await run(['deliver'], {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => remote.runner,
  });
  const answer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.refused, JSON.stringify(answer));
  assert.notEqual(answer.outcome, 'merged');
  assert.equal(answer.refusal, 'stale_base', JSON.stringify(answer));
  assert.equal(remote.pushInvocations.length, 1);
  assert.equal(remote.confirmInvocations.length, 0);

  // Direct unit check on pushConditionally too.
  const direct = await pushConditionally(
    { ...world.host, gitPush: () => remote.runner },
    { repository: world.work, git: gitPath() },
    {
      url: 'https://gitlab.example/team/sub/app.git',
      protocol: 'https',
      host: 'gitlab.example',
      port: null,
      path: 'team/sub/app',
      displayHost: 'gitlab.example',
    },
    { target: 'main', base: world.base, head },
  );
  assert.deepEqual(direct, { outcome: 'refused', kind: 'stale_base' });
});

test('Finding 5 (major): B7 red tests and dirty trees return literal exit 1 (EXIT.domainBlocked) in both return code and JSON', async (t) => {
  const red = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('fails', () => { throw new Error('red'); });\n",
    },
  });
  git(red.work, ['branch', '-m', 'feature/red']);
  git(red.work, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  const redRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: red.base,
    branchName: 'feature/red',
    branchTip: red.head,
  });
  typedIn(t, red.work);
  const redExit = await run(['deliver'], { ...red.host, gitPush: () => redRemote.runner });
  const redJson = JSON.parse(red.world.lines.at(-1)!);
  assert.equal(redExit, 1);
  assert.equal(redJson.exit, 1);
  assert.equal(redJson.outcome, 'blocked');
  assert.equal(redJson.reason, 'red_evidence');
  assert.equal(redRemote.pushInvocations.length, 0);

  const dirty = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  git(dirty.work, ['branch', '-m', 'feature/dirty']);
  git(dirty.work, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  writeFileSync(join(dirty.work, 'scratch.tmp'), 'dirty');
  const dirtyRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: dirty.base,
    branchName: 'feature/dirty',
    branchTip: dirty.head,
  });
  typedIn(t, dirty.work);
  const dirtyExit = await run(['deliver'], { ...dirty.host, gitPush: () => dirtyRemote.runner });
  const dirtyJson = JSON.parse(dirty.world.lines.at(-1)!);
  assert.equal(dirtyExit, 1);
  assert.equal(dirtyJson.exit, 1);
  assert.equal(dirtyJson.outcome, 'blocked');
  assert.equal(dirtyJson.reason, 'dirty_tree');
  assert.equal(dirtyRemote.pushInvocations.length, 0);
});

test('Finding 6 (major): explicit init on a clean feature branch without temrax.config.json preserves Enterprise routing from origin/main', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'ghe-feature');
  mkdirSync(repo);
  const local = (...args: string[]) => git(repo, args);
  local('init', '--quiet', '--initial-branch', 'main');
  const enterprise = 'division.ghe.com';
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(repo, 'a.test.js'), "import 'node:test';\n");
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  );
  local('add', '--all');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Pin Enterprise host on main',
  );
  local('remote', 'add', 'origin', `https://${enterprise}/acme/demo.git`);
  local('update-ref', 'refs/remotes/origin/main', 'HEAD');

  // Switch to a clean feature branch that removes temrax.config.json from the working tree.
  local('switch', '--quiet', '-c', 'feature/no-config');
  local('rm', '--quiet', 'temrax.config.json');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Remove config in feature branch',
  );
  assert.equal(existsSync(join(repo, 'temrax.config.json')), false);

  const shown: string[] = [];
  const client: Host = {
    ...host,
    terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
    github: () => assert.fail('explicit init --repository makes no platform API call'),
  };
  const exit = await run(['init', '--repository', repo], client);
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.githubHost, enterprise, JSON.stringify(result));
  assert.equal(await pinnedGithubHost({ repository: repo, git: gitPath() }), enterprise);
  assert.equal(result.note, undefined, JSON.stringify(result));
  assert.doesNotMatch(shown.join('\n'), /single-user deliver here|not available on this host/iu);
  const writtenConfig = JSON.parse(readFileSync(join(repo, 'temrax.config.json'), 'utf8'));
  assert.equal(writtenConfig.githubHost, enterprise);
});

test('Finding 7 (major): porcelain remote rejected with internal server error classifies as push_failed, not branch_protected', () => {
  assert.equal(
    classifyPushFailure(
      '!\tHEAD:refs/heads/main\t[remote rejected] (internal server error)\nerror: failed to push some refs\n',
    ),
    'push_failed',
  );
  assert.equal(
    classifyPushFailure('!\tHEAD:refs/heads/main\t[remote rejected] (500 Internal Server Error)\n'),
    'push_failed',
  );
  assert.equal(
    classifyPushFailure('!\tHEAD:refs/heads/main\t[remote rejected] (service unavailable)\n'),
    'push_failed',
  );
  // Valid counterparts: real branch protection / hook decline STILL classify as branch_protected.
  assert.equal(
    classifyPushFailure('!\tHEAD:refs/heads/main\t[remote rejected] (pre-receive hook declined)\n'),
    'branch_protected',
  );
  assert.equal(
    classifyPushFailure(
      'remote: GitLab: You are not allowed to push code to protected branches on this project.\n!\tHEAD:refs/heads/main\t[remote rejected] (pre-receive hook declined)\n',
    ),
    'branch_protected',
  );
  assert.equal(
    classifyPushFailure(
      'remote: Branch protection rule violation on main\n!\tHEAD:refs/heads/main\t[remote rejected] (protected branch hook declined)\n',
    ),
    'branch_protected',
  );
  // Astra #1 Finding 4: generic lock errors classify as push_failed; CAS lock mismatch is stale_base.
  assert.equal(
    classifyPushFailure(
      "error: cannot lock ref 'refs/heads/main': unable to create 'refs/heads/main.lock': File exists\n",
    ),
    'push_failed',
  );
  assert.equal(classifyPushFailure('error: failed to lock remote ref on server\n'), 'push_failed');
  assert.equal(
    classifyPushFailure(
      "error: cannot lock ref 'refs/heads/main': is at 1111111111111111111111111111111111111111 but expected 2222222222222222222222222222222222222222\n",
    ),
    'stale_base',
  );
});

test('B1/B11 row gaps: fetched Enterprise pin wins even alongside unpinned origin/main, and explicit init recovers origin/trunk pin', async (t) => {
  const enterprise = 'ghe.multi.example';
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'ghe-trunk-init');
  mkdirSync(repo);
  const local = (...args: string[]) => git(repo, args);
  local('init', '--quiet', '--initial-branch', 'trunk');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(repo, 'a.test.js'), "import 'node:test';\n");
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  );
  local('add', '--all');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Enterprise trunk base',
  );
  const trunkBase = local('rev-parse', 'HEAD');
  local('remote', 'add', 'origin', `https://${enterprise}/acme/app.git`);
  local('update-ref', 'refs/remotes/origin/trunk', trunkBase);
  local('switch', '--quiet', '-c', 'feature/work');
  local('rm', '--quiet', 'temrax.config.json');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Clean feature without config',
  );

  // Explicit init on feature branch with ONLY refs/remotes/origin/trunk pinning Enterprise (no origin/HEAD, no main).
  const shown: string[] = [];
  const initExit = await run(['init', '--repository', repo], {
    ...host,
    terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
    github: () => assert.fail('explicit init must make no platform call'),
  });
  const initJson = JSON.parse(lines.at(-1)!);
  assert.equal(initExit, EXIT.passed, JSON.stringify(initJson));
  assert.equal(initJson.githubHost, enterprise, JSON.stringify(initJson));
  assert.equal(await pinnedGithubHost({ repository: repo, git: gitPath() }), enterprise);
  assert.equal(initJson.note, undefined, JSON.stringify(initJson));
  assert.doesNotMatch(shown.join('\n'), /single-user deliver here/iu);

  // Now also create an unpinned refs/remotes/origin/main (first without temrax.config.json, then
  // with a valid committed unpinned temrax.config.json) AND verify both init and deliver STILL
  // detect the fetched origin/trunk Enterprise pin with 0 Git transport calls.
  local('checkout', '--quiet', '--orphan', 'unpinned-main');
  local('rm', '-rf', '--quiet', '.');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}');
  local('add', 'package.json');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Unpinned main',
  );
  local('update-ref', 'refs/remotes/origin/main', 'HEAD');
  local('switch', '--quiet', 'feature/work');

  // Even with unpinned origin/main present alongside pinned origin/trunk, explicit init still preserves Enterprise!
  const initWithMainExit = await run(['init', '--repository', repo], {
    ...host,
    terminal: () => ({ show: () => undefined, ask: async () => '' }),
    github: () => assert.fail('explicit init must make no platform call'),
  });
  const initWithMainJson = JSON.parse(lines.at(-1)!);
  assert.equal(initWithMainExit, EXIT.passed, JSON.stringify(initWithMainJson));
  assert.equal(initWithMainJson.githubHost, enterprise, JSON.stringify(initWithMainJson));
  assert.equal(await pinnedGithubHost({ repository: repo, git: gitPath() }), enterprise);
  assert.equal(initWithMainJson.note, undefined, JSON.stringify(initWithMainJson));

  // Twin: unpinned origin/main WITH a valid committed temrax.config.json (no githubHost) beside
  // fetched Enterprise-pinned origin/trunk must STILL detect Enterprise locally with 0 transport calls.
  local('clean', '-fd', '--quiet');
  local('checkout', '--quiet', '--', '.');
  local('switch', '--quiet', 'unpinned-main');
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 10 }, null, 2) + '\n',
  );
  local('add', 'temrax.config.json');
  local(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Unpinned main with committed config',
  );
  local('update-ref', 'refs/remotes/origin/main', 'HEAD');
  local('switch', '--quiet', 'feature/work');

  const initWithUnpinnedConfigExit = await run(['init', '--repository', repo], {
    ...host,
    terminal: () => ({ show: () => undefined, ask: async () => '' }),
    github: () => assert.fail('explicit init must make no platform call'),
  });
  const initWithUnpinnedConfigJson = JSON.parse(lines.at(-1)!);
  assert.equal(initWithUnpinnedConfigExit, EXIT.passed, JSON.stringify(initWithUnpinnedConfigJson));
  assert.equal(
    initWithUnpinnedConfigJson.githubHost,
    enterprise,
    JSON.stringify(initWithUnpinnedConfigJson),
  );
  assert.equal(await pinnedGithubHost({ repository: repo, git: gitPath() }), enterprise);
  assert.equal(
    initWithUnpinnedConfigJson.note,
    undefined,
    JSON.stringify(initWithUnpinnedConfigJson),
  );

  typedWithoutGh(t, repo);
  let twinTransportCalls = 0;
  const twinDeliverExit = await run(['deliver'], {
    ...host,
    environment: { ...host.environment, PATH: '' },
    github: () => assert.fail('gh is absent'),
    gitPush: () => {
      twinTransportCalls += 1;
      return assert.fail(
        'Enterprise pin on fetched origin/trunk beside unpinned origin/main config must make 0 Git transport calls',
      );
    },
  });
  const twinDeliverJson = JSON.parse(lines.at(-1)!);
  assert.equal(twinDeliverExit, EXIT.refused, JSON.stringify(twinDeliverJson));
  assert.equal(twinDeliverJson.refusal, 'missing_gh', JSON.stringify(twinDeliverJson));
  assert.equal(twinTransportCalls, 0);

  // Also prove Enterprise pin on a valid Git branch name outside GitHub's restricted alphabet (release+1).
  local('update-ref', '-d', 'refs/remotes/origin/trunk');
  local('update-ref', 'refs/remotes/origin/release+1', trunkBase);

  let transportCalls = 0;
  const deliverExit = await run(['deliver'], {
    ...host,
    environment: { ...host.environment, PATH: '' },
    github: () => assert.fail('gh is absent'),
    gitPush: () => {
      transportCalls += 1;
      return assert.fail('Enterprise pin on fetched origin/trunk must make 0 Git transport calls');
    },
  });
  const deliverJson = JSON.parse(lines.at(-1)!);
  assert.equal(deliverExit, EXIT.refused, JSON.stringify(deliverJson));
  assert.equal(deliverJson.refusal, 'missing_gh', JSON.stringify(deliverJson));
  assert.equal(transportCalls, 0);

  // Remote-only pin (no local Enterprise ref at all; only the discovered remote default tip pins
  // Enterprise) performs one read-only ls-remote inspection, refuses github_host_mismatch, and pushes zero times.
  local('clean', '-fd', '--quiet');
  local('update-ref', '-d', 'refs/remotes/origin/release+1');
  local('update-ref', '-d', 'refs/remotes/origin/main');
  local('remote', 'set-url', 'origin', 'https://gitlab.example/team/app.git');
  const remoteOnlyPin = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: trunkBase,
    branchName: 'feature/work',
    branchTip: local('rev-parse', 'HEAD'),
  });
  const remoteOnlyExit = await run(['deliver'], {
    ...host,
    environment: { ...host.environment, PATH: '' },
    github: () => assert.fail('remote-only pin should refuse github_host_mismatch without gh'),
    gitPush: () => remoteOnlyPin.runner,
  });
  const remoteOnlyJson = JSON.parse(lines.at(-1)!);
  assert.equal(remoteOnlyExit, EXIT.refused, JSON.stringify(remoteOnlyJson));
  assert.equal(remoteOnlyJson.refusal, 'github_host_mismatch', JSON.stringify(remoteOnlyJson));
  assert.equal(remoteOnlyPin.invocations.length, 1);
  assert.equal(remoteOnlyPin.pushInvocations.length, 0);

  // Restore refs for the decisive origin/HEAD check below.
  local('update-ref', 'refs/remotes/origin/main', 'unpinned-main');
  local('update-ref', 'refs/remotes/origin/release+1', trunkBase);

  // Conversely, when origin/HEAD validly points to an unpinned default branch on a non-GitHub
  // host, an unrelated fetched feature branch pinning githubHost must NOT hijack delivery.
  local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const glRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: local('rev-parse', 'refs/remotes/origin/main'),
    branchName: 'feature/work',
    branchTip: null,
  });
  const glExit = await run(['deliver'], {
    ...host,
    environment: { ...host.environment, PATH: '' },
    github: () => assert.fail('non-GitHub repo with unpinned origin/HEAD must not invoke gh'),
    gitPush: () => glRemote.runner,
  });
  const glJson = JSON.parse(lines.at(-1)!);
  assert.equal(glExit, EXIT.refused, JSON.stringify(glJson));
  assert.equal(glJson.refusal, 'branch_unpushed', JSON.stringify(glJson));
});

test('B2/B4/B9 row gaps: leading-hyphen paths, extended invalid origins, in-checkout tool without gh, non-Git init, and strict porcelain/ls-remote boundaries', async (t) => {
  // B2: leading-hyphen path segments, SCP password, standalone helpers, traversal, query/fragment, control chars.
  for (const [badOrigin, expectedReason] of [
    ['https://gitlab.example/-org/app.git', 'protocol_unsupported'],
    ['git@gitlab.example:-org/app.git', 'protocol_unsupported'],
    ['https://gitlab.example/team/-app.git', 'protocol_unsupported'],
    ['alice:secret-canary-1@gitlab.example:team/app.git', 'credentials_in_url'],
    ['fd::17/team/app.git', 'protocol_unsupported'],
    ['ext::sh', 'protocol_unsupported'],
    ['https://gitlab.example/team/./app.git', 'protocol_unsupported'],
    ['https://gitlab.example/team/%2e%2e/app.git', 'protocol_unsupported'],
    ['https://gitlab.example/team\\app.git', 'protocol_unsupported'],
    ['https://notgithub.com/team/app.git?foo=1', 'protocol_unsupported'],
    ['https://notgithub.com/a/@ssh.github.com:x?q', 'protocol_unsupported'],
    ['git@notgithub.com:team/app.git#frag', 'protocol_unsupported'],
    ['ssh://git@gitlab.example/team/app.git?foo=1', 'protocol_unsupported'],
    ['git@gitlab.example:team/app.git#frag', 'protocol_unsupported'],
    ['https://gitlab.example/team/app\n.git', 'protocol_unsupported'],
    ['https:///team/app.git', 'protocol_unsupported'],
    ['https://gitlab.example/', 'protocol_unsupported'],
  ] as const) {
    assert.deepEqual(
      parsePushOrigin(badOrigin),
      { kind: 'refused', reason: expectedReason },
      badOrigin,
    );
  }

  // B2/B3: resolveSshConfigHost supports Include, wildcards, negation, and returns non-GitHub aliases as push.
  const { root, host, lines } = makeHost(t);
  const sshDir = join(host.home, '.ssh');
  const confD = join(sshDir, 'config.d');
  mkdirSync(confD, { recursive: true });
  writeFileSync(
    join(sshDir, 'config'),
    ['Include config.d/*.conf', '', 'Host gh-* !gh-self', '  HostName github.com', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(confD, '01-work.conf'),
    [
      'Host corp-gl',
      '  HostName = gitlab.com',
      '',
      'Host corp-gh',
      '  HostName = ssh.github.com',
      '',
      'Host eq-gh',
      '  HostName=github.com',
    ].join('\n'),
    'utf8',
  );
  const resolver = (alias: string) => resolveSshConfigHost(host.home, alias);
  assert.equal(resolver('gh-team'), 'github.com');
  assert.equal(resolver('gh-self'), null);
  assert.equal(resolver('corp-gh'), 'ssh.github.com');
  assert.equal(resolver('corp-gl'), 'gitlab.com');
  assert.equal(resolver('eq-gh'), 'github.com');
  assert.equal(parsePushOrigin('git@gh-team:org/repo.git', resolver).kind, 'github');
  assert.equal(parsePushOrigin('git@corp-gh:org/repo.git', resolver).kind, 'github');
  assert.equal(parsePushOrigin('git@eq-gh:org/repo.git', resolver).kind, 'github');
  assert.equal(parsePushOrigin('git@ssh.github.com:org/repo.git?foo=1', resolver).kind, 'github');
  assert.equal(parsePushOrigin('https://github.com?q', resolver).kind, 'github');
  assert.equal(
    parsePushOrigin('ssh://git@ssh.github.com:443/org/repo.git?x=1', resolver).kind,
    'github',
  );
  assert.equal(parsePushOrigin('git@corp-gl:group/sub/repo.git', resolver).kind, 'push');
  assert.equal(parsePushOrigin('git@gh-self:group/repo.git', resolver).kind, 'push');

  // B3: strict ls-remote parser rejects tags, duplicate branch lines, non-head symref, missing HEAD OID, bad OID, empty output.
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  assert.deepEqual(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\n${shaA}\tHEAD\n${shaB}\trefs/tags/feature\n${shaB}\trefs/tags/feature^{}\n`,
      'feature',
    ),
    { target: 'main', targetTip: shaA, branchTip: null },
  );
  assert.equal(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\n${shaA}\tHEAD\n${shaB}\trefs/heads/feature\n${shaB}\trefs/heads/feature\n`,
      'feature',
    ),
    null,
  );
  assert.equal(
    parseLsRemoteBranchState(`ref: refs/tags/v1\tHEAD\n${shaA}\tHEAD\n`, 'feature'),
    null,
  );
  assert.equal(parseLsRemoteBranchState(`ref: refs/heads/main\tHEAD\n`, 'feature'), null);
  assert.equal(parseLsRemoteBranchState('', 'feature'), null);

  // B9: strict porcelain status parser covers updated, up_to_date, rejected, missing, and duplicate target lines.
  assert.equal(
    parsePorcelainPushStatus(` \t${shaB}:refs/heads/main\t${shaA}..${shaB}\n`, 'main'),
    'updated',
  );
  assert.equal(
    parsePorcelainPushStatus(`+\t${shaB}:refs/heads/main\t${shaA}..${shaB}\n`, 'main'),
    'updated',
  );
  assert.equal(
    parsePorcelainPushStatus(`=\t${shaB}:refs/heads/main\t[up to date]\n`, 'main'),
    'up_to_date',
  );
  assert.equal(
    parsePorcelainPushStatus(`!\t${shaB}:refs/heads/main\t[rejected]\n`, 'main'),
    'rejected',
  );
  assert.equal(
    parsePorcelainPushStatus('To https://gitlab.example/a/b.git\nDone\n', 'main'),
    'unknown',
  );
  assert.equal(
    parsePorcelainPushStatus(
      ` \t${shaB}:refs/heads/main\t1..2\n \t${shaB}:refs/heads/main\t1..2\n`,
      'main',
    ),
    'unknown',
  );

  // B8: poisoned GIT_* variables stripped & mandatory env/args enforced (including OpenSSH BatchMode=yes).
  const env = pushTransportEnvironment(
    {
      PATH: '/usr/bin',
      HOME: '/home/user',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      GIT_WORK_TREE: '/evil',
      GIT_INDEX_FILE: '/evil/index',
      GIT_OBJECT_DIRECTORY: '/evil/objects',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.sshCommand',
      GIT_CONFIG_VALUE_0: 'evil',
      GIT_SSH: '/evil/ssh',
      GIT_SSH_COMMAND: 'evil-ssh',
      GIT_TERMINAL_PROMPT: '1',
      GIT_ALLOW_PROTOCOL: 'ext:file',
      SSH_ASKPASS: '/evil/askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      GCM_INTERACTIVE: 'always',
      SSL_CERT_FILE: '/etc/ssl/cert.pem',
    },
    'ssh',
  );
  assert.equal(env.GIT_WORK_TREE, undefined);
  assert.equal(env.GIT_INDEX_FILE, undefined);
  assert.equal(env.GIT_OBJECT_DIRECTORY, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_SSH, undefined);
  assert.equal(env.GIT_SSH_COMMAND, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'ssh');
  assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(env.SSH_ASKPASS, '');
  assert.equal(env.SSH_ASKPASS_REQUIRE, 'never');
  assert.equal(env.GCM_INTERACTIVE, 'never');
  assert.equal(env.SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.SSL_CERT_FILE, '/etc/ssl/cert.pem');

  // BatchMode=yes helper preserves user commands while enforcing non-interactive OpenSSH.
  assert.equal(buildBatchSshCommand(undefined), 'ssh -o BatchMode=yes');
  assert.equal(buildBatchSshCommand('  '), 'ssh -o BatchMode=yes');
  assert.equal(
    buildBatchSshCommand('ssh -i /opt/keys/work'),
    'ssh -i /opt/keys/work -o BatchMode=yes',
  );
  assert.equal(
    buildBatchSshCommand('"C:/Windows/System32/OpenSSH/ssh.exe"'),
    '"C:/Windows/System32/OpenSSH/ssh.exe" -o BatchMode=yes',
  );
  assert.equal(
    buildBatchSshCommand('ssh -o BatchMode=yes -i /opt/keys/work'),
    'ssh -o BatchMode=yes -i /opt/keys/work',
  );
  assert.equal(buildBatchSshCommand('plink.exe -batch'), 'plink.exe -batch');
  assert.equal(buildBatchSshCommand('ssh -F /tmp/cfg --'), 'ssh -F /tmp/cfg --');

  const args = pushTransportArgs('/tmp/room.git', 'ssh', [
    'ls-remote',
    '--',
    'git@gitlab.example:a/b.git',
    'HEAD',
  ]);
  assert.ok(args.includes('protocol.allow=never'));
  assert.ok(args.includes('protocol.ssh.allow=always'));
  assert.ok(args.includes('core.fsmonitor=false'));
  assert.ok(args.includes('core.commitGraph=false'));
  assert.ok(args.includes('core.askPass='));
  assert.ok(args.includes('core.sshCommand=ssh -o BatchMode=yes'));
  assert.ok(args.includes('ssh.variant=ssh'));
  assert.ok(args.includes('--'));
  const customSshArgs = pushTransportArgs(
    '/tmp/room.git',
    'ssh',
    ['ls-remote', '--', 'git@gitlab.example:a/b.git', 'HEAD'],
    buildBatchSshCommand('ssh -i /opt/keys/work'),
  );
  assert.ok(customSshArgs.includes('core.sshCommand=ssh -i /opt/keys/work -o BatchMode=yes'));
  assert.ok(!customSshArgs.includes('ssh.variant=ssh'));
  const httpsArgs = pushTransportArgs('/tmp/room.git', 'https', [
    'ls-remote',
    '--',
    'https://gitlab.example/a/b.git',
    'HEAD',
  ]);
  assert.ok(httpsArgs.includes('core.askPass='));
  assert.ok(!httpsArgs.includes('core.sshCommand=ssh -o BatchMode=yes'));
  assert.ok(!httpsArgs.includes('ssh.variant=ssh'));

  // Real git probe: default SSH adds -o BatchMode=yes, while global core.sshCommand and
  // GIT_SSH_COMMAND are preserved (with -o BatchMode=yes) and checkout .git/config is ignored.
  const sshProbeRoot = join(root, 'ssh-batch-probe');
  const sshRoom = join(sshProbeRoot, 'room.git');
  const emptyHome = join(sshProbeRoot, 'home-empty');
  const customHome = join(sshProbeRoot, 'home-custom');
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(customHome, { recursive: true });
  git(sshProbeRoot, ['init', '--bare', '--quiet', sshRoom]);
  writeFileSync(
    join(customHome, '.gitconfig'),
    '[core]\n\tsshCommand = ssh -i /user/global/key\n',
    'utf8',
  );
  // Instant local TCP reset sink on an ephemeral port (no fixed port, no DNS dependency).
  const resetServer = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => resetServer.listen(0, '127.0.0.1', resolve));
  t.after(() => resetServer.close());
  const probeAddr = resetServer.address();
  assert.ok(probeAddr && typeof probeAddr !== 'string');
  const probeSshUrl = `ssh://git@127.0.0.1:${probeAddr.port}/acme/demo.git`;

  const realRunner = gitPushCommand(gitPath());
  // 1. Default user (no core.sshCommand / GIT_SSH_COMMAND): runs `ssh -o BatchMode=yes`.
  const defaultUserEnv = {
    ...process.env,
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    GIT_SSH_COMMAND: undefined,
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    SSH_ASKPASS: '/evil/askpass',
  };
  const defaultEnv = pushTransportEnvironment(defaultUserEnv, 'ssh');
  const defaultSsh = buildBatchSshCommand(
    readUserSshCommand(gitPath(), sshRoom, defaultEnv, defaultUserEnv),
  );
  assert.equal(defaultSsh, 'ssh -o BatchMode=yes');
  const defaultRun = await realRunner.run({
    cwd: sshProbeRoot,
    args: pushTransportArgs(sshRoom, 'ssh', ['ls-remote', '--', probeSshUrl, 'HEAD'], defaultSsh),
    env: { ...defaultEnv, GIT_TRACE: '1' },
    timeoutMs: 120_000,
  });
  assert.match(defaultRun.stderr, /ssh -o BatchMode=yes/u);
  assert.equal(defaultEnv.SSH_AUTH_SOCK, '/tmp/agent.sock');

  // 2. Global ~/.gitconfig core.sshCommand is preserved with -o BatchMode=yes appended.
  const globalUserEnv = {
    ...process.env,
    HOME: customHome,
    USERPROFILE: customHome,
    GIT_SSH_COMMAND: undefined,
  };
  const globalEnv = pushTransportEnvironment(globalUserEnv, 'ssh');
  const globalSsh = buildBatchSshCommand(
    readUserSshCommand(gitPath(), sshRoom, globalEnv, globalUserEnv),
  );
  assert.equal(globalSsh, 'ssh -i /user/global/key -o BatchMode=yes');
  const globalRun = await realRunner.run({
    cwd: sshProbeRoot,
    args: pushTransportArgs(sshRoom, 'ssh', ['ls-remote', '--', probeSshUrl, 'HEAD'], globalSsh),
    env: { ...globalEnv, GIT_TRACE: '1' },
    timeoutMs: 120_000,
  });
  assert.match(globalRun.stderr, /ssh -i \/user\/global\/key -o BatchMode=yes/u);

  // 3. User GIT_SSH_COMMAND takes precedence over global core.sshCommand and keeps -o BatchMode=yes.
  const envOverrideUserEnv = {
    ...globalUserEnv,
    GIT_SSH_COMMAND: 'ssh -i /user/env/key',
  };
  const envOverrideSsh = buildBatchSshCommand(
    readUserSshCommand(gitPath(), sshRoom, globalEnv, envOverrideUserEnv),
  );
  assert.equal(envOverrideSsh, 'ssh -i /user/env/key -o BatchMode=yes');

  // 4. Valid twin: SSH deliver with working agent socket preserves SSH_AUTH_SOCK, enforces
  // BatchMode=yes, and delivers cleanly (plus custom GIT_SSH_COMMAND twin); checkout-local
  // core.sshCommand stays refused by the checkout config guard.
  for (const userSshCommand of [undefined, 'ssh -i /user/agent/key'] as const) {
    const sshWorld = await gateWorld(t, {
      config: {
        required: [],
        approvers: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' } } },
      },
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
      },
    });
    git(sshWorld.work, ['branch', '-m', 'feature/ssh-agent']);
    git(sshWorld.work, ['remote', 'add', 'origin', 'git@gitlab.example:team/app.git']);
    typedWithoutGh(t, sshWorld.work);
    const sshRemote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: sshWorld.base,
      branchName: 'feature/ssh-agent',
      branchTip: sshWorld.head,
    });
    const sshExit = await run(['deliver'], {
      ...sshWorld.host,
      environment: {
        ...sshWorld.host.environment,
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        PATH: '',
        SSH_AUTH_SOCK: '/tmp/working-agent.sock',
        GIT_SSH_COMMAND: userSshCommand,
      },
      github: () => assert.fail('SSH non-GitHub deliver must never call gh'),
      gitPush: () => sshRemote.runner,
    });
    const sshJson = JSON.parse(sshWorld.world.lines.at(-1)!);
    assert.equal(sshExit, EXIT.passed, JSON.stringify(sshJson));
    assert.equal(sshJson.outcome, 'merged');
    assert.equal(sshRemote.invocations.length, 3);
    const expectedSshArg =
      userSshCommand === undefined
        ? 'core.sshCommand=ssh -o BatchMode=yes'
        : `core.sshCommand=${userSshCommand} -o BatchMode=yes`;
    for (const inv of sshRemote.invocations) {
      assert.equal(inv.env.SSH_AUTH_SOCK, '/tmp/working-agent.sock');
      assert.equal(inv.env.GIT_SSH_COMMAND, undefined);
      assert.ok(inv.args.includes(expectedSshArg), JSON.stringify(inv.args));
    }

    // Checkout-local core.sshCommand is refused before reaching transport.
    if (userSshCommand === undefined) {
      git(sshWorld.work, ['config', '--local', 'core.sshCommand', 'evil-checkout-ssh']);
      const badLocalExit = await run(['deliver'], {
        ...sshWorld.host,
        environment: {
          ...sshWorld.host.environment,
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          PATH: '',
        },
        github: () => assert.fail('must never call gh'),
        gitPush: () => assert.fail('must never reach transport on untrusted checkout config'),
      });
      const badLocalJson = JSON.parse(sshWorld.world.lines.at(-1)!);
      assert.equal(badLocalExit, EXIT.refused, JSON.stringify(badLocalJson));
      assert.equal(badLocalJson.refusal, 'checkout_refused');
    }
  }

  // B4: actual non-Git `temrax init` stays host-neutral without gh.
  const nonGit = join(root, 'not-a-repo');
  mkdirSync(nonGit, { recursive: true });
  typedWithoutGh(t, nonGit);
  const initNonGitExit = await run(['init'], {
    ...host,
    environment: { ...host.environment, PATH: '' },
    github: () => assert.fail('non-Git init must never call gh'),
  });
  const initNonGitJson = JSON.parse(lines.at(-1)!);
  assert.equal(initNonGitExit, EXIT.refused);
  assert.equal(initNonGitJson.refusal, 'checkout_refused');
  assert.doesNotMatch(initNonGitJson.message, /github/iu);

  // B4 (Astra #1 Finding 3): in-checkout git executable with gh absent returns checkout_refused, NEVER missing_gh.
  const insideRepo = join(root, 'in-checkout-tool');
  mkdirSync(insideRepo);
  git(insideRepo, ['init', '--quiet', '--initial-branch', 'main']);
  git(insideRepo, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  const fakeGitInside = join(insideRepo, process.platform === 'win32' ? 'git.exe' : 'git');
  writeFileSync(fakeGitInside, 'not-run', { mode: 0o755 });
  typedWithoutGh(t, insideRepo);
  const provExit = await run(['deliver'], {
    ...host,
    environment: { ...host.environment, TEMRAX_GIT: fakeGitInside, PATH: '' },
    github: () => assert.fail('in-checkout tool must refuse before gh'),
    gitPush: () => assert.fail('in-checkout tool must make 0 transport calls'),
  });
  const provJson = JSON.parse(lines.at(-1)!);
  assert.equal(provExit, EXIT.refused, JSON.stringify(provJson));
  assert.equal(provJson.refusal, 'checkout_refused', JSON.stringify(provJson));
});

test('B2/B4/B5/B6/B7/B9/B10 end-to-end row gaps: gh-absent valid delivery, trunk default branch, mid-verify HEAD change, and recovery', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('passes', () => {});\n",
    },
  });
  const sshDir = join(world.host.home, '.ssh');
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(join(sshDir, 'config'), 'Host gl-alias\n  HostName gitlab.com\n  User git\n');
  git(world.work, ['branch', '-m', 'feature/alias-ok']);
  git(world.work, ['remote', 'add', 'origin', 'git@gl-alias:Team/Sub/App.git']);

  // B2/B9/B10: Valid non-GitHub delivery via resolved SSH alias with gh completely absent; raw JSON starts with {"message":.
  const remote = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: 'feature/alias-ok',
    branchTip: world.head,
  });
  typedWithoutGh(t, world.work);
  const okExit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    github: () => assert.fail('non-GitHub deliver must never call gh'),
    gitPush: () => remote.runner,
  });
  const rawLine = world.world.lines.at(-1)!;
  assert.ok(rawLine.startsWith('{"message":'), rawLine);
  const okJson = JSON.parse(rawLine);
  assert.equal(okExit, EXIT.passed, rawLine);
  assert.equal(okJson.outcome, 'merged');
  assert.equal(okJson.target, 'trunk');
  assert.equal(remote.pushInvocations.length, 1);
  assert.equal(remote.confirmInvocations.length, 1);
  const pushArgs = remote.pushInvocations[0]!.args;
  assert.ok(!pushArgs.includes('--force'));
  assert.ok(pushArgs.includes(`--force-with-lease=refs/heads/trunk:${world.base}`));
  assert.ok(pushArgs.includes('--porcelain'));
  assert.ok(pushArgs.includes('--no-verify'));
  assert.ok(pushArgs.includes('--no-follow-tags'));
  assert.ok(pushArgs.includes('--no-recurse-submodules'));
  assert.equal(pushArgs.at(-3), '--');
  assert.equal(pushArgs.at(-2), 'git@gl-alias:Team/Sub/App.git');
  assert.equal(pushArgs.at(-1), `${world.head}:refs/heads/trunk`);

  // B4: Running on non-main discovered default branch `trunk` refuses pull_refused naming `trunk`.
  git(world.work, ['branch', '-m', 'trunk']);
  const onTrunk = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: 'trunk',
    branchTip: world.base,
  });
  const trunkExit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    github: () => assert.fail('must never call gh'),
    gitPush: () => onTrunk.runner,
  });
  const trunkJson = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(trunkExit, EXIT.refused);
  assert.equal(trunkJson.refusal, 'pull_refused');
  assert.match(trunkJson.message, /\btrunk\b/u);
  assert.equal(onTrunk.pushInvocations.length, 0);

  // B5: Equal tip (HEAD === targetTip) refuses base_changed with no commits ahead and 0 pushes.
  git(world.work, ['checkout', '--quiet', '-b', 'feature/equal', world.base]);
  const equalRemote = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: 'feature/equal',
    branchTip: world.base,
  });
  const equalExit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    github: () => assert.fail('must never call gh'),
    gitPush: () => equalRemote.runner,
  });
  const equalJson = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(equalExit, EXIT.refused);
  assert.equal(equalJson.refusal, 'base_changed');
  assert.match(equalJson.message, /no commits ahead of trunk/u);
  assert.equal(equalRemote.pushInvocations.length, 0);

  // B7: Tracked staged modification triggers dirty_tree (exit 1) with 0 pushes.
  git(world.work, ['checkout', '--quiet', 'trunk']);
  git(world.work, ['branch', '-m', 'feature/staged']);
  const origTest = readFileSync(join(world.work, 'test/a.test.mjs'), 'utf8');
  writeFileSync(join(world.work, 'test/a.test.mjs'), origTest + '// staged edit\n');
  git(world.work, ['add', 'test/a.test.mjs']);
  const stagedRemote = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: 'feature/staged',
    branchTip: world.head,
  });
  const stagedExit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    github: () => assert.fail('must never call gh'),
    gitPush: () => stagedRemote.runner,
  });
  const stagedJson = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(stagedExit, 1);
  assert.equal(stagedJson.exit, 1);
  assert.equal(stagedJson.outcome, 'blocked');
  assert.equal(stagedJson.reason, 'dirty_tree');
  assert.equal(stagedRemote.pushInvocations.length, 0);
  git(world.work, ['reset', '--quiet', '--hard', 'HEAD']);

  // B7: HEAD moved during verification (causing stale_plan/tree_changed) STILL reports head_changed with 0 pushes.
  const otherCommit = (() => {
    git(world.work, ['checkout', '--quiet', '-b', 'feature/side', world.base]);
    writeFileSync(join(world.work, 'side.txt'), 'side\n');
    git(world.work, ['add', 'side.txt']);
    git(world.work, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'Side commit',
    ]);
    const oid = git(world.work, ['rev-parse', 'HEAD']);
    git(world.work, ['checkout', '--quiet', 'feature/staged']);
    return oid;
  })();
  const movedRemote = makeFakeRemote({
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: 'feature/staged',
    branchTip: world.head,
  });
  let flipped = false;
  const movedExit = await run(['deliver'], {
    ...world.host,
    environment: { ...world.host.environment, PATH: '' },
    terminal: () => ({
      show: () => {
        if (!flipped) {
          flipped = true;
          git(world.work, ['reset', '--quiet', '--hard', otherCommit]);
        }
      },
      ask: async () => '',
    }),
    github: () => assert.fail('must never call gh'),
    gitPush: () => movedRemote.runner,
  });
  const movedJson = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(movedExit, EXIT.refused, JSON.stringify(movedJson));
  assert.equal(movedJson.refusal, 'head_changed', JSON.stringify(movedJson));
  assert.equal(movedRemote.pushInvocations.length, 0);
});
