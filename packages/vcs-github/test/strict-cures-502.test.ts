// Strict-reading regression test for #502 Finding 2:
// GitHubQueueReader must bind the first observed default branch and refuse wrong_target if a
// subsequent read reports a different default branch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { githubQueue } from '../src/index.ts';
import { B, ENTRY_ID, entry, H, Q, queueAnswer } from './support/queue-world.ts';

const NAME = 'example-org/example-repo';

test('Finding 2: GitHubQueueReader binds first observed default branch and refuses wrong_target on switch', async () => {
  const makeQueueDoc = (branch: string) => queueAnswer([entry()], B, false, branch);

  let calls = 0;
  const runner = {
    run: async () => {
      calls += 1;
      return { exit: 0, stdout: Buffer.from(makeQueueDoc(calls === 1 ? 'develop' : 'release')) };
    },
  };
  const queue = githubQueue({ repository: NAME, runner });
  const first = await queue.groupEntry({ group: Q, base: B });
  assert.equal(first.outcome, 'current');
  await assert.rejects(
    queue.groupEntry({ group: Q, base: B, expected: { entry: ENTRY_ID, head: H } }),
    (err: unknown) => {
      assert.ok(err instanceof AdapterRefusal);
      assert.equal(err.reason, 'wrong_target');
      return true;
    },
  );
  assert.equal(calls, 2);

  // Matching control: unchanged branch passes both reads.
  const stableQueue = githubQueue({
    repository: NAME,
    runner: { run: async () => ({ exit: 0, stdout: Buffer.from(makeQueueDoc('develop')) }) },
  });
  assert.equal((await stableQueue.groupEntry({ group: Q, base: B })).outcome, 'current');
  assert.equal(
    (await stableQueue.groupEntry({ group: Q, base: B, expected: { entry: ENTRY_ID, head: H } }))
      .outcome,
    'current',
  );
});
