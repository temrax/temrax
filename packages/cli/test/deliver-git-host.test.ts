// Parser, transport, Requirements 1-4, and pre-origin checks for single-user Git-host delivery (V1.196).
// Real bare-remote end-to-end and refusal-twin tests live in deliver-git-host-refusals.test.ts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import {
  branchProtectedMessage,
  cures,
  deliveryGitHostMergedMessage,
  pushBranchFirstMessage,
} from '../src/cures.ts';
import {
  classifyPushFailure,
  parseExactRefTip,
  parseLsRemoteBranchState,
  parsePushOrigin,
  pushTransportArgs,
  pushTransportEnvironment,
} from '../src/git-push.ts';
import type { Host } from '../src/host.ts';
import { NOT_A_REPOSITORY_ADVICE } from '../src/init-advice.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote, typedWithoutGh } from './support/git-host.ts';
import { typedIn } from './support/typed-in.ts';

test('parsePushOrigin separates GitHub, valid HTTPS/SSH hosts, credentials in URL, and unsupported protocols', () => {
  // Valid non-GitHub origins (HTTPS, Bitbucket username-only HTTPS, custom port, nested groups, SSH, SSH alias).
  assert.deepEqual(parsePushOrigin('https://gitlab.com/team/sub/nested.git'), {
    kind: 'push',
    origin: {
      url: 'https://gitlab.com/team/sub/nested.git',
      protocol: 'https',
      host: 'gitlab.com',
      port: null,
      path: 'team/sub/nested',
      displayHost: 'gitlab.com',
    },
  });
  assert.deepEqual(parsePushOrigin('https://alice@bitbucket.org/workspace/app.git'), {
    kind: 'push',
    origin: {
      url: 'https://alice@bitbucket.org/workspace/app.git',
      protocol: 'https',
      host: 'bitbucket.org',
      port: null,
      path: 'workspace/app',
      displayHost: 'bitbucket.org',
    },
  });
  assert.deepEqual(parsePushOrigin('https://forge.example:8443/org/sub/repo.git'), {
    kind: 'push',
    origin: {
      url: 'https://forge.example:8443/org/sub/repo.git',
      protocol: 'https',
      host: 'forge.example',
      port: '8443',
      path: 'org/sub/repo',
      displayHost: 'forge.example:8443',
    },
  });
  assert.deepEqual(parsePushOrigin('git@gitlab-work:team/sub/app.git'), {
    kind: 'push',
    origin: {
      url: 'git@gitlab-work:team/sub/app.git',
      protocol: 'ssh',
      host: 'gitlab-work',
      port: null,
      path: 'team/sub/app',
      displayHost: 'gitlab-work',
    },
  });
  assert.deepEqual(parsePushOrigin('ssh://git@bitbucket.org:2222/workspace/app.git'), {
    kind: 'push',
    origin: {
      url: 'ssh://git@bitbucket.org:2222/workspace/app.git',
      protocol: 'ssh',
      host: 'bitbucket.org',
      port: '2222',
      path: 'workspace/app',
      displayHost: 'bitbucket.org:2222',
    },
  });
  // Standard self-hosted bare Git SSH scp-like form with an absolute path matches ssh:// identity.
  const scpAbsolute = parsePushOrigin('git@gitbox.local:/srv/git/team/app.git');
  const sshAbsolute = parsePushOrigin('ssh://git@gitbox.local/srv/git/team/app.git');
  assert.deepEqual(scpAbsolute, {
    kind: 'push',
    origin: {
      url: 'git@gitbox.local:/srv/git/team/app.git',
      protocol: 'ssh',
      host: 'gitbox.local',
      port: null,
      path: 'srv/git/team/app',
      displayHost: 'gitbox.local',
    },
  });
  assert.equal(sshAbsolute.kind, 'push');
  if (scpAbsolute.kind === 'push' && sshAbsolute.kind === 'push') {
    assert.equal(scpAbsolute.origin.host, sshAbsolute.origin.host);
    assert.equal(scpAbsolute.origin.port, sshAbsolute.origin.port);
    assert.equal(scpAbsolute.origin.path, sshAbsolute.origin.path);
    assert.equal(scpAbsolute.origin.displayHost, sshAbsolute.origin.displayHost);
  }
  assert.deepEqual(parsePushOrigin('gitbox.local:/srv/git/project.git'), {
    kind: 'push',
    origin: {
      url: 'gitbox.local:/srv/git/project.git',
      protocol: 'ssh',
      host: 'gitbox.local',
      port: null,
      path: 'srv/git/project',
      displayHost: 'gitbox.local',
    },
  });

  // GitHub origins (including trailing dot) and GitHub SSH aliases ALWAYS stay on GitHub.
  for (const githubUrl of [
    'https://github.com/owner/repo.git',
    'https://GitHub.COM/owner/repo',
    'https://github.com./owner/repo.git',
    'https://alice@github.com/owner/repo.git',
    'git@github.com:owner/repo.git',
    'git@github.com.:owner/repo.git',
    'ssh://git@github.com/owner/repo.git',
    'ssh://git@github.com:443/owner/repo.git',
    'http://github.com/owner/repo.git',
    'https://github.com/only-owner',
    'git@github-work:owner/repo.git',
    'git@github.com-work:owner/repo.git',
    'ssh://git@github-work/owner/repo.git',
  ]) {
    assert.deepEqual(parsePushOrigin(githubUrl), { kind: 'github' }, githubUrl);
  }

  // Non-GitHub lookalike host containing "github.com" as substring is NOT treated as GitHub.
  assert.equal(parsePushOrigin('https://not-github.com.example/team/app.git').kind, 'push');

  // Embedded passwords (including empty username or trailing colon) are refused as credentials_in_url.
  for (const secretUrl of [
    ['https://', ['user', 'secret'].join(':'), '@gitlab.com/team/app.git'].join(''),
    ['https://', ['', 'secret'].join(':'), '@gitlab.com/team/app.git'].join(''),
    ['https://', ['user', ''].join(':'), '@gitlab.com/team/app.git'].join(''),
    ['ssh://', ['git', 'secret'].join(':'), '@gitlab.com/team/app.git'].join(''),
  ]) {
    assert.deepEqual(
      parsePushOrigin(secretUrl),
      { kind: 'refused', reason: 'credentials_in_url' },
      secretUrl,
    );
  }

  // Unsupported protocols, local paths, UNC paths, helpers, traversal, and option-shaped strings are refused.
  for (const badUrl of [
    'http://gitlab.com/team/app.git',
    'git://gitlab.com/team/app.git',
    'file:///tmp/repo.git',
    '/tmp/repo.git',
    '/srv/git/team/app.git',
    'C:\\repos\\app',
    'C:/srv/git/app.git',
    'c:/srv/git/app.git',
    'C:srv/git/app.git',
    'git@C:/srv/git/app.git',
    '\\\\server\\share\\repo',
    'ext::sh -c evil',
    'https://gitlab.com/team/../app.git',
    'https://gitlab.com/team/%2e%2e/app.git',
    'https://gitlab.com/team/app?x=1',
    'https://gitlab.com/team/app#frag',
    'git@gitbox.local://srv/git/app.git',
    'git@gitbox.local:/srv//git/app.git',
    'git@gitbox.local:/',
    'git@gitbox.local:/.git',
    'git@gitbox.local:/srv/git/my app.git',
    'git@gitbox.local:/srv/git/../secret/app.git',
    'git@gitbox.local:/srv/./app.git',
    'git@gitbox.local:/-evil/app.git',
    'git@gitbox.local:/srv/-evil/app.git',
    'git@-gitbox.local:/srv/git/app.git',
    '-oProxyCommand=evil:/srv/git/app.git',
    '-oProxyCommand=evil',
  ]) {
    assert.deepEqual(
      parsePushOrigin(badUrl),
      { kind: 'refused', reason: 'protocol_unsupported' },
      badUrl,
    );
  }
});

test('transport environment strips every inherited GIT_* variable and CLI overrides block hooks, extra protocols, and push options', () => {
  const env = pushTransportEnvironment(
    {
      HOME: '/home/user',
      PATH: '/usr/bin',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      HTTPS_PROXY: 'https://proxy.example:3128',
      GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
      GIT_CONFIG_COUNT: '1',
      GIT_SSH_COMMAND: 'evil-ssh',
      GIT_DIR: '/evil/dir',
      GIT_ASKPASS: '/evil/askpass',
      git_config_global: '/evil/gitconfig',
    },
    'ssh',
  );
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.SSH_AUTH_SOCK, '/tmp/agent.sock');
  assert.equal(env.HTTPS_PROXY, 'https://proxy.example:3128');
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_SSH_COMMAND, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_ASKPASS, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'ssh');
  assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(env.SSH_ASKPASS_REQUIRE, 'never');
  assert.equal(env.GCM_INTERACTIVE, 'never');

  const args = pushTransportArgs('/tmp/room.git', 'https', ['push', '--porcelain']);
  assert.ok(args.includes('protocol.allow=never'));
  assert.ok(args.includes('protocol.https.allow=always'));
  assert.ok(!args.includes('protocol.ssh.allow=always'));
  assert.ok(args.includes('credential.interactive=never'));
  assert.ok(args.includes('push.followTags=false'));
  assert.ok(args.includes('push.gpgSign=false'));
  assert.ok(args.includes('push.recurseSubmodules=no'));
  assert.ok(args.includes('push.pushOption='));
  assert.ok(args.some((arg) => arg.startsWith('core.hooksPath=')));
});

test('ls-remote parsers and failure classifier handle strict exact-ref matching and refusal categories', () => {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  assert.deepEqual(
    parseLsRemoteBranchState(
      `ref: refs/heads/trunk\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/feature/x\n`,
      'feature/x',
    ),
    { target: 'trunk', targetTip: base, branchTip: head },
  );
  assert.equal(
    parseLsRemoteBranchState(`ref: refs/heads/my main\tHEAD\n${base}\tHEAD\n`, 'feature/x'),
    'branch_unsupported',
  );
  assert.equal(parseLsRemoteBranchState(`${base}\tHEAD\n`, 'feature/x'), null);
  assert.equal(parseLsRemoteBranchState('', 'feature/x'), null);
  assert.equal(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\n${base}\tHEAD\nmalformed-line\n`,
      'feature/x',
    ),
    null,
  );
  assert.equal(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\nref: refs/heads/trunk\tHEAD\n${base}\tHEAD\n`,
      'feature/x',
    ),
    null,
  );
  assert.equal(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/main\n`,
      'main',
    ),
    null,
  );
  // Tail-matched ref must NOT satisfy exact branch check.
  assert.deepEqual(
    parseLsRemoteBranchState(
      `ref: refs/heads/main\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/sub/feature/x\n`,
      'feature/x',
    ),
    { target: 'main', targetTip: base, branchTip: null },
  );
  assert.equal(
    parseExactRefTip(`${head}\trefs/heads/main\n${base}\trefs/heads/other/main\n`, 'main'),
    head,
  );
  assert.equal(parseExactRefTip(`${head}\trefs/heads/other/main\n`, 'main'), null);
  assert.equal(parseExactRefTip('not-a-valid-line\n', 'main'), null);
  assert.equal(
    parseExactRefTip(`${head}\trefs/heads/main\n${base}\trefs/heads/main\n`, 'main'),
    null,
  );
  // Prose fallback for shell-unsafe branch names and honest singular/skipped landing messages.
  assert.match(pushBranchFirstMessage('-unsafe'), /^Push your branch first to origin/u);
  assert.doesNotMatch(pushBranchFirstMessage('-unsafe'), /git push -u origin -unsafe/u);
  assert.match(
    deliveryGitHostMergedMessage({
      cases: { passed: 1, skipped: 0 },
      head,
      base,
      target: 'main',
      host: 'gitlab.example',
    }),
    /^1 test passed on commit bbbbbbb\. Pushed bbbbbbb to main on gitlab\.example from exact base aaaaaaa\. Temrax did not check a merge\/pull request, approvals, CI checks, or a merge queue\. Check that your merge request is closed\.$/u,
  );
  assert.match(
    deliveryGitHostMergedMessage({
      cases: { passed: 2, skipped: 1 },
      head,
      base,
      target: 'main',
      host: 'gitlab.com',
    }),
    /^2 tests passed \(1 skipped\) on commit bbbbbbb\. .*Check that your merge request is closed\.$/u,
  );
  for (const pullHost of [
    'bitbucket.org',
    'bitbucket.org:443',
    'bitbucket.company.internal',
    'codeberg.org',
    'gitea.example:3000',
    'forgejo.internal',
    'dev.azure.com',
    'acme.visualstudio.com',
  ]) {
    assert.match(
      deliveryGitHostMergedMessage({
        cases: { passed: 3, skipped: 0 },
        head,
        base,
        target: 'main',
        host: pullHost,
      }),
      /Check that your pull request is closed\.$/u,
      `expected pull request noun for ${pullHost}`,
    );
  }
  for (const unknownHost of ['forge.example:8443', '[::1]:8443', 'gitlab.bitbucket.example']) {
    assert.match(
      deliveryGitHostMergedMessage({
        cases: { passed: 3, skipped: 0 },
        head,
        base,
        target: 'main',
        host: unknownHost,
      }),
      /Check that your merge or pull request is closed\.$/u,
      `expected neutral noun for ${unknownHost}`,
    );
  }
  assert.equal(
    branchProtectedMessage('main', 'bitbucket.org', head),
    'The server bitbucket.org refused the push to main because the branch is protected or declined by a server rule. Nothing was merged. Local verification passed on commit bbbbbbb; merge your pull request on bitbucket.org instead. If the host also refuses the merge, check the request page for a missing requirement, such as a successful build or an approval.',
  );
  assert.equal(
    branchProtectedMessage('main', 'gitlab.com', head),
    'The server gitlab.com refused the push to main because the branch is protected or declined by a server rule. Nothing was merged. Local verification passed on commit bbbbbbb; merge your merge request on gitlab.com instead. If the host also refuses the merge, check the request page for a missing requirement, such as a successful build or an approval.',
  );
  assert.equal(
    branchProtectedMessage('trunk', 'forge.example:8443', head),
    'The server forge.example:8443 refused the push to trunk because the branch is protected or declined by a server rule. Nothing was merged. Local verification passed on commit bbbbbbb; merge your merge or pull request on forge.example:8443 instead. If the host also refuses the merge, check the request page for a missing requirement, such as a successful build or an approval.',
  );
  assert.equal(classifyPushFailure('! [rejected] main -> main (stale info)'), 'stale_base');
  assert.equal(
    classifyPushFailure('! [remote rejected] main -> main (remote ref updated since checkout)'),
    'stale_base',
  );
  assert.equal(
    classifyPushFailure('ng refs/heads/main incorrect old value provided'),
    'stale_base',
  );
  assert.equal(
    classifyPushFailure('remote: GitLab: You are not allowed to push code to protected branches'),
    'branch_protected',
  );
  assert.equal(
    classifyPushFailure('remote: HTTP Basic: Access denied. Authentication failed'),
    'auth_required',
  );
  assert.equal(
    classifyPushFailure('fatal: Cannot prompt because user interactivity has been disabled.'),
    'auth_required',
  );
  assert.equal(classifyPushFailure('fatal: unable to connect'), 'push_failed');
});

test('Requirement 1: refuses unpublished or outdated remote branch with exact push command before verification or push, then succeeds once pushed', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);

  // 1a. Remote branch does not exist yet on the server.
  const unpushed = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: null,
  });
  let verifyRan = false;
  const unpushedHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => unpushed.runner,
    execution: (slot) => {
      verifyRan = true;
      return world.host.execution(slot);
    },
  };
  const refusedMissing = await invoke(unpushedHost);
  assert.equal(refusedMissing.exit, EXIT.refused);
  assert.equal(refusedMissing.answer.refusal, 'branch_unpushed');
  assert.match(refusedMissing.answer.message, /Push your branch first/u);
  assert.ok(refusedMissing.answer.message.includes(`git push -u origin ${branch}`));
  assert.equal(verifyRan, false);
  assert.equal(unpushed.pushInvocations.length, 0);

  // 1b. Remote branch exists, but points to an older commit than HEAD.
  const staleBranch = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.base,
  });
  const refusedStale = await invoke({
    ...unpushedHost,
    gitPush: () => staleBranch.runner,
  });
  assert.equal(refusedStale.exit, EXIT.refused);
  assert.equal(refusedStale.answer.refusal, 'branch_unpushed');
  assert.match(refusedStale.answer.message, /Push your branch first/u);
  assert.ok(refusedStale.answer.message.includes(`git push -u origin ${branch}`));
  assert.equal(verifyRan, false);
  assert.equal(staleBranch.pushInvocations.length, 0);

  // 1c. Valid counterpart: once the user pushed the exact HEAD to their remote branch, deliver lands.
  const pushed = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head,
  });
  const landed = await invoke({
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => pushed.runner,
  });
  assert.equal(landed.exit, EXIT.passed, JSON.stringify(landed.answer));
  assert.equal(landed.answer.outcome, 'merged');
  assert.equal(pushed.pushInvocations.length, 1);
  assert.equal(pushed.sawAlternates(), true);
  assert.equal(existsSync(pushed.sawRoomDir()), false, 'disposable room.git must be removed');
});

test('Requirement 2: default branch moved (unfetched, diverged, and mid-verify stale push) gives two-step guidance without rebase or retry', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);

  const assertTwoStepNoRebase = (message: string, target: string) => {
    assert.match(
      message,
      new RegExp(`The default branch ${target} moved on gitlab\\.example\\.`, 'u'),
    );
    assert.match(
      message,
      /1\.\s+Bring main into your branch:.*git fetch origin.*git merge origin\/main/u,
    );
    assert.match(message, /2\.\s+Run "temrax deliver" again\./u);
    assert.doesNotMatch(message, /rebase/iu);
  };

  // 2a. Remote main moved to a commit not yet fetched locally.
  const unfetched = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: 'c'.repeat(40),
    branchName: branch,
    branchTip: world.head,
  });
  const resUnfetched = await invoke({
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => unfetched.runner,
  });
  assert.equal(resUnfetched.exit, EXIT.refused);
  assert.equal(resUnfetched.answer.refusal, 'base_changed');
  assertTwoStepNoRebase(resUnfetched.answer.message, 'main');
  assert.equal(unfetched.pushInvocations.length, 0);

  // 2b. Remote main moved to a commit fetched locally, diverged from the branch.
  const movedTip = world.commitOn(world.base, { 'other.txt': 'from-main\n' }, 'Main moved');
  git(world.work, ['checkout', '--quiet', branch]);
  const diverged = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: movedTip,
    branchName: branch,
    branchTip: world.head,
  });
  const resDiverged = await invoke({
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => diverged.runner,
  });
  assert.equal(resDiverged.exit, EXIT.refused);
  assert.equal(resDiverged.answer.refusal, 'base_changed');
  assertTwoStepNoRebase(resDiverged.answer.message, 'main');
  assert.equal(diverged.pushInvocations.length, 0);

  // 2c. Mid-verify race: main moved while tests ran; server refuses stale CAS, zero second try.
  for (const serverError of [
    '! [rejected] head -> main (stale info)\n',
    'remote: ng refs/heads/main incorrect old value provided\n',
  ]) {
    const raced = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: world.base,
      branchName: branch,
      branchTip: world.head,
      pushOutcome: () => ({ exit: 1, stdout: '', stderr: serverError }),
    });
    const resRace = await invoke({
      ...world.host,
      github: () => assert.fail('non-GitHub deliver must never invoke gh'),
      gitPush: () => raced.runner,
    });
    assert.equal(resRace.exit, EXIT.refused);
    assert.equal(resRace.answer.refusal, 'stale_base');
    assertTwoStepNoRebase(resRace.answer.message, 'main');
    assert.equal(raced.pushInvocations.length, 1, 'Temrax must never make a second push attempt');
  }
});

test('Requirement 3: merged answer uses Section 3 sentence and honestly tells the user to check that their merge request is closed', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    origin: 'https://forge.example:8443/team/sub/app.git',
    defaultBranch: 'trunk',
  });
  const state = {
    defaultBranch: 'trunk',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head,
  };
  const remote = makeFakeRemote(state);
  const terminalLines: string[] = [];
  const host: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => remote.runner,
    terminal: () => ({
      show: (text: string) => terminalLines.push(text),
      ask: async () => assert.fail('deliver never prompts'),
    }),
  };

  const first = await invoke(host);
  assert.equal(first.exit, EXIT.passed, JSON.stringify(first.answer));
  assert.equal(Object.keys(first.answer)[0], 'message');
  const expectedMessage =
    `All 2 tests passed on commit ${world.head.slice(0, 7)}. ` +
    `Pushed ${world.head.slice(0, 7)} to trunk on forge.example:8443 from exact base ${world.base.slice(0, 7)}. ` +
    'Temrax did not check a merge/pull request, approvals, CI checks, or a merge queue. ' +
    'Check that your merge or pull request is closed.';
  assert.equal(first.answer.message, expectedMessage);
  assert.equal(first.answer.outcome, 'merged');
  assert.equal(first.answer.transport, 'git-push');
  assert.equal(first.answer.host, 'forge.example:8443');
  assert.equal(first.answer.target, 'trunk');
  assert.equal(first.answer.base, world.base);
  assert.equal(first.answer.head, world.head);
  assert.match(first.answer.green, /^[0-9a-f]{64}$/u);
  assert.doesNotMatch(
    first.answer.message.replace(
      /Check that your (?:merge|pull|merge or pull) request is closed\.$/u,
      '',
    ),
    /Pull request #\d+ is merged|is closed\./iu,
  );
  assert.deepEqual(terminalLines, [cures.deliveryStartNotice]);

  // Reused green verification preserves the exact first-field message quietly without a terminal.
  state.targetTip = world.base;
  const second = await invoke({
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => remote.runner,
    terminal: () => null,
  });
  assert.equal(second.exit, EXIT.passed, JSON.stringify(second.answer));
  assert.equal(Object.keys(second.answer)[0], 'message');
  assert.equal(second.answer.message, expectedMessage);
  assert.equal(second.answer.green, first.answer.green);

  // Bitbucket and GitLab each receive their own request noun in end-to-end delivery output (reusing verified green).
  for (const [origin, expectedEnding] of [
    ['https://bitbucket.org/team/app.git', 'Check that your pull request is closed.'],
    ['https://gitlab.com/team/app.git', 'Check that your merge request is closed.'],
  ] as const) {
    git(world.work, ['remote', 'set-url', 'origin', origin]);
    const hostRemote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: world.base,
      branchName: branch,
      branchTip: world.head,
    });
    const delivered = await invoke({
      ...world.host,
      github: () => assert.fail('non-GitHub deliver must never invoke gh'),
      gitPush: () => hostRemote.runner,
    });
    assert.equal(delivered.exit, EXIT.passed, JSON.stringify(delivered.answer));
    assert.ok(
      delivered.answer.message.endsWith(expectedEnding),
      `expected "${expectedEnding}" in "${delivered.answer.message}"`,
    );
  }
});

test('Requirement 4: github.com and configured GitHub Enterprise NEVER take the git-push path, even when gh fails or is missing', async (t) => {
  const { world } = await gitHostSetup(t, {
    origin: 'https://github.com/example-org/example-repo.git',
  });
  let gitPushCalls = 0;

  for (const [githubOrigin, withGhRefusal] of [
    ['https://github.com/example-org/example-repo.git', 'github_unavailable'],
    ['git@github.com:example-org/example-repo.git', 'github_unavailable'],
    ['ssh://git@github.com/example-org/example-repo.git', 'github_unavailable'],
    ['https://alice@github.com/example-org/example-repo.git', 'github_unavailable'],
  ] as const) {
    git(world.work, ['remote', 'set-url', 'origin', githubOrigin]);
    typedIn(t, world.work);

    // 4a. gh fails with auth error (exit 4), generic error (exit 1), and rate limit (403).
    for (const ghResult of [
      { exit: 4, stdout: new Uint8Array() },
      { exit: 1, stdout: Buffer.from('HTTP/2 500\r\n\r\nserver error') },
      {
        exit: 1,
        stdout: Buffer.from(
          'HTTP/2 403\r\nx-ratelimit-remaining: 0\r\n\r\nAPI rate limit exceeded',
        ),
      },
    ]) {
      const exit = await run(['deliver'], {
        ...world.host,
        github: () => ({ run: async () => ghResult }),
        gitPush: () => {
          gitPushCalls += 1;
          return assert.fail(`gitPush must NEVER be called for ${githubOrigin}`);
        },
      });
      assert.equal(exit, EXIT.refused);
      const answer = JSON.parse(world.world.lines.at(-1)!);
      assert.equal(answer.refusal, withGhRefusal, `${githubOrigin}: ${JSON.stringify(answer)}`);
      assert.equal(gitPushCalls, 0);
    }

    // 4b. gh is missing completely (`missing_gh`) — still NEVER falls back to git-push.
    typedWithoutGh(t, world.work);
    const missingExit = await run(['deliver'], {
      ...world.host,
      environment: { ...world.host.environment, PATH: '' },
      github: () => assert.fail('missing gh should refuse before calling runner'),
      gitPush: () => {
        gitPushCalls += 1;
        return assert.fail(`gitPush must NEVER be called when gh is missing for ${githubOrigin}`);
      },
    });
    assert.equal(missingExit, EXIT.refused);
    assert.equal(JSON.parse(world.world.lines.at(-1)!).refusal, 'missing_gh');
    assert.equal(gitPushCalls, 0);
  }

  // 4c. Configured GitHub Enterprise (`githubHost`) also stays on GitHub even when gh fails,
  // including when origin points to a different non-GitHub host (mismatch refuses on GitHub path).
  const { world: ghe } = await gitHostSetup(t, {
    origin: 'https://ghe.corp.example/example-org/example-repo.git',
    configVersion: 10,
    extraConfig: { githubHost: 'ghe.corp.example' },
  });
  git(ghe.work, ['update-ref', 'refs/remotes/origin/main', ghe.base]);
  git(ghe.work, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  typedIn(t, ghe.work);
  let ghePushCalls = 0;
  const gheExit = await run(['deliver'], {
    ...ghe.host,
    github: () => ({ run: async () => ({ exit: 4, stdout: new Uint8Array() }) }),
    gitPush: () => {
      ghePushCalls += 1;
      return assert.fail('gitPush must NEVER be called for configured githubHost');
    },
  });
  assert.equal(gheExit, EXIT.refused);
  assert.equal(JSON.parse(ghe.world.lines.at(-1)!).refusal, 'github_unavailable');
  assert.equal(ghePushCalls, 0);

  git(ghe.work, ['remote', 'set-url', 'origin', 'https://gitlab.example/team/app.git']);
  const gheMismatchExit = await run(['deliver'], {
    ...ghe.host,
    gitPush: () => {
      ghePushCalls += 1;
      return assert.fail('gitPush must NEVER be called on pinned githubHost mismatch');
    },
  });
  assert.equal(gheMismatchExit, EXIT.refused);
  assert.equal(JSON.parse(ghe.world.lines.at(-1)!).refusal, 'github_host_mismatch');
  assert.equal(ghePushCalls, 0);
});

test('Pre-origin deliver and init refusals stay host-neutral and do not require GitHub CLI', async (t) => {
  assert.doesNotMatch(NOT_A_REPOSITORY_ADVICE, /github/iu);
  assert.match(NOT_A_REPOSITORY_ADVICE, /not a Git repository.*git init.*temrax init/u);

  const { world } = await gitHostSetup(t);
  const noGhHost: Host = {
    ...world.host,
    github: () => assert.fail('pre-origin deliver refusals must not invoke gh'),
    gitPush: () => assert.fail('pre-origin deliver refusals must not invoke gitPush'),
  };

  // 1. Folder outside any Git repository
  const nonGit = join(world.world.root, 'outside-any-repo');
  mkdirSync(nonGit, { recursive: true });
  typedWithoutGh(t, nonGit);
  const beforeNonGit = world.world.lines.length;
  assert.equal(await run(['deliver'], noGhHost), EXIT.refused);
  const nonGitAns = JSON.parse(world.world.lines[beforeNonGit]!);
  assert.equal(nonGitAns.refusal, 'checkout_refused');
  assert.match(nonGitAns.message, /not a Git repository.*temrax deliver/u);
  assert.doesNotMatch(nonGitAns.message, /github/iu);

  // 2. Repository with no origin remote
  git(world.work, ['remote', 'remove', 'origin']);
  typedWithoutGh(t, world.work);
  const beforeNoOrigin = world.world.lines.length;
  assert.equal(await run(['deliver'], noGhHost), EXIT.refused);
  const noOriginAns = JSON.parse(world.world.lines[beforeNoOrigin]!);
  assert.equal(noOriginAns.refusal, 'checkout_refused');
  assert.match(noOriginAns.message, /no "origin" remote.*git remote add origin/u);
  assert.doesNotMatch(noOriginAns.message, /github/iu);

  // 3. Repository with multiple origin URLs
  git(world.work, ['remote', 'add', 'origin', 'https://gitlab.example/team/a.git']);
  git(world.work, ['config', '--add', 'remote.origin.url', 'https://bitbucket.org/team/b.git']);
  const beforeMulti = world.world.lines.length;
  assert.equal(await run(['deliver'], noGhHost), EXIT.refused);
  const multiAns = JSON.parse(world.world.lines[beforeMulti]!);
  assert.equal(multiAns.refusal, 'checkout_refused');
  assert.match(multiAns.message, /multiple URLs.*temrax verify run/u);
  assert.doesNotMatch(multiAns.message, /github/iu);
});
