import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath } from './support/world.ts';
import { setup } from './support/delivery.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
