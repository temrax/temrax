// Real bare-remote end-to-end and refusal-twin tests for single-user Git-host delivery (V1.196).
// Parser, transport, Requirements 1-4, and pre-origin checks live in deliver-git-host.test.ts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { projectText, type ConfigOptions } from '../../gate/test/support/world.ts';
import { run } from '../src/cli.ts';
import { branchProtectedMessage } from '../src/cures.ts';
import { deliver, project } from '../src/deliver.ts';
import type { GitPushRunner } from '../src/git-push.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote, runRealGit } from './support/git-host.ts';
import { typedIn } from './support/typed-in.ts';
import { gitPath, makeHost } from './support/world.ts';

test('real Git bare remote end-to-end (main checkout and linked worktree): isolates checkout hooks/config, verifies CAS push, and refuses mid-race move', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    origin: 'https://gitlab.example/team/sub/live.git',
  });
  const bare = join(world.world.root, 'remote.git');
  git(world.world.root, ['init', '--bare', '--quiet', '--initial-branch', 'main', bare]);
  // Seed remote main with base only (branch is NOT pushed yet).
  git(world.work, ['push', '--quiet', bare, `${world.base}:refs/heads/main`]);

  // Plant a checkout pre-push hook that would fail and leave a witness file if ever executed.
  const hookWitness = join(world.world.root, 'hook-ran');
  const hooksDir = join(world.work, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(
    join(hooksDir, 'pre-push'),
    `#!/bin/sh\necho ran > "${hookWitness.replaceAll('\\', '/')}"\nexit 1\n`,
    { mode: 0o755 },
  );

  // Test-only bridge: executes the real git binary inside Temrax's real disposable room.git,
  // mapping the test HTTPS URL to the local bare repo while checking production isolation flags.
  const realLocalBridge = (): GitPushRunner => ({
    async run(invocation) {
      assert.equal(invocation.env.GIT_ALLOW_PROTOCOL, 'https');
      assert.equal(invocation.env.GIT_TERMINAL_PROMPT, '0');
      assert.ok(existsSync(join(invocation.cwd, 'objects', 'info', 'alternates')));
      const mappedArgs = invocation.args.map((arg) =>
        arg === 'https://gitlab.example/team/sub/live.git'
          ? bare
          : arg === 'protocol.https.allow=always'
            ? 'protocol.file.allow=always'
            : arg,
      );
      return runRealGit(
        gitPath(),
        mappedArgs,
        invocation.cwd,
        { ...invocation.env, GIT_ALLOW_PROTOCOL: 'file' },
        invocation.timeoutMs,
      );
    },
  });

  const liveHost: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: realLocalBridge,
  };

  // Before pushing the branch: refused with branch_unpushed; remote main unchanged.
  const beforePush = await invoke(liveHost);
  assert.equal(beforePush.exit, EXIT.refused);
  assert.equal(beforePush.answer.refusal, 'branch_unpushed');
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), world.base);

  // User pushes branch (without hooks on this fixture push) so HEAD exists on remote branch.
  git(world.work, ['push', '--quiet', '--no-verify', bare, `${world.head}:refs/heads/${branch}`]);

  // Annotated tag on HEAD must NOT follow the push even when push.followTags=true in global config.
  git(world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'tag',
    '-a',
    'v0.0.1-unwanted',
    '-m',
    'Do not push tag',
    world.head,
  ]);

  // Now real conditional push lands main == head from disposable room.git without firing checkout hooks or pushing tags.
  const landed = await invoke(liveHost);
  assert.equal(landed.exit, EXIT.passed, JSON.stringify(landed.answer));
  assert.equal(landed.answer.outcome, 'merged');
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), world.head);
  assert.equal(git(bare, ['tag', '--list']), '', 'annotated tags must not be pushed');
  assert.equal(
    existsSync(hookWitness),
    false,
    'checkout pre-push hook must never run during deliver',
  );

  // Linked worktree delivery: commit on a new branch in a linked worktree, push it, deliver via alternates.
  const linked = join(world.world.root, 'linked-wt');
  git(world.work, ['worktree', 'add', '--quiet', '-b', 'feature/from-wt', linked, world.head]);
  writeFileSync(join(linked, 'wt-note.txt'), 'from linked worktree\n');
  git(linked, ['add', '--all']);
  git(linked, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Linked worktree commit',
  ]);
  const wtHead = git(linked, ['rev-parse', 'HEAD']);
  assert.notEqual(wtHead, world.head);
  git(linked, ['push', '--quiet', '--no-verify', bare, `${wtHead}:refs/heads/feature/from-wt`]);
  typedIn(t, linked);
  const wtExit = await run(['deliver'], liveHost);
  const wtAnswer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(wtExit, EXIT.passed, JSON.stringify(wtAnswer));
  assert.equal(wtAnswer.outcome, 'merged');
  assert.equal(wtAnswer.head, wtHead);
  assert.equal(wtAnswer.base, world.head);
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), wtHead);
  typedIn(t, world.work);

  // Real mid-race against bare remote: remote main advances after ls-remote and before push.
  git(world.work, ['checkout', '--quiet', '-b', 'feature/other-race', wtHead]);
  writeFileSync(join(world.work, 'other-race.txt'), 'concurrent landing\n');
  git(world.work, ['add', '--all']);
  git(world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Concurrent landing on main',
  ]);
  const concurrentMainTip = git(world.work, ['rev-parse', 'HEAD']);
  git(world.work, ['checkout', '--quiet', '-b', 'feature/raced', wtHead]);
  writeFileSync(join(world.work, 'raced-change.txt'), 'my change\n');
  git(world.work, ['add', '--all']);
  git(world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Raced branch commit',
  ]);
  const racedHead = git(world.work, ['rev-parse', 'HEAD']);
  git(world.work, [
    'push',
    '--quiet',
    '--no-verify',
    bare,
    `${racedHead}:refs/heads/feature/raced`,
  ]);
  let injectedRace = false;
  let realPushAttempts = 0;
  const racedBridge = (): GitPushRunner => ({
    async run(invocation) {
      const subcommand = invocation.args[invocation.args.indexOf('-C') + 2];
      if (subcommand === 'push') {
        realPushAttempts += 1;
        if (!injectedRace) {
          injectedRace = true;
          git(world.work, [
            'push',
            '--quiet',
            '--no-verify',
            bare,
            `${concurrentMainTip}:refs/heads/main`,
          ]);
        }
      }
      return realLocalBridge().run(invocation);
    },
  });
  const racedResult = await invoke({
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: racedBridge,
  });
  assert.equal(racedResult.exit, EXIT.refused);
  assert.equal(racedResult.answer.refusal, 'stale_base');
  assert.match(racedResult.answer.message, /1\.\s+Bring main into your branch/u);
  assert.match(racedResult.answer.message, /2\.\s+Run "temrax deliver" again\./u);
  assert.doesNotMatch(racedResult.answer.message, /rebase/iu);
  assert.equal(realPushAttempts, 1);
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), concurrentMainTip);
});

test('refusal twins: red tests, dirty tree, untrusted config, governance rules, default branch, bad protocols, auth, protected branch, and unconfirmed push', async (t) => {
  // 1. Red test blocks without pushing.
  const red = await gitHostSetup(t, {
    testFile: "import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n",
  });
  const redRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: red.world.base,
    branchName: red.branch,
    branchTip: red.world.head,
  });
  const redRes = await red.invoke({
    ...red.world.host,
    gitPush: () => redRemote.runner,
  });
  assert.equal(redRes.exit, EXIT.domainBlocked);
  assert.equal(redRes.answer.outcome, 'blocked');
  assert.equal(redRes.answer.reason, 'red_evidence');
  assert.equal(redRemote.pushInvocations.length, 0);

  // Shared clean repo for dirty, untrusted config, bad origins, branch/cwd, protected, auth, unconfirmed, and moved-HEAD twins.
  const baseCase = await gitHostSetup(t);
  const { work } = baseCase.world;

  // 2. Dirty tree blocks without pushing.
  const dirtyFile = join(work, 'untracked.tmp');
  writeFileSync(dirtyFile, 'oops');
  const dirtyRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
  });
  const dirtyRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => dirtyRemote.runner,
  });
  assert.equal(dirtyRes.exit, EXIT.domainBlocked);
  assert.equal(dirtyRes.answer.reason, 'dirty_tree');
  assert.equal(dirtyRemote.pushInvocations.length, 0);
  rmSync(dirtyFile);

  // 3. Untrusted repo .git/config refuses before any network call.
  git(work, ['config', '--local', 'core.sshCommand', 'evil']);
  const poisonedRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => assert.fail('must refuse untrusted config before any network call'),
  });
  assert.equal(poisonedRes.exit, EXIT.refused);
  assert.equal(poisonedRes.answer.refusal, 'checkout_refused');
  assert.match(poisonedRes.answer.message, /core\.sshcommand/u);
  git(work, ['config', '--local', '--unset-all', 'core.sshCommand']);

  // 4. Embedded password and plaintext http:// refuse without network and without echoing credentials.
  const secretOrigin = [
    'https://',
    ['alice-canary', 'secret-canary'].join(':'),
    '@gitlab.example/team/app.git',
  ].join('');
  git(work, ['remote', 'set-url', 'origin', secretOrigin]);
  const secretRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => assert.fail('must refuse credentials in URL before any network call'),
  });
  assert.equal(secretRes.exit, EXIT.refused);
  assert.equal(secretRes.answer.refusal, 'checkout_refused');
  assert.doesNotMatch(JSON.stringify(secretRes.answer), /alice-canary|secret-canary/u);

  git(work, ['remote', 'set-url', 'origin', 'http://gitlab.example/team/app.git']);
  const httpRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => assert.fail('must refuse plaintext http before any network call'),
  });
  assert.equal(httpRes.exit, EXIT.refused);
  assert.equal(httpRes.answer.refusal, 'checkout_refused');
  assert.match(httpRes.answer.message, /HTTPS or SSH only/u);
  git(work, ['remote', 'set-url', 'origin', baseCase.originUrl]);

  // 5. On the default branch refuses before verification or push (local main ahead of remote main).
  git(work, ['checkout', '--quiet', '-b', 'main', baseCase.world.head]);
  const onMainRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: 'main',
    branchTip: baseCase.world.base,
  });
  const onMainRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => onMainRemote.runner,
  });
  assert.equal(onMainRes.exit, EXIT.refused);
  assert.equal(onMainRes.answer.refusal, 'pull_refused');
  assert.equal(onMainRemote.pushInvocations.length, 0);
  git(work, ['checkout', '--quiet', baseCase.branch]);

  // 5b. Detached HEAD and subfolder refuse checkout_refused before any network call.
  git(work, ['checkout', '--quiet', '--detach', 'HEAD']);
  const detachedRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => assert.fail('must refuse detached HEAD before any network call'),
  });
  assert.equal(detachedRes.exit, EXIT.refused);
  assert.equal(detachedRes.answer.refusal, 'checkout_refused');
  git(work, ['checkout', '--quiet', baseCase.branch]);
  const sub = join(work, 'test');
  typedIn(t, sub);
  const subRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => assert.fail('must refuse subfolder before any network call'),
  });
  assert.equal(subRes.exit, EXIT.refused);
  assert.equal(subRes.answer.refusal, 'checkout_refused');
  typedIn(t, work);

  // 6. Governance modes not supported on non-GitHub hosts (required review + adversarial branch downgrade, approvers, observing, teamCheck) refuse delivery_mode.
  const govCase = await gitHostSetup(t, { approvers: ['owner'] });
  const assertDeliveryModeRefused = async (base: string, head: string) => {
    const remote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: base,
      branchName: govCase.branch,
      branchTip: head,
    });
    const res = await govCase.invoke({
      ...govCase.world.host,
      gitPush: () => remote.runner,
    });
    assert.equal(res.exit, EXIT.refused);
    assert.equal(res.answer.refusal, 'delivery_mode');
    assert.equal(remote.pushInvocations.length, 0);
  };
  await assertDeliveryModeRefused(govCase.world.base, govCase.world.head);

  // Adversarial downgrade: branch removes approvers from temrax.config.json, base still enforces it.
  const baseConfig = JSON.parse(
    readFileSync(join(govCase.world.work, 'temrax.config.json'), 'utf8'),
  );
  baseConfig.mergeGovernance.approvers = [];
  writeFileSync(
    join(govCase.world.work, 'temrax.config.json'),
    JSON.stringify(baseConfig, null, 2),
  );
  git(govCase.world.work, ['add', 'temrax.config.json']);
  git(govCase.world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Attempt policy downgrade on branch',
  ]);
  const downgradedHead = git(govCase.world.work, ['rev-parse', 'HEAD']);
  await assertDeliveryModeRefused(govCase.world.base, downgradedHead);

  const govVariants: readonly ConfigOptions[] = [
    {
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'observing' } } },
    },
    {
      required: [{ role: 'review', paths: ['test/'] }],
      approvers: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    {
      version: 10,
      required: [],
      approvers: teamProject.mergeGovernance.approvers,
      gateEffect: 'required',
      extra: {
        evidence: { verify: { effectLevel: 'required' } },
        operation: teamProject.operation,
        delivery: teamProject.delivery,
      },
    },
    {
      version: 10,
      required: [],
      approvers: [],
      gateEffect: 'required',
      extra: {
        evidence: { verify: { effectLevel: 'required' } },
        teamCheck: 'workflow-pr',
      },
    },
  ];
  for (const [index, cfg] of govVariants.entries()) {
    writeFileSync(join(govCase.world.work, 'temrax.config.json'), projectText(cfg));
    git(govCase.world.work, ['add', 'temrax.config.json']);
    git(govCase.world.work, ['commit', '--quiet', '-m', `gov base ${index}`]);
    const govBase = git(govCase.world.work, ['rev-parse', 'HEAD']);
    writeFileSync(join(govCase.world.work, 'src/a.ts'), `export const a = ${index + 10};\n`);
    git(govCase.world.work, ['add', 'src/a.ts']);
    git(govCase.world.work, ['commit', '--quiet', '-m', `gov head ${index}`]);
    const govHead = git(govCase.world.work, ['rev-parse', 'HEAD']);
    await assertDeliveryModeRefused(govBase, govHead);
  }

  // 7. Protected branch, auth error, and unconfirmed post-push ls-remote each map cleanly without retry or secret echo.
  typedIn(t, work);
  const protectedRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
    pushOutcome: () => ({
      exit: 1,
      stdout: '',
      stderr:
        'remote: GitLab: You are not allowed to push code to protected branches on this project (CANARY-SECRET-42).\n',
    }),
  });
  const protRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => protectedRemote.runner,
  });
  assert.equal(protRes.exit, EXIT.refused);
  assert.equal(protRes.answer.refusal, 'branch_protected');
  assert.equal(
    protRes.answer.message,
    branchProtectedMessage('main', 'gitlab.example', baseCase.world.head),
  );
  assert.doesNotMatch(JSON.stringify(protRes.answer), /CANARY-SECRET-42/u);
  assert.equal(protectedRemote.pushInvocations.length, 1);

  const authRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
    lsRemoteOutcome: () => ({
      exit: 128,
      stdout: '',
      stderr:
        'fatal: Cannot prompt because user interactivity has been disabled (CANARY-AUTH-99).\n',
    }),
  });
  const authRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => authRemote.runner,
  });
  assert.equal(authRes.exit, EXIT.refused);
  assert.equal(authRes.answer.refusal, 'auth_required');
  assert.doesNotMatch(JSON.stringify(authRes.answer), /CANARY-AUTH-99/u);

  const certificateRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
    pushOutcome: () => ({
      exit: 128,
      stdout: '',
      stderr: `fatal: unable to access '${['https:', '//user', ':CANARY', '@'].join('')}other.example/': SSL certificate problem: self signed certificate`,
    }),
  });
  const failedPush = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => certificateRemote.runner,
  });
  assert.equal(failedPush.answer.refusal, 'push_failed');
  assert.ok(
    failedPush.answer.message.includes(
      'git config --global http."https://gitlab.example/".sslCAInfo <file>',
    ),
  );
  assert.doesNotMatch(JSON.stringify(failedPush.answer), /CANARY|other\.example/u);
  assert.equal(certificateRemote.pushInvocations.length, 1);

  // Credential helper TLS stderr followed by Git sign-in failure stays auth_required on push too.
  const helperAuthRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
    pushOutcome: () => ({
      exit: 128,
      stdout: '',
      stderr:
        "urllib3.exceptions.SSLError: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\nfatal: could not read Username for 'https://gitlab.example': terminal prompts disabled\n",
    }),
  });
  const helperAuthPush = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => helperAuthRemote.runner,
  });
  assert.equal(helperAuthPush.exit, EXIT.refused);
  assert.equal(helperAuthPush.answer.refusal, 'auth_required');
  assert.doesNotMatch(helperAuthPush.answer.message, /sslCAInfo|certificate/iu);
  assert.equal(helperAuthRemote.pushInvocations.length, 1);

  for (const badConfirm of [
    { exit: 0, stdout: `${baseCase.world.base}\trefs/heads/main\n`, stderr: '' },
    { exit: 0, stdout: `${baseCase.world.head}\trefs/heads/sub/main\n`, stderr: '' },
    { exit: 128, stdout: '', stderr: 'fatal: network dropped' },
  ]) {
    const unconfirmedRemote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: baseCase.world.base,
      branchName: baseCase.branch,
      branchTip: baseCase.world.head,
      pushOutcome: () => ({ exit: 0, stdout: ' \thead:refs/heads/main\t1..2\n', stderr: '' }),
      confirmOutcome: () => badConfirm,
    });
    const unconfRes = await baseCase.invoke({
      ...baseCase.world.host,
      gitPush: () => unconfirmedRemote.runner,
    });
    assert.equal(unconfRes.exit, EXIT.refused);
    assert.equal(unconfRes.answer.refusal, 'update_unconfirmed');
    assert.equal(unconfirmedRemote.pushInvocations.length, 1);
  }

  // 5c. HEAD movement after remote inspection refuses head_changed with zero push calls.
  let headMoved = false;
  const movedHeadRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: baseCase.world.base,
    branchName: baseCase.branch,
    branchTip: baseCase.world.head,
    lsRemoteOutcome: () => {
      if (!headMoved) {
        headMoved = true;
        git(work, [
          '-c',
          'user.name=Example Author',
          '-c',
          'user.email=author@example.invalid',
          'commit',
          '--allow-empty',
          '--quiet',
          '-m',
          'Moved HEAD after ls-remote',
        ]);
      }
      return {
        exit: 0,
        stdout: `ref: refs/heads/main\tHEAD\n${baseCase.world.base}\tHEAD\n${baseCase.world.head}\trefs/heads/${baseCase.branch}\n`,
        stderr: '',
      };
    },
  });
  const movedHeadRes = await baseCase.invoke({
    ...baseCase.world.host,
    gitPush: () => movedHeadRemote.runner,
  });
  assert.equal(movedHeadRes.exit, EXIT.refused);
  assert.equal(movedHeadRes.answer.refusal, 'head_changed');
  assert.equal(movedHeadRemote.pushInvocations.length, 0);

  // 5d. Concurrent push race whose server rejection text carries a ref-update / lock race signal
  // not listed in STALE_BASE_FAILURE (e.g. GitLab Gitaly / server lock race) reports stale_base
  // with exact fetch+merge+push commands once read-only ls-remote proves main moved to another commit.
  const racedHead = git(work, ['rev-parse', 'HEAD']);
  const otherTip = '9'.repeat(40);
  for (const [label, pushStderr] of [
    [
      'generic ref update failure',
      '!\thead:refs/heads/main\t[remote rejected] (failed to update ref)\n',
    ],
    ['server lock failure', '!\thead:refs/heads/main\t[remote rejected] (failed to lock)\n'],
  ] as const) {
    const racedState = {
      defaultBranch: 'main',
      targetTip: baseCase.world.base,
      branchName: baseCase.branch,
      branchTip: racedHead,
      pushOutcome: () => {
        // Another person's delivery won main while our push was in flight.
        racedState.targetTip = otherTip;
        return { exit: 1, stdout: pushStderr, stderr: 'error: failed to push some refs\n' };
      },
    };
    const racedRemote = makeFakeRemote(racedState);
    const racedRes = await baseCase.invoke({
      ...baseCase.world.host,
      gitPush: () => racedRemote.runner,
    });
    assert.equal(racedRes.exit, EXIT.refused, label);
    assert.equal(racedRes.answer.refusal, 'stale_base', label);
    assert.match(
      racedRes.answer.message,
      /The default branch main moved on gitlab\.example\./u,
      label,
    );
    assert.match(racedRes.answer.message, /"git fetch origin", "git merge origin\/main"/u, label);
    assert.match(racedRes.answer.message, /Run "temrax deliver" again\./u, label);
    assert.equal(racedRemote.pushInvocations.length, 1, label);
  }

  // Protection and write-rights refusals must never be relabelled stale_base even when main moved.
  for (const [label, pushStderr, expectedRefusal] of [
    ['explicit branch protection', 'remote: protected branch\n', 'branch_protected'],
    [
      'protected force-push refusal',
      'remote: GitLab: You are not allowed to force push code to a protected branch\n',
      'branch_protected',
    ],
    [
      'project push rights refusal',
      'remote: You are not allowed to push to this project.\n',
      'branch_protected',
    ],
    [
      'unclassified write access refusal',
      'remote: Write access to repository not granted.\n',
      'push_failed',
    ],
  ] as const) {
    const deniedState = {
      defaultBranch: 'main',
      targetTip: baseCase.world.base,
      branchName: baseCase.branch,
      branchTip: racedHead,
      pushOutcome: () => {
        deniedState.targetTip = otherTip;
        return { exit: 1, stdout: '', stderr: pushStderr };
      },
    };
    const deniedRemote = makeFakeRemote(deniedState);
    const deniedRes = await baseCase.invoke({
      ...baseCase.world.host,
      gitPush: () => deniedRemote.runner,
    });
    assert.equal(deniedRes.exit, EXIT.refused, label);
    assert.equal(deniedRes.answer.refusal, expectedRefusal, label);
    assert.equal(deniedRemote.pushInvocations.length, 1, label);
  }

  // Refusal twins for 5d: never turn a failure into stale_base unless ls-remote proves main moved
  // to a different commit (neither unchanged base, nor our own head, nor unreachable ls-remote).
  for (const [label, confirmOutcome] of [
    [
      'main unchanged at base',
      () => ({
        exit: 0,
        stdout: `ref: refs/heads/main\tHEAD\n${baseCase.world.base}\tHEAD\n${baseCase.world.base}\trefs/heads/main\n`,
        stderr: '',
      }),
    ],
    [
      'main already at our head (post-commit drop)',
      () => ({
        exit: 0,
        stdout: `ref: refs/heads/main\tHEAD\n${racedHead}\tHEAD\n${racedHead}\trefs/heads/main\n`,
        stderr: '',
      }),
    ],
    [
      'follow-up ls-remote failed',
      () => ({ exit: 128, stdout: '', stderr: 'fatal: unable to reach remote\n' }),
    ],
  ] as const) {
    const failedRemote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: baseCase.world.base,
      branchName: baseCase.branch,
      branchTip: racedHead,
      pushOutcome: () => ({
        exit: 1,
        stdout: '!\thead:refs/heads/main\t[remote rejected] (failed to update ref)\n',
        stderr: 'error: failed to push some refs\n',
      }),
      confirmOutcome,
    });
    const failedRes = await baseCase.invoke({
      ...baseCase.world.host,
      gitPush: () => failedRemote.runner,
    });
    assert.equal(failedRes.exit, EXIT.refused, label);
    assert.equal(failedRes.answer.refusal, 'push_failed', label);
    assert.equal(failedRemote.pushInvocations.length, 1, label);
  }
});

test('V1.239 (3): deliver with a local bare or unsupported origin says this target is not supported in this version and nothing was changed', async (t) => {
  const { root, host, lines } = makeHost(t);
  const bare = join(root, 'secret-upstream-bare.git');
  const work = join(root, 'checkout');
  let currentCwd = work;
  t.mock.method(process, 'cwd', () => currentCwd);
  mkdirSync(bare, { recursive: true });
  git(bare, ['init', '--bare', '--quiet', '--initial-branch', 'main']);

  const commitFiles = (
    folder: string,
    files: Readonly<Record<string, string>>,
    message = 'init',
  ) => {
    for (const [rel, content] of Object.entries(files)) {
      const file = join(folder, ...rel.split('/'));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    git(folder, ['add', '.']);
    git(folder, ['commit', '--quiet', '--message', message]);
  };

  // Seed upstream bare main, clone locally, run `temrax init`, push main, and branch with a change.
  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  git(seed, ['init', '--quiet', '--initial-branch', 'main']);
  commitFiles(seed, {
    'package.json': JSON.stringify({
      name: 'local-bare-sample',
      scripts: { test: 'node --test "test/**/*.test.js"' },
    }),
    'test/a.test.js': 'import test from "node:test"; test("ok", () => {});\n',
  });
  git(seed, ['remote', 'add', 'origin', bare]);
  git(seed, ['push', '--quiet', 'origin', 'main']);

  git(root, ['clone', '--quiet', bare, work]);
  git(work, ['config', 'user.name', 'Test User']);
  git(work, ['config', 'user.email', 'test@example.invalid']);

  currentCwd = work;

  const initExit = await run(['init'], host);
  assert.equal(initExit, EXIT.passed, lines.at(-1));
  const initAnswer = JSON.parse(lines.at(-1)!);
  assert.match(initAnswer.note, /Single-user deliver requires an HTTPS or SSH origin/u);

  git(work, ['add', '.']);
  git(work, ['commit', '--quiet', '--message', 'Setup temrax']);
  git(work, ['push', '--quiet', 'origin', 'main']);
  const bareMainBefore = git(bare, ['rev-parse', 'refs/heads/main']).trim();

  git(work, ['switch', '--quiet', '--create', 'topic']);
  commitFiles(
    work,
    { 'test/b.test.js': 'import test from "node:test"; test("b", () => {});\n' },
    'Add second test',
  );
  git(work, ['push', '--quiet', 'origin', 'topic']);
  const bareTopicBefore = git(bare, ['rev-parse', 'refs/heads/topic']).trim();

  const targets = [
    ['absolute path', bare],
    ['relative path', '../secret-upstream-bare.git'],
    ['plain relative path', 'secret-upstream-bare.git'],
    ['Windows drive path', 'C:\\secret-upstream-bare\\repo.git'],
    ['file URL', pathToFileURL(bare).href],
    ['plaintext http URL', 'http://acme-host/org/secret-upstream-bare.git'],
  ] as const;

  for (const [label, remoteUrl] of targets) {
    git(work, ['remote', 'set-url', 'origin', remoteUrl]);
    const deliverExit = await run(['deliver'], host);
    assert.equal(deliverExit, EXIT.refused, label);
    const answer = JSON.parse(lines.at(-1)!);
    assert.equal(answer.command, 'deliver', label);
    assert.equal(answer.refusal, 'checkout_refused', label);
    assert.match(answer.message, /not supported in this version/u, label);
    assert.match(answer.message, /HTTPS or SSH only/u, label);
    assert.match(answer.message, /Nothing was changed\./u, label);
    assert.ok(!answer.message.includes('secret-upstream-bare'), label);
    assert.ok(!answer.message.includes(root), label);
    assert.equal(git(bare, ['rev-parse', 'refs/heads/main']).trim(), bareMainBefore, label);
    assert.equal(git(bare, ['rev-parse', 'refs/heads/topic']).trim(), bareTopicBefore, label);
  }

  // Priority twin 1: untrusted local Git configuration still refuses with gitSettings even with a local bare origin.
  git(work, ['remote', 'set-url', 'origin', bare]);
  git(work, ['config', '--local', 'core.sshCommand', 'false']);
  await assert.rejects(
    deliver([], host),
    (error: unknown) =>
      ((error as { code?: string }).code === 'checkout_refused' &&
        /core\.sshcommand/iu.test((error as Error).message)) ||
      (error as { code?: string }).code === 'missing_gh',
  );
  await assert.rejects(project(host, work, gitPath()), {
    code: 'checkout_refused',
    message: /core\.sshcommand/iu,
  });
  git(work, ['config', '--local', '--unset-all', 'core.sshCommand']);

  // Priority twin 2: running from a subfolder does not trigger the local-origin refusal.
  const sub = join(work, 'test');
  currentCwd = sub;
  await assert.rejects(
    deliver([], host),
    (error: unknown) =>
      ((error as { code?: string }).code === 'checkout_refused' &&
        /subfolder/u.test((error as Error).message)) ||
      (error as { code?: string }).code === 'missing_gh',
  );
  await assert.rejects(project(host, sub, gitPath()), {
    code: 'checkout_refused',
    message: /subfolder/u,
  });
  currentCwd = work;

  // Counterpart twin: remote SCP-style non-GitHub origin takes the git-host delivery branch (not local-origin refusal).
  git(work, ['remote', 'set-url', 'origin', 'git@acme-host:org/repo.git']);
  let remoteQueries = 0;
  const scpHost = {
    ...host,
    gitPush: () => ({
      run: async ({ args }: { readonly args: readonly string[] }) => {
        remoteQueries += 1;
        if (args.includes('ls-remote') && args.includes('--symref')) {
          return {
            exit: 0,
            stdout: `ref: refs/heads/main\tHEAD\n${bareMainBefore}\tHEAD\n`,
            stderr: '',
          };
        }
        if (args.includes('ls-remote')) {
          return {
            exit: 0,
            stdout: `${bareMainBefore}\trefs/heads/main\n`,
            stderr: '',
          };
        }
        assert.fail(`unexpected gitPush args: ${args.join(' ')}`);
      },
    }),
  };
  const scpExit = await run(['deliver'], scpHost);
  assert.equal(scpExit, EXIT.refused);
  const scpAnswer = JSON.parse(lines.at(-1)!);
  assert.equal(scpAnswer.refusal, 'branch_unpushed');
  assert.ok(remoteQueries > 0);
  assert.match(scpAnswer.message, /git push -u origin topic/u);
  assert.doesNotMatch(scpAnswer.message, /not supported in this version/u);
  assert.ok(!scpAnswer.message.includes('acme-host'));
  await assert.rejects(project(host, work, gitPath()), {
    code: 'checkout_refused',
    message: /not a GitHub repository.*temrax verify run/u,
  });
});

test('the owner can keep a verified Git branch without a push', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    extraConfig: { schemaVersion: 11, operation: { merge: 'owner' } },
  });
  const remote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head,
  });
  const { exit, answer } = await invoke({ ...world.host, gitPush: () => remote.runner });
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'verified');
  assert.deepEqual([answer.target, answer.base, answer.head], ['main', world.base, world.head]);
  assert.match(answer.hint, /operation\.merge/u);
  assert.equal(answer.next.merge, null);
  assert.equal(remote.pushInvocations.length, 0);
  assert.equal(git(world.work, ['for-each-ref', 'refs/temrax/decisions']), '');
});
