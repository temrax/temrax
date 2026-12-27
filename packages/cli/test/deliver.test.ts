import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject, project } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { accountHome } from './support/account-home.ts';
import { setup, greenDigests } from './support/delivery.ts';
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

test('repeating delivery checks the final state of both command caches', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'cached-command');
  const deliver = () => deliverProject(hostFor([row]), target);
  const starts = () => readFileSync(join(world.world.root, 'observed'), 'utf8').trim().split('\n');
  const shared = join(world.work, 'target/shared');
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  const green = world.last().green;
  const first = starts();
  assert.equal(first.length, 2);
  const [a, b] = first.map((line) => line.split(' ')[0]!);
  assert.deepEqual([a, b].sort(), ['slow.json', 'unit.json']);
  assert.deepEqual(first, [a + ' saw empty', b + ' saw ' + a]);
  assert.equal(readFileSync(shared, 'utf8'), b);
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.deepEqual(starts(), first);
  assert.equal(world.last().green, green);
  assert.deepEqual(greenDigests(world.world.home), [green]);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
  const advances = service.advances().length;
  const count = starts().length;
  writeFileSync(join(world.work, 'build/bad'), 'stop');
  assert.equal(await deliver(), EXIT.domainBlocked);
  assert.ok(starts().length > count);
  assert.equal(world.last().outcome, 'blocked');
  assert.equal(service.advances().length, advances);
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
  await assert.rejects(deliverProject(hostFor([{ ...row, head: world.base }]), empty), {
    code: 'pull_refused',
    message: /make exactly one .* ready/u,
  });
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

test('delivery keeps the original result for identical trees and a test-neutral advance', async (t) => {
  const { world, hostFor, row, service, onRead, listings } = await setup(t, 'counted');
  const { work } = world;
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const evidenceRoot = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const evidence = (key: string) => join(evidenceRoot, key.slice(0, 2), key);
  const greens = () => greenDigests(world.world.home);
  const deliver = async (blockedAt?: number) => {
    const host = hostFor([row]);
    const target = await project(host, work, gitPath());
    const exit = await deliverProject(host, target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    if (blockedAt !== undefined) {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.ok(line.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
      assert.equal(service.advances().length, blockedAt);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
    }
    assert.equal(line.head, row.head);
    assert.equal(line.base, row.base);
    assert.equal(line.tree, git(work, ['merge-tree', '--write-tree', row.base, row.head]));
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
    return line.green;
  };
  const digest = await deliver();
  const initial = starts();
  assert.equal(listings(), 1);
  assert.equal(initial, 'S');
  assert.equal(await deliver(), digest);
  git(work, ['commit', '--allow-empty', '-qm', 'No content change']);
  row.head = git(work, ['rev-parse', 'HEAD']);
  const prior = service.advances().length;
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), 'S');
  assert.deepEqual(
    service
      .advances()
      .slice(prior)
      .map(({ variables }) => [variables.base, variables.head]),
    [[row.base, row.head]],
  );
  row.base = git(work, [
    'commit-tree',
    git(work, ['rev-parse', row.base + '^{tree}']),
    '-p',
    row.base,
    '-m',
    'Base metadata only',
  ]);
  assert.equal(await deliver(), digest);
  row.base = world.commitOn(
    row.base,
    { 'docs/other.md': 'Independent note.\n' },
    'Independent documentation',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  assert.notEqual(
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
    git(work, ['rev-parse', row.head + '^{tree}']),
  );
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), initial);
  const { head: landed, base } = service.advances().at(-1)!.variables;
  assert.equal(base, row.base);
  assert.equal(git(work, ['show', '-s', '--format=%P', landed!]), row.base + ' ' + row.head);
  assert.equal(
    git(work, ['rev-parse', landed + '^{tree}']),
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
  );

  const branchBase = row.base;
  const advances = service.advances().length;
  row.base = world.commitOn(world.base, { 'src/a.ts': 'export const a = 99;\n' }, 'Move the base');
  git(work, ['checkout', '--quiet', row.branch]);
  const conflictHost = hostFor([row]);
  const conflictExit = await deliverProject(
    conflictHost,
    await project(conflictHost, work, gitPath()),
  );
  const conflictAnswer = world.last();
  assert.equal(conflictExit, EXIT.domainBlocked, JSON.stringify(conflictAnswer));
  assert.equal(conflictAnswer.merge.refused, 'merge_conflict');
  assert.equal(conflictAnswer.judgements, 0);
  assert.equal(service.advances().length, advances);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

  row.base = world.commitOn(
    world.base,
    { 'src/other.ts': 'export const a = 99;\n' },
    'Move the base',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  const staleHost = hostFor([row]);
  await assert.rejects(deliverProject(staleHost, await project(staleHost, work, gitPath())), {
    code: 'base_changed',
    message: /behind main .*git fetch origin", then "git merge origin\/main"/u,
  });
  assert.equal(service.advances().length, advances);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  row.base = branchBase;

  const late = join(work, 'after-lookup');
  onRead(() => writeFileSync(late, 'untracked'));
  const racing = hostFor([row]);
  await assert.rejects(deliverProject(racing, await project(racing, work, gitPath())), {
    code: 'dirty_tree',
    message: `The checkout changed after verification. ${cures.untracked(['after-lookup'])}`,
  });
  assert.equal(service.advances().length, advances);
  rmSync(late);

  // A supporting record can disappear after discovery, before the fresh platform read.
  assert.deepEqual(greens(), [digest]);
  const green = JSON.parse(readFileSync(evidence(digest), 'utf8'));
  assert.equal(green.binding.head, world.head);
  assert.notEqual(green.binding.head, row.head);
  const receipt = evidence(green.steps[0].record);
  let removed = false;
  onRead(() => {
    if (!removed) {
      rmSync(receipt);
      removed = true;
    }
  });
  const before = service.advances().length;
  accountHome(t, world.host.home);
  let collections = 0;
  const host = { ...hostFor([row]), background: () => collections++ };
  const exit = await deliverProject(host, await project(host, work, gitPath()));
  assert.equal(removed, true);
  // The gate decided, and its decision blocks. That is worth a collection, too.
  assert.equal(collections, 1);
  const blocked = world.last();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(blocked));
  assert.equal(blocked.green, digest);
  assert.ok(
    blocked.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
    JSON.stringify(blocked),
  );
  assert.equal(service.advances().length, before);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

  // A missing receipt before discovery requires fresh work, even for the same tree.
  // A fresh result alone cannot repair an unreadable older journal entry.
  const fresh = await deliver(before);
  assert.notEqual(fresh, digest);
  assert.deepEqual(greens().sort(), [digest, fresh].sort());
  assert.equal(starts(), initial + initial);
  assert.equal(listings(), 2);
});

test('a second clone cannot use the first journal even with the same approvals and evidence', async (t) => {
  const { world, hostFor, row, service, target, listings } = await setup(t, 'counted');
  const { work } = world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').length;
  assert.equal(await deliverProject(host, target), EXIT.passed);
  const first = world.last().green;
  const count = starts();
  assert.equal(count, 1);
  assert.equal(listings(), 1);
  const foreign = join(work, 'foreign-file');
  writeFileSync(foreign, 'untracked');
  assert.equal(await deliverProject(host, target), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'dirty_tree');
  assert.equal(service.advances().length, 1);
  assert.equal(starts(), count);
  rmSync(foreign);
  const beforeClone = listings();
  const clone = join(world.world.root, 'second');
  git(work, ['clone', '--no-local', '--quiet', work, clone]);
  const ref = 'refs/temrax/approvals';
  git(clone, ['fetch', '--quiet', work, ref + ':' + ref]);
  git(clone, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  assert.equal(git(clone, ['rev-parse', 'HEAD']), row.head);
  const next = await deliverProject(host, await project(host, clone, gitPath()));
  assert.equal(next, EXIT.passed, JSON.stringify(world.last()));
  assert.notEqual(world.last().green, first);
  assert.equal(starts(), count * 2);
  assert.equal(listings() - beforeClone, 1);
  assert.equal(service.advances().length, 2);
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
