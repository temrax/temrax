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
