// Counter-test of `merge`: every scenario of an oracle a separate author wrote from
// `docs/design/vcs-github.md` alone runs against the real adapter, with recorded GitHub answers and
// a real records repository, and the two answers are compared. No network, no helper.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  expectedMerge,
  mergeScenarios,
  type MergeExpectation,
  type MergeScenario,
  type Read,
} from './support/merge-oracle.ts';
import {
  adapter,
  enqueueAnswer,
  MISSING,
  ok,
  platform,
  pullAnswer,
  records,
  type Answer,
} from './support/world.ts';

test('the adapter answers every oracle scenario of merge as the note says', async (t) => {
  const world = records(t);
  // Heads that merge cleanly with both commits of main, and heads that conflict with both.
  const cleanH = world.head;
  const clashH = world.clash;
  const cleanX = world.commit({ 'a.txt': 'a1\n', 'b.txt': 'b1\n', 'c.txt': 'c1\n' }, [world.fork]);
  const clashX = world.commit({ 'a.txt': 'a1\n', 'b.txt': 'b5\n' }, [world.fork]);
  const base2 = world.commit({ 'a.txt': 'a1\n', 'b.txt': 'b4\n' }, [world.fork]);
  const other = world.git(['rev-parse', `${world.fork}^{tree}`]);
  const trees = new Map<string, string>();
  const mergeTreeOf = (base: string, head: string) => {
    const key = `${base} ${head}`;
    if (!trees.has(key)) trees.set(key, world.git(['merge-tree', '--write-tree', base, head]));
    return trees.get(key)!;
  };

  let compared = 0;
  const differences: string[] = [];
  for (const scenario of mergeScenarios()) {
    const commit = (symbol: 'B' | 'B2' | 'H' | 'X') =>
      symbol === 'B'
        ? world.base
        : symbol === 'B2'
          ? base2
          : symbol === 'H'
            ? scenario.conflict
              ? clashH
              : cleanH
            : scenario.conflict
              ? clashX
              : cleanX;
    const answerOf = (read: Read): Answer => {
      if (read === 'missing') return { exit: 1, stdout: MISSING };
      if (read === 'unavailable') return { exit: null, stdout: '' };
      if (read === 'malformed') return ok(pullAnswer({ headRefOid: 'not-a-commit' }));
      return ok(
        pullAnswer(
          {
            state: read.state,
            isDraft: read.draft,
            headRefOid: commit(read.head),
            baseRefName: read.branch === 'target' ? 'main' : 'release',
            baseRef: read.branchTip === null ? null : { target: { oid: commit(read.branchTip) } },
            mergeCommit:
              read.landedOn === null
                ? null
                : { parents: { nodes: [{ oid: commit(read.landedOn) }] } },
            mergeQueueEntry:
              read.queuedHead === null ? null : { headCommit: { oid: commit(read.queuedHead) } },
          },
          { mergeQueue: read.queue ? { id: 'MQ_kwDOExample0001' } : null },
        ),
      );
    };
    const { request } = scenario;
    const github = platform({
      read: (count) => answerOf(count === 1 ? scenario.first : scenario.second),
      enqueue: (head) =>
        scenario.enqueue === 'names-head'
          ? ok(enqueueAnswer(head))
          : scenario.enqueue === 'names-other'
            ? ok(enqueueAnswer(world.fork))
            : { exit: 1, stdout: JSON.stringify({ errors: [{ message: 'refused' }] }) },
    });
    const base = commit(request.base);
    const head = commit(request.head);
    const tree = request.tree === 'merge' && !scenario.conflict ? mergeTreeOf(base, head) : other;
    let actual: MergeExpectation;
    try {
      const result = await adapter(github.runner, world.local).merge({ id: 7, base, head, tree });
      actual = {
        kind: 'answer',
        outcome: result.outcome,
        state: result.pull.state as 'merged' | 'queued',
        enqueueSent: github.enqueues().length > 0,
      };
    } catch (error) {
      actual =
        error instanceof AdapterRefusal
          ? { kind: 'refused', reason: error.reason, enqueueSent: github.enqueues().length > 0 }
          : { kind: 'throws', enqueueSent: github.enqueues().length > 0 };
    }
    const expected = expectedMerge(scenario);
    compared += 1;
    try {
      assert.deepEqual(actual, expected);
    } catch {
      differences.push(
        `${describe(scenario)}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`,
      );
    }
  }
  t.diagnostic(`scenarios compared: ${compared}`);
  assert.ok(compared > 0);
  assert.deepEqual(differences, []);
});

function describe(scenario: MergeScenario): string {
  return JSON.stringify(scenario);
}
