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
import { EXIT } from '../src/outcome.ts';
import { PULL } from './support/gate-world.ts';
import {
  alpha,
  ancestor,
  base,
  beta,
  commit,
  confirm,
  group,
  head,
  lockedGate,
  tree,
} from './support/serialized-records.ts';

type Command = Awaited<ReturnType<typeof lockedGate>>;
interface Trace {
  readonly result: Awaited<ReturnType<Command>>;
  readonly locks: readonly string[];
  readonly reports: number;
  readonly published: readonly MergeRequest[];
  readonly planned: readonly string[][];
}
const pull = { id: PULL, version: 1, state: 'ready', base: ancestor, head } as const;
const current = { ...pull, base };
const target = { id: PULL, base, head, tree };

async function replay(
  command: Command,
  scenario: 'original' | 'retry' | 'impact' | 'approval moves',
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
          return toyAffected([], scenario === 'impact' ? [{ group, members: [alpha] }] : []);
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
  let reports = 0;
  const result = await command({
    pull: scenario === 'original' ? current : pull,
    adapter,
    vcs: {
      read: async () => current,
      async report() {
        reports++;
        if (scenario === 'approval moves' && reports === 1) confirm(beta, '2026-12-04T09:10:00Z');
        return { repeated: false };
      },
      async withMergeLock(request, _strategy, run) {
        locks.push(request.base);
        if (request.base === ancestor) throw new AdapterRefusal('base_mismatch');
        return run({
          candidate: { ...request, tree, commit },
          async publish(decision) {
            published.push(decision);
            return { outcome: 'merged', pull: { ...current, state: 'merged' } };
          },
        });
      },
    },
  });
  return { result, published, planned, locks, reports };
}

// Hand-written oracle for the one-group project. Observe the publication separately
// from the returned judgement so even a refusal followed by a write fails the test.
function check(trace: Trace, expected: MergeRequest | 'members_changed' | 'test_impact') {
  assert.deepEqual(trace.locks, [ancestor, base]);
  assert.deepEqual(trace.planned, [[alpha]]);
  if (typeof expected === 'string') {
    assert.equal(trace.result.outcome, 'refused');
    assert.deepEqual(trace.result.reason, {
      code: 'verify_refused',
      detail: { refusal: 'confirmation_stale', condition: expected },
    });
    assert.deepEqual(trace.published, []);
    assert.equal(trace.result.exit, EXIT.jobBlocked);
  } else {
    assert.equal(trace.result.outcome, 'merged', JSON.stringify(trace.result));
    assert.equal(trace.result.exit, EXIT.passed);
    assert.deepEqual(trace.published, [expected]);
  }
}

test('confirmation transfer under a new lock', async (t) => {
  const command = await lockedGate(t);
  await t.test('the command accepts an ordinary approval on the original base', async () => {
    const { result, locks, published } = await replay(command, 'original');
    assert.deepEqual(locks, [base]);
    assert.equal(result.outcome, 'merged');
    assert.deepEqual(published, [target]);
  });
  await t.test(
    'the command retains the original base on retry without a confirmation',
    async () => {
      const { result, locks, published, reports } = await replay(command, 'retry');
      assert.deepEqual(locks, [ancestor, base]);
      assert.equal(result.outcome, 'refused');
      assert.deepEqual(result.reason, {
        code: 'verify_refused',
        detail: { refusal: 'confirmation_missing' },
      });
      assert.equal(reports, 0);
      assert.deepEqual(published, []);
    },
  );
  confirm(alpha, '2026-12-04T09:00:00Z');
  const carried = await replay(command, 'retry');
  await t.test('an unchanged selection carries the confirmation', () => check(carried, target));
  const affected = await replay(command, 'impact');
  await t.test('test impact voids an unchanged selection', () => check(affected, 'test_impact'));

  const moved = await replay(command, 'approval moves');
  await t.test(
    'the command detects an approval ref move after reporting and before publication',
    () => {
      const { result, locks, published, reports, planned } = moved;
      assert.deepEqual(published, []);
      assert.equal(reports, 1);
      assert.deepEqual(locks, [ancestor, base, base]);
      assert.equal(result.judgements, 2);
      assert.deepEqual(planned, [[alpha], [alpha]]);
      assert.equal(result.outcome, 'refused');
      assert.deepEqual(result.reason, {
        code: 'verify_refused',
        detail: { refusal: 'confirmation_stale', condition: 'members_changed' },
      });
    },
  );
  // The earlier matching confirmation remains in the store. It cannot rescue the latest one.
  const changed = await replay(command, 'retry');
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
