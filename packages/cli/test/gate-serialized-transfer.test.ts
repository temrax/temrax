// REQ-VERIFY-020. The checked head contains the new base. Its green run already
// covers that base, but the architect confirmed against the preceding commit.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import { AdapterRefusal, type MergeRequest } from '@temrax/core/vcs';
import {
  answered,
  toyAdapter,
  toyAffected,
  toyStepsFor,
} from '../../verify/test/support/impact.ts';
import { runSerializedStep, type MergeRun } from '../src/gate-merge.ts';
import { NAME, PULL } from './support/gate-world.ts';
import {
  alpha,
  ancestor,
  base,
  beta,
  commit,
  confirm,
  digest,
  evidence,
  greenDigest,
  group,
  head,
  lockedGate,
  tree,
} from './support/serialized-records.ts';

interface Trace {
  readonly result: MergeRun;
  readonly published: readonly MergeRequest[];
  readonly planned: readonly string[][];
}
const pull = { id: PULL, version: 1, state: 'ready', base: ancestor, head } as const;
const current = { ...pull, base };
const target = { id: PULL, base, head, tree };

async function replay(
  judgeGate: typeof import('@temrax/gate').judgeGate,
  impact: boolean,
): Promise<Trace> {
  const locks: string[] = [];
  const published: MergeRequest[] = [];
  const planned: string[][] = [];
  const adapter: StackAdapter = {
    ...toyAdapter({
      describe: answered<'describe'>({
        adapter: 'toy-stack',
        adapterVersion: 1,
        pathClasses: ['source', 'test'],
        testKinds: ['unit'],
        runners: [{ runner: 'toy-runner', runnerVersion: 1 }],
        riskClasses: [],
        fixed: [],
      }),
      affected(paths) {
        if (paths.length === 1 && paths[0] === 'toy/src/beta.ts')
          return toyAffected([], impact ? [{ group, members: [alpha] }] : []);
        assert.deepEqual(paths, ['docs/toy.md', 'toy/src/alpha.ts']);
        return toyAffected([], [{ group, members: [alpha] }]);
      },
      steps(groups) {
        planned.push(groups.flatMap(({ members }) => members));
        return toyStepsFor(groups);
      },
    }),
    async layout(paths) {
      assert.deepEqual(paths, ['toy/src/beta.ts']);
      return answered<'layout'>({ classes: [{ path: 'toy/src/beta.ts', class: 'source' }] });
    },
  };
  const { result } = await runSerializedStep({
    pull,
    vcs: { read: async () => current, report: async () => ({ repeated: false }) },
    async withMergeLock(request, _strategy, run) {
      locks.push(request.base);
      return run({
        candidate: { ...request, tree, commit },
        async publish(decision) {
          published.push(decision);
          return { outcome: 'merged', pull: { ...current, state: 'merged' } };
        },
      });
    },
    async prepare(candidate) {
      if (candidate.base === ancestor) throw new AdapterRefusal('base_mismatch');
      return {
        tips: async () => [],
        judge: () =>
          judgeGate({
            git: { git: 'unused', repository: 'unused' },
            green: greenDigest,
            contract: digest,
            subject: {
              repository: NAME,
              pullRequest: PULL,
              base: candidate.base,
              head,
              merge: candidate.commit,
            },
            verification: {
              requiredTree: candidate.tree,
              initialBase: pull.base,
              adapter,
              evidence,
              journal: 'unused',
            },
            viewOf: async () => assert.fail('no reviews'),
          }),
      };
    },
  });
  assert.deepEqual(locks, [ancestor, base]);
  return { result, published, planned };
}
// Hand-written oracle for the one-group project. Observe the publication separately
// from the returned judgement so even a refusal followed by a write fails the test.
function check(trace: Trace, expected: MergeRequest | 'members_changed' | 'test_impact') {
  assert.deepEqual(trace.planned, [[alpha]]);
  if (typeof expected === 'string') {
    assert.equal(trace.result.outcome, 'refused');
    assert.deepEqual(trace.result.reason, {
      code: 'verify_refused',
      detail: { refusal: 'confirmation_stale', condition: expected },
    });
    assert.deepEqual(trace.published, []);
  } else {
    assert.equal(trace.result.outcome, 'merged', JSON.stringify(trace.result));
    assert.deepEqual(trace.published, [expected]);
  }
}

test('confirmation transfer under a new lock', async (t) => {
  const judge = await lockedGate();
  await t.test(
    'a current green run alone cannot replace a missing confirmation on retry',
    async () => {
      const { result, published } = await replay(judge, false);
      assert.equal(result.outcome, 'refused');
      assert.deepEqual(result.reason, {
        code: 'verify_refused',
        detail: { refusal: 'confirmation_missing' },
      });
      assert.deepEqual(published, []);
    },
  );
  confirm(alpha, '2026-12-04T09:00:00Z');
  const carried = await replay(judge, false);
  await t.test('an unchanged selection carries the confirmation', () => check(carried, target));
  const affected = await replay(judge, true);
  await t.test('test impact voids an unchanged selection', () => check(affected, 'test_impact'));

  // The earlier matching confirmation remains in the store. It cannot rescue the latest one.
  confirm(beta, '2026-12-04T09:10:00Z');
  const changed = await replay(judge, false);
  await t.test('a changed member voids the confirmation', () => check(changed, 'members_changed'));
  await t.test('the oracle rejects both false carries and publication after refusal', () => {
    const falseCarry = (trace: Trace) => ({
      ...trace,
      result: carried.result,
      published: [target],
    });
    assert.throws(() => check(falseCarry(changed), 'members_changed'), assert.AssertionError);
    assert.throws(() => check(falseCarry(affected), 'test_impact'), assert.AssertionError);
    assert.throws(
      () => check({ ...changed, published: [target] }, 'members_changed'),
      assert.AssertionError,
    );
  });
});
