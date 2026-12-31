import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { typedIn } from './support/typed-in.ts';
import { holding } from './support/test-command.ts';

test('one clean checkout supplies the exact update, without any pasted input', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.command, 'deliver');
  assert.equal(line.outcome, 'merged');
  for (const name of ['stage', 'hint', 'failures']) assert.ok(!Object.hasOwn(line, name), name);
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  // The expected pair comes from the two independently committed fixture trees.
  assert.deepEqual(
    service.advances().map((x) => [x.variables.ref, x.variables.base, x.variables.head]),
    [['refs/heads/main', world.base, world.head]],
  );
});

test('a project with its own test command is set up, verified and merged', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command');
  // Its base switches the collection off.
  accountHome(t, world.host.home);
  let collections = 0;
  const background = () => collections++;
  const exit = await deliverProject({ ...hostFor([row]), background }, target);
  assert.equal(collections, 0);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
  // The unchanged head keeps its result: each of the two commands has run once.
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n');
  assert.equal(starts().length, 2);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).green, line.green);
  assert.equal(starts().length, 2);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
});

test('a delivery names every refused setting, however many there are, and starts nothing', async (t) => {
  const { world, service, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  const acting = ['proxy', 'receivepack', 'serveroption', 'uploadpack', 'vcs'];
  // Of three points of the list: what a branch may not say, a name like a path, what a remote may not.
  const keys = [
    ...['branch.two.mergeoptions', 'remote.a/b.url'],
    ...['one', 'two'].flatMap((remote) => acting.map((name) => `remote.${remote}.${name}`)),
  ];
  for (const key of keys) git(world.work, ['config', key, 'x']);
  const message = cures.gitSettings(keys);
  for (const key of keys) assert.ok(message.includes(JSON.stringify(key)), key);
  const host = hostFor([row]);
  const idle = { ...host, execution: () => assert.fail('unexpected execution') };
  assert.equal(await run(['deliver'], idle), EXIT.refused);
  assert.deepEqual([world.last().refusal, world.last().message], ['checkout_refused', message]);
  assert.deepEqual(service.advances(), []);
  // One less, and the hint names the others. Without them the same checkout is delivered.
  git(world.work, ['config', '--unset', keys[0]!]);
  assert.equal(await run(['deliver'], idle), EXIT.refused);
  assert.equal(world.last().message, cures.gitSettings(keys.slice(1)));
  for (const key of keys.slice(1)) git(world.work, ['config', '--unset', key]);
  assert.equal(await run(['deliver'], host), EXIT.passed, JSON.stringify(world.last()));
  assert.equal(service.advances().length, 1);
});

test('ambiguous, foreign, draft or stale pulls stop before executing the project', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  assert.equal(await run(['deliver', '--green', '0'.repeat(64)], world.host), EXIT.refused);
  for (const [rows, message] of [
    [[], /No open pull request found for branch feature\/first to main/u],
    [[row, row], /Found 2 open pull requests for branch feature\/first/u],
    [[{ ...row, draft: true }], /is still a draft\. Mark it ready for review/u],
    [[{ ...row, source: 'another/fork' }], /make exactly one .* ready/u],
    [[{ ...row, head: world.base }], /another commit/u],
    [[{ ...row, branch: 'other' }], /make exactly one .* ready/u],
    [[{ ...row, ref: 'other' }], /targets other, not the default branch main/u],
  ] as const) {
    await assert.rejects(
      deliverProject(
        { ...hostFor(rows), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      {
        code: 'pull_refused',
        message,
      },
    );
  }
  // A branch without a commit of its own has nothing to deliver.
  const empty = { ...target, head: world.base };
  git(world.work, ['reset', '--hard', world.base]);
  try {
    await assert.rejects(deliverProject(hostFor([{ ...row, head: world.base }]), empty), {
      code: 'pull_refused',
      message: /make exactly one .* ready/u,
    });
  } finally {
    git(world.work, ['reset', '--hard', target.head]);
  }
  // Only a pull request that fits in everything else is said to show another commit.
  const other = { ...row, head: world.base };
  for (const [changed, text] of [
    [other, /shows another commit .* Push your commit\. .* wait a few seconds/u],
    [{ ...other, draft: true }, /is still a draft\. Mark it ready for review/u],
  ] as const)
    await assert.rejects(deliverProject(hostFor([changed]), target), {
      code: 'pull_refused',
      message: text,
    });
  assert.deepEqual(service.advances(), []);
  git(world.work, ['config', '--add', 'remote.origin.url', 'git@github.com:example-org/one.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, ['config', '--replace-all', 'remote.origin.url', 'https://github.com/../one']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, [
    'config',
    '--replace-all',
    'remote.origin.url',
    'git@github.com:' + NAME + '.git',
  ]);
  assert.equal((await project(world.host, world.work, gitPath())).name, NAME);
  // A setting that can start a program is named, so the user knows what to remove.
  git(world.work, ['config', 'core.sshCommand', 'example-ssh']);
  await assert.rejects(project(world.host, world.work, gitPath()), {
    code: 'checkout_refused',
    message: cures.gitSettings(['core.sshcommand']),
  });
  git(world.work, ['config', '--unset', 'core.sshCommand']);
  // A sign-in in such a key reaches nobody, neither here nor from a run.
  const signIn = ['name-mark', 'word-mark'];
  const canary = signIn.join(':');
  const key = `url.https://${canary}@example.invalid/.insteadOf`;
  git(world.work, ['config', key, 'https://example.invalid/']);
  const shown = cures.gitSettings(['url.https://***@example.invalid/.insteadof']);
  await assert.rejects(project(world.host, world.work, gitPath()), { message: shown });
  const verify = ['verify', 'run', '--repository', world.work, '--base', world.base];
  assert.equal(await run([...verify, '--git', gitPath()], world.host), EXIT.refused);
  const { lines, output } = world.world;
  assert.deepEqual(
    [world.last().refusal, world.last().message],
    ['unsafe_git_configuration', shown],
  );
  for (const part of signIn) {
    assert.ok(!JSON.stringify([lines, output]).includes(part), part);
    assert.deepEqual(holding(world.world.home, part), [], part);
  }
  git(world.work, ['config', '--unset', key]);
  const untrusted = join(world.work, 'candidate-tool');
  writeFileSync(untrusted, 'untrusted');
  await assert.rejects(project(world.host, world.work, untrusted), { code: 'checkout_refused' });
});

test('V1.119 item 5: deliver checkout_refused gives a specific sentence and command for each cause', async (t) => {
  const { world } = await setup(t, 'counted');
  const expectMsg = async (root: string, gh: string, pattern: RegExp) => {
    await assert.rejects(project(world.host, root, gh), (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'checkout_refused');
      assert.match((error as Error).message, pattern);
      return true;
    });
  };

  // 1. Tool inside checkout
  const insideTool = join(world.work, 'tool-inside');
  writeFileSync(insideTool, 'x');
  await expectMsg(world.work, insideTool, /outside the repository checkout.*temrax deliver/u);

  // 2. Folder outside any Git repository
  const nonGit = join(world.world.root, 'not-a-repo');
  mkdirSync(nonGit, { recursive: true });
  await expectMsg(nonGit, gitPath(), /not a Git repository.*temrax deliver/u);

  // 3. Subfolder inside Git repository
  const sub = join(world.work, 'sub');
  mkdirSync(sub, { recursive: true });
  await expectMsg(sub, gitPath(), /root folder.*not a subfolder/u);

  // 4. Untrusted Git setting in .git/config names the key (never falsely blames origin) and takes
  // precedence even when another refusal condition (detached HEAD) is present simultaneously.
  git(world.work, ['checkout', '--detach', 'HEAD']);
  git(world.work, ['config', '--local', 'core.sshCommand', 'example-ssh']);
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.equal(msg, cures.gitSettings(['core.sshcommand']));
    assert.doesNotMatch(msg, /valid GitHub repository|detached HEAD/u);
    return true;
  });
  git(world.work, ['config', '--local', '--unset', 'core.sshCommand']);
  git(world.work, ['checkout', '-']);

  // 4a. Poisoned user/system Git config is ignored by checked Git calls (succeeds cleanly).
  const poisonedCfg = join(world.world.root, 'poisoned.gitconfig');
  writeFileSync(poisonedCfg, '[url "https://evil.invalid/"]\n\tinsteadOf = git@github.com:\n');
  const poisonedHost: Host = {
    ...world.host,
    environment: { ...world.host.environment, GIT_CONFIG_GLOBAL: poisonedCfg },
  };
  assert.equal((await project(poisonedHost, world.work, gitPath())).name, NAME);

  // 4b. A second remote (e.g. upstream in a fork) refuses nothing
  git(world.work, ['remote', 'add', 'upstream', 'https://github.com/example-org/upstream.git']);
  const withUpstream = await project(world.host, world.work, gitPath());
  assert.equal(withUpstream.name, NAME);
  git(world.work, ['remote', 'remove', 'upstream']);

  // 5. Detached HEAD (both in the checkout and in a linked detached worktree, as the Codex app creates)
  git(world.work, ['checkout', '--detach', 'HEAD']);
  await expectMsg(
    world.work,
    gitPath(),
    /not on a branch \(detached HEAD\).*git switch -c <name>.*without losing your work/u,
  );
  git(world.work, ['checkout', '-']);

  const detachedWt = join(world.world.root, 'detached-worktree');
  const expectedHead = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['worktree', 'add', '--detach', detachedWt, expectedHead]);
  try {
    await expectMsg(
      detachedWt,
      gitPath(),
      /not on a branch \(detached HEAD\).*git switch -c <name>.*without losing your work/u,
    );
    git(detachedWt, ['switch', '-c', 'feat/from-detached']);
    assert.equal(git(detachedWt, ['rev-parse', 'HEAD']).trim(), expectedHead);
    const recovered = await project(world.host, detachedWt, gitPath());
    assert.equal(recovered.branch, 'feat/from-detached');
    assert.equal(recovered.head, expectedHead);
  } finally {
    git(world.work, ['worktree', 'remove', '--force', detachedWt]);
  }

  // 6. Multiple URLs on origin
  git(world.work, [
    'config',
    '--add',
    'remote.origin.url',
    'https://github.com/example-org/other.git',
  ]);
  await expectMsg(world.work, gitPath(), /multiple URLs.*temrax verify run/u);
  git(world.work, [
    'config',
    '--replace-all',
    'remote.origin.url',
    'git@github.com:' + NAME + '.git',
  ]);

  // 7. Non-GitHub origin on another host names only the server (must not echo credentials or paths)
  const originCreds = ['origin-user', 'origin-pass'];
  const originAuth = originCreds.join(':');
  git(world.work, [
    'remote',
    'set-url',
    'origin',
    `https://${originAuth}@gitlab.example.com/org/repo.git`,
  ]);
  const originLinesStart = world.world.lines.length;
  const originStdoutStart = world.world.output.stdout.length;
  const originStderrStart = world.world.output.stderr.length;
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.equal(
      msg,
      'Temrax works with repositories on github.com. This one is on gitlab.example.com.',
    );
    const rawParts = [
      msg,
      ...world.world.lines.slice(originLinesStart),
      world.world.output.stdout.slice(originStdoutStart),
      world.world.output.stderr.slice(originStderrStart),
    ];
    const serialized = JSON.stringify(rawParts);
    for (const text of [...rawParts, serialized]) {
      assert.doesNotMatch(text, /origin-user|origin-pass|\/org\/repo/u);
      assert.equal(text.includes(world.work), false);
    }
    return true;
  });

  // 7b. Non-GitHub origin without a dotted host falls back to the generic sentence without echoing URL, host, or path
  git(world.work, ['remote', 'set-url', 'origin', 'git@acme-host:org/repo.git']);
  const acmeLinesStart = world.world.lines.length;
  const acmeStdoutStart = world.world.output.stdout.length;
  const acmeStderrStart = world.world.output.stderr.length;
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.match(msg, /not a GitHub repository.*temrax verify run/u);
    const rawParts = [
      msg,
      ...world.world.lines.slice(acmeLinesStart),
      world.world.output.stdout.slice(acmeStdoutStart),
      world.world.output.stderr.slice(acmeStderrStart),
    ];
    const serialized = JSON.stringify(rawParts);
    for (const text of [...rawParts, serialized]) {
      assert.doesNotMatch(text, /acme-host|org\/repo/u);
      assert.equal(text.includes(world.work), false);
    }
    return true;
  });

  // 8. Missing origin remote
  git(world.work, ['remote', 'remove', 'origin']);
  await expectMsg(world.work, gitPath(), /no "origin" remote.*git remote add origin/u);

  // 9. Fallback general true sentence when GitHub origin URL is malformed (passes all specific checks)
  git(world.work, ['remote', 'add', 'origin', 'https://github.com/only-owner']);
  await expectMsg(
    world.work,
    gitPath(),
    /Deliver from the root of a Git checkout on a branch whose "origin" remote names one GitHub repository/u,
  );
});

test('project names another Git host without echoing credentials or paths', async (t) => {
  const { world } = await setup(t);
  const cred = ['secret-user', 'secret-pass'].join(':');
  git(world.work, [
    'remote',
    'set-url',
    'origin',
    `https://${cred}@gitlab.example.com/org/repo.git`,
  ]);
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.equal(
      msg,
      'Temrax works with repositories on github.com. This one is on gitlab.example.com.',
    );
    assert.doesNotMatch(msg, /secret-user|secret-pass|\/org\/repo/u);
    assert.equal(msg.includes(world.work), false);
    return true;
  });

  git(world.work, ['remote', 'set-url', 'origin', 'git@acme-host:org/repo.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.doesNotMatch(msg, /acme-host|org\/repo/u);
    assert.equal(msg.includes(world.work), false);
    return true;
  });
});
