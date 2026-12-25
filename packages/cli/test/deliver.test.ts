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
  const { world, service, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const initial = world.world.lines.length;
  const host = hostFor([row]);
  let started = false;
  const pending = run(['deliver'], {
    ...host,
    execution(slot) {
      if (!started) t.mock.timers.tick(55_000);
      started = true;
      return host.execution(slot);
    },
  });
  const progress = 'Delivering the change. This can take as long as the tests.\n';
  assert.equal(world.world.output.stderr, progress);
  const exit = await pending;
  assert.ok(started);
  t.mock.timers.tick(110_000);
  assert.equal(world.world.output.stderr, progress.repeat(2));
  assert.equal(world.world.lines.length, initial + 1);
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

test('a delivery lands on the default branch GitHub reports, whatever its name', async (t) => {
  const { world, service, target, row, remote, hostFor, onRead, onLanding } = await setup(
    t,
    'pass',
    'develop',
  );
  const { base, head } = world;
  const writes = () =>
    service.advances().map(({ variables: v }) => [v.ref, v.base, v.head] as const);
  // A pull request to another branch stops before anything runs, also when that branch is `main`.
  for (const ref of ['main', 'Develop', 'feature/other'])
    await assert.rejects(
      deliverProject(
        { ...hostFor([{ ...row, ref }]), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code: 'pull_refused', message: /to develop / },
    );
  assert.deepEqual(writes(), []);

  // Nor does anything run when GitHub names no branch, or one that Temrax cannot use.
  for (const [name, code] of [
    ['my main', 'branch_unsupported'],
    ['a'.repeat(256), 'branch_unsupported'],
    ['/leading', 'branch_unsupported'],
    ['trailing/', 'branch_unsupported'],
    ['a//b', 'branch_unsupported'],
    ['a..b', 'branch_unsupported'],
    ['café', 'branch_unsupported'],
    ['', 'github_unavailable'],
  ] as const) {
    remote.main = name;
    await assert.rejects(
      deliverProject(
        { ...hostFor([row]), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code },
    );
  }
  remote.main = 'develop';
  assert.deepEqual(writes(), []);

  // The default branch is another one after the tests and before the merge: GitHub renamed it and
  // the pull request follows, or the repository switched to a second branch at the same commit.
  const restore = () => Object.assign(remote, { main: 'develop' }) && (row.ref = 'develop');
  const renamed = () => (row.ref = remote.main = 'trunk');
  const switched = () => (remote.main = 'trunk');
  // The pull request itself is moved to another branch at that commit. The first read of the gate
  // does not compare it yet, the last one before the write does.
  for (const ref of ['main', 'Develop']) {
    onLanding(() => (row.ref = ref));
    assert.equal(await deliverProject(hostFor([{ ...row }]), target), EXIT.jobBlocked);
    assert.equal(world.last().merge.refused, 'wrong_target', JSON.stringify(world.last()));
    onLanding();
    restore();
  }
  for (const change of [renamed, switched]) {
    onRead(change);
    await assert.rejects(deliverProject(hostFor([{ ...row }]), target), {
      code: 'vcs_refused',
      message: /wrong_target\. The default branch of the repository changed/,
    });
    onRead();
    restore();
    onLanding(change);
    assert.equal(await deliverProject(hostFor([{ ...row }]), target), EXIT.jobBlocked);
    assert.equal(world.last().merge.refused, 'wrong_target', JSON.stringify(world.last()));
    onLanding();
    restore();
  }
  assert.deepEqual(writes(), []);

  // Post-delivery collection receives the bound default branch ref explicitly (`--main`).
  accountHome(t, world.host.home);
  let collectedArgs: readonly string[] | undefined;
  assert.equal(
    await deliverProject(
      { ...hostFor([row]), background: (argv) => (collectedArgs = argv) },
      target,
    ),
    EXIT.passed,
  );
  assert.equal(world.last().outcome, 'merged');
  assert.deepEqual(writes(), [['refs/heads/develop', base, head]]);
  assert.ok(collectedArgs, 'expected background collection to start');
  assert.equal(
    collectedArgs[collectedArgs.indexOf('--main') + 1],
    'refs/remotes/origin/develop',
    collectedArgs.join(' '),
  );
  // A new delivery after the rename binds the new name and keeps the result of the same content.
  const { green } = world.last();
  // While the pull request still goes to the former one, a new delivery refuses it.
  switched();
  await assert.rejects(deliverProject(hostFor([row]), target), { code: 'pull_refused' });
  renamed();
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assert.equal(world.last().green, green);
  assert.deepEqual(writes().slice(1), [['refs/heads/trunk', base, head]]);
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

test('a project with its own test command goes into the merge queue of main, and a red one does not', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command', true);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'enqueued');
  // The queue gets exactly the verified head, and nothing moves main directly.
  assert.deepEqual(
    service.enqueues().map((call) => call.variables.head),
    [world.head],
  );
  assert.deepEqual(service.advances(), []);
  // The queue takes no branch that is behind main, not even with an unrelated change.
  row.base = world.commitOn(world.base, { 'docs/other.md': 'Unrelated.\n' }, 'Unrelated change');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(deliverProject(hostFor([row]), target), {
    code: 'base_changed',
    message: /behind main.*git fetch origin", then "git merge origin\/main"/u,
  });
  assert.equal(service.enqueues().length, 1);

  const red = await setup(t, 'failing-command', true);
  assert.equal(await deliverProject(red.hostFor([red.row]), red.target), EXIT.domainBlocked);
  const stopped = JSON.parse(red.world.world.lines.at(-1)!);
  assert.equal(stopped.outcome, 'blocked');
  assert.ok(!JSON.stringify(stopped).includes('PRINTED-MARK'));
  assert.deepEqual(
    stopped.commands.map((command: { failed: string[] }) => command.failed),
    [[], ['keeps']],
  );
  assert.deepEqual([red.service.enqueues(), red.service.advances()], [[], []]);
  // What the command printed stays on this computer, and the answer says where.
  const { output } = stopped.commands[1];
  assert.equal(readFileSync(output, 'utf8'), 'PRINTED-MARK');
  const sent = JSON.stringify(red.service.calls);
  assert.ok(!['PRINTED-MARK', 'output-', 'report-'].some((text) => sent.includes(text)), sent);
  assert.equal(stopped.commands[1].reports.length, 1);
  const refs = git(red.world.work, ['for-each-ref', '--format=%(refname)', 'refs/temrax']);
  assert.match(refs, /^refs\/temrax\/approvals$/mu);
  // Git answers 1 when no record of any of these refs holds the text.
  assert.throws(() => git(red.world.work, ['grep', 'PRINTED-MARK', ...refs.trim().split('\n')]), {
    status: 1,
  });
  // Nor does an older commit of these refs or a message of one.
  const past = git(red.world.work, ['log', '--patch', '--format=%B', '--glob=refs/temrax/*']);
  assert.ok(past.length > 0 && !past.includes('PRINTED-MARK'));
  // Neither do the events and the report of an observation, which reads the result of the run.
  const { home, root } = red.world.world;
  const store = join(root, 'observed');
  mkdirSync(store);
  git(red.world.work, ['update-ref', 'refs/heads/main', red.world.base]);
  const results = join(home, '.temrax', 'state', 'verify', 'results');
  const observe = ['observe', '--repository', red.world.work, '--main', 'refs/heads/main'];
  const options = [...observe, '--root', store, '--verify-results', results];
  assert.equal(await run(options, red.world.host), EXIT.passed, red.world.world.lines.at(-1));
  const observed = JSON.parse(red.world.world.lines.at(-1)!);
  const report = JSON.parse(readFileSync(observed.reportJson, 'utf8'));
  const [source] = report.run.sources.filter(
    (entry: { adapter: string }) => entry.adapter === 'verify-result',
  );
  assert.equal(source.read, 1);
  for (const text of ['PRINTED-MARK', 'output-slow', 'report-slow'])
    assert.deepEqual(holding(store, text), [], text);
  assert.deepEqual(holding(home, 'PRINTED-MARK'), [output]);
  assert.deepEqual([stopped.stage, stopped.reason], ['execution', 'red_evidence']);
  assert.equal(stopped.hint, cures.redTestOfCommand);
});

test('delivery stops reporting when verification throws', async (t) => {
  const { world, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const initial = world.world.lines.length;
  const exit = await run(['deliver'], {
    ...hostFor([row]),
    execution() {
      throw new RangeError('unexpected');
    },
  });
  assert.equal(exit, EXIT.failed);
  assert.equal(world.world.lines.length, initial + 1);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).failure, 'RangeError');
  const before = world.world.output.stderr;
  assert.ok(before);
  t.mock.timers.tick(110_000);
  assert.equal(world.world.output.stderr, before);
});

test('ambiguous, foreign, draft or stale pulls stop before executing the project', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  assert.equal(await run(['deliver', '--green', '0'.repeat(64)], world.host), EXIT.refused);
  typedIn(t, world.work);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const initial = world.world.lines.length;
  assert.equal(await run(['deliver'], hostFor([])), EXIT.refused);
  assert.equal(world.world.lines.length, initial + 1);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).refusal, 'pull_refused');
  const before = world.world.output.stderr;
  t.mock.timers.tick(110_000);
  assert.equal(world.world.output.stderr, before);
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
      { code: 'pull_refused', message },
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

test('T7: merge queue on non-main default branch develop enqueues, and rename or switch before entry refuses wrong_target', async (t) => {
  const { world, service, target, row, remote, hostFor, onRead } = await setup(
    t,
    'command',
    'develop',
  );
  let queueOnDevelop = true;
  let enqueues = 0;
  let beforeEnqueue: (() => void) | undefined;
  const queuedHost = (rows: unknown) => {
    const baseHost = hostFor(rows);
    return {
      ...baseHost,
      github: () => ({
        run: async (args: readonly string[], input: Uint8Array | null, limit: number) => {
          const query = args.find((arg) => arg.startsWith('query=')) ?? '';
          if (query.includes('enqueuePullRequest')) {
            enqueues++;
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_dev_1' } } },
                }),
              ),
            };
          }
          const ans = await baseHost.github!(gitPath()).run(args, input, limit);
          if (
            args[1] === 'graphql' &&
            ans.exit === 0 &&
            !query.includes('defaultBranchRef { name target')
          ) {
            const doc = JSON.parse(new TextDecoder().decode(ans.stdout)) as {
              data?: {
                repository?: {
                  mergeQueue?: unknown;
                  defaultBranchRef?: { name: string };
                  pullRequest?: { baseRefName?: string };
                };
              };
            };
            if (doc.data?.repository && 'mergeQueue' in doc.data.repository) {
              beforeEnqueue?.();
              doc.data.repository.defaultBranchRef = { name: remote.main };
              if (doc.data.repository.pullRequest) {
                doc.data.repository.pullRequest.baseRefName = row.ref;
              }
              doc.data.repository.mergeQueue = queueOnDevelop ? { id: 'MQ_dev' } : null;
              return { exit: 0, stdout: Buffer.from(JSON.stringify(doc)) };
            }
          }
          return ans;
        },
      }),
    };
  };

  // Rename and replacement after gate's first read & report, right before enqueue -> wrong_target, 0 enqueues.
  for (const mutate of [
    () => {
      remote.main = 'trunk';
      row.ref = 'trunk';
    },
    () => {
      remote.main = 'trunk';
    },
  ]) {
    let reads = 0;
    beforeEnqueue = () => {
      reads++;
      // Read 1 = gate.readPull, read 2 = vcs.report, read 3 = vcs.merge (right before enqueue).
      if (reads === 3) mutate();
    };
    const exit = await deliverProject(queuedHost([row]), target);
    assert.equal(exit, EXIT.jobBlocked, JSON.stringify(world.last()));
    assert.equal(world.last().merge.refused, 'wrong_target', JSON.stringify(world.last()));
    beforeEnqueue = undefined;
    remote.main = 'develop';
    row.ref = 'develop';
  }
  assert.equal(enqueues, 0);
  assert.equal(service.advances().length, 0);

  // Without a rename, queue on develop enqueues cleanly with 0 updateRefs.
  assert.equal(await deliverProject(queuedHost([row]), target), EXIT.passed);
  assert.equal(world.last().outcome, 'enqueued');
  assert.equal(enqueues, 1);
  assert.equal(service.advances().length, 0);

  // Crossed-queue twin: no queue on develop -> fast-forward on refs/heads/develop, 0 new enqueues.
  queueOnDevelop = false;
  onRead();
  assert.equal(await deliverProject(queuedHost([row]), target), EXIT.passed);
  assert.equal(world.last().outcome, 'merged');
  assert.equal(enqueues, 1);
  assert.deepEqual(
    service.advances().map((c) => c.variables.ref),
    ['refs/heads/develop'],
  );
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

  // 5. Detached HEAD
  git(world.work, ['checkout', '--detach', 'HEAD']);
  await expectMsg(world.work, gitPath(), /detached HEAD.*git switch/u);
  git(world.work, ['checkout', '-']);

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

  // 7. A different host is named without its URL or sign-in
  git(world.work, ['remote', 'set-url', 'origin', 'https://token@gitlab.example.com/org/repo.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'checkout_refused');
    const msg = (error as Error).message;
    assert.equal(
      msg,
      'Temrax works with repositories on github.com. This one is on gitlab.example.com.',
    );
    assert.doesNotMatch(msg, /token|org\/repo/u);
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
