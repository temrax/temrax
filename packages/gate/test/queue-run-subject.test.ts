// The queue subject: the entry, group commit and head on the configuration of its base.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueueRunSeamRefusal, type EntryRead, type QueueRunInput } from '../src/index.ts';
import {
  bothReviews,
  codes,
  CONTRACTS,
  current,
  decisionCodes,
  ENTRY,
  NAME,
  PULL,
  queueWorld,
  squash,
} from './support/queue-run-world.ts';

/** A scripted entry: the first read, then the read before the result. */
function reads(first: EntryRead, last: EntryRead): QueueRunInput['entry'] {
  return async (expected) => (expected === undefined ? first : last);
}

test('without a stored head the single-user gate still requires the path review', async (t) => {
  const w = await queueWorld(t, { singleUser: true, choose: false });
  const initial = await w.run();
  assert.deepEqual(initial.reasons, []);
  assert.deepEqual(decisionCodes(initial), [
    ['assignment_missing', 'review'],
    ['verify_missing', null],
  ]);
  await w.addVerdict();
  const current = await w.run();
  assert.deepEqual(decisionCodes(current), [['verify_missing', null]]);
  assert.equal(current.contract, initial.contract);
});

test('an explicit single-user choice keeps the review required by its risk tag', async (t) => {
  const world = await queueWorld(t, { singleUser: true });
  await world.addVerdict();
  const answer = await world.run();
  assert.equal(answer.contract, world.contract);
  assert.deepEqual(decisionCodes(answer), [
    ['assignment_missing', 'second-review'],
    ['verify_missing', null],
  ]);
});

test('a current group is judged from the published records: B, H and Q bound, only verify_missing left', async (t) => {
  const world = await queueWorld(t);
  const counted = await bothReviews(world);
  let second: { entry: string; head: string } | undefined;
  const answer = await world.run({
    entry: async (expected) => {
      if (expected !== undefined) second = expected;
      return current(world.head);
    },
  });
  assert.equal(answer.outcome, 'blocked', JSON.stringify(answer.reasons));
  assert.deepEqual(answer.reasons, []);
  assert.deepEqual(decisionCodes(answer), [['verify_missing', null]]);
  const record = answer.decision!.record;
  assert.equal(record.decision, 'block');
  assert.deepEqual(record.subject, {
    repository: NAME,
    pullRequest: PULL,
    base: world.base,
    head: world.head,
    tree: world.repository.run('rev-parse', `${world.group}^{tree}`),
  });
  assert.deepEqual(record.inputs.verdicts, counted);
  assert.equal(record.inputs.contract, world.contract);
  assert.equal(answer.contract, world.contract);
  assert.deepEqual(answer.tree, {
    group: record.subject.tree,
    merge: record.subject.tree,
  });
  // The read before the result names the first read's entry and head.
  assert.deepEqual(second, { entry: ENTRY, head: world.head });
  assert.deepEqual(answer.entry.last, current(world.head));
  assert.equal(answer.judgements, 1);
  assert.deepEqual(answer.content, { kind: 'product', rule: [], product: ['src/a.ts'] });
  assert.deepEqual(
    answer.records!.tips.map((tip) => tip.ref),
    [
      'refs/temrax/approvals',
      'refs/temrax/choices',
      CONTRACTS,
      'refs/temrax/results',
      'refs/temrax/verdicts',
    ],
  );
  assert.deepEqual(world.calls, {
    entry: 0,
    fetched: [world.group, world.head],
    fetchRecords: 1,
    listRecords: 1,
  });
});

test('claim 12, queue part: a moved head or base, a replaced entry and a reformed queue report nothing', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  // The first read: the pull request left the queue or the queue reformed without it; main moved.
  for (const reason of ['entry_missing', 'base_moved', 'entry_not_current']) {
    world.calls.fetched.length = 0;
    const answer = await world.run({ entry: async () => ({ outcome: 'stale', reason }) });
    assert.equal(answer.outcome, 'void');
    assert.equal(answer.decision, null);
    assert.deepEqual(answer.reasons, [{ code: 'entry_stale', detail: { read: 'first', reason } }]);
    // Nothing was fetched or judged.
    assert.deepEqual(world.calls.fetched, [world.group]);
    assert.equal(answer.records, null);
  }
  // The read before the result: a pushed head, a replaced entry. The decision is withheld.
  for (const reason of ['head_moved', 'entry_replaced', 'entry_missing']) {
    const answer = await world.run({
      entry: reads(current(world.head), { outcome: 'stale', reason }),
    });
    assert.equal(answer.outcome, 'void');
    assert.equal(answer.decision, null);
    assert.deepEqual(answer.reasons, [{ code: 'entry_stale', detail: { read: 'last', reason } }]);
    assert.equal(answer.judgements, 1);
  }
  // The twin: current at both reads.
  const judged = await world.run();
  assert.notEqual(judged.decision, null);
  assert.equal(judged.outcome, 'blocked');
});

test('a refused or unreadable entry reports nothing; a group that landed before the second read keeps its decision', async (t) => {
  const world = await queueWorld(t);
  for (const read of [
    { outcome: 'refused', reason: 'group_not_single' },
    { outcome: 'unreadable', code: 'platform_unavailable' },
  ] as const) {
    const answer = await world.run({ entry: async () => read });
    assert.equal(answer.outcome, 'void');
    assert.equal(answer.decision, null);
    assert.equal(answer.reasons[0]!.code, `entry_${read.outcome}`);
  }
  const unreadableLast = await world.run({
    entry: reads(current(world.head), { outcome: 'unreadable', code: 'invalid_record' }),
  });
  assert.equal(unreadableLast.decision, null);
  assert.deepEqual(codes(unreadableLast), ['entry_unreadable']);
  // Stage 1a: the repository workflow does not hold the group, which may land first.
  const landed = await world.run({
    entry: reads(current(world.head), { outcome: 'stale', reason: 'landed' }),
  });
  assert.equal(landed.outcome, 'void');
  assert.deepEqual(codes(landed), ['entry_landed']);
  assert.notEqual(landed.decision, null);
});

test('Q must have exactly one parent, B: a merge commit or a commit on another base is refused', async (t) => {
  const world = await queueWorld(t);
  const merge = world.repository.mergeOf(world.base, world.head);
  const twoParents = await world.run({ group: merge } as Partial<QueueRunInput>);
  assert.equal(twoParents.outcome, 'void');
  assert.deepEqual(twoParents.reasons, [
    { code: 'subject_parents', detail: { parents: [world.base, world.head] } },
  ]);
  const elsewhere = squash(world.repository, world.head, world.head);
  const otherBase = await world.run({ group: elsewhere } as Partial<QueueRunInput>);
  assert.deepEqual(codes(otherBase), ['subject_parents']);
  const unknown = await world.run({ group: 'f'.repeat(40) } as Partial<QueueRunInput>);
  assert.deepEqual(codes(unknown), ['subject_unreadable']);
  // No entry was read for any of them.
  assert.equal(world.calls.entry, 0);
});

test("Q's tree must be the merge of H onto B; a difference or a conflict names both trees and reports nothing", async (t) => {
  const world = await queueWorld(t);
  const tree = world.repository.run('rev-parse', `${world.group}^{tree}`);
  const extra = world.repository.commitOn(world.group, { 'src/extra.ts': 'export {};\n' }, 'More');
  const changed = world.repository.run(
    'commit-tree',
    `${extra}^{tree}`,
    '-p',
    world.base,
    '-m',
    'Delivery (#7)',
  );
  const answer = await world.run({ group: changed } as Partial<QueueRunInput>);
  assert.equal(answer.outcome, 'void');
  assert.deepEqual(answer.reasons, [
    {
      code: 'tree_differs',
      detail: { group: world.repository.run('rev-parse', `${changed}^{tree}`), merge: tree },
    },
  ]);
  const conflict = await world.run({ mergeTree: async () => ({ conflict: true }) });
  assert.deepEqual(conflict.reasons, [
    { code: 'tree_differs', detail: { group: tree, merge: null } },
  ]);
  const failed = await world.run({
    mergeTree: async () => {
      throw new QueueRunSeamRefusal('git_failed');
    },
  });
  assert.deepEqual(failed.reasons, [
    { code: 'tree_differs', detail: { group: tree, merge: null, code: 'git_failed' } },
  ]);
});

test('Q must arrive from the remote: a refused fetch reports nothing and reads no entry', async (t) => {
  const world = await queueWorld(t);
  const answer = await world.run({
    fetchCommit: async (commit) => {
      if (commit === world.group) throw new QueueRunSeamRefusal('fetch_failed');
    },
  });
  assert.equal(answer.outcome, 'void');
  assert.deepEqual(answer.reasons, [
    { code: 'subject_unreadable', detail: { code: 'fetch_failed' } },
  ]);
  assert.equal(answer.tree.group, null);
  assert.equal(world.calls.entry, 0);
});

test('H must arrive: a refused fetch or a head that is still missing reports nothing', async (t) => {
  const world = await queueWorld(t);
  const refused = await world.run({
    fetchCommit: async (commit) => {
      if (commit === world.head) throw new QueueRunSeamRefusal('fetch_failed');
    },
  });
  assert.deepEqual(refused.reasons, [{ code: 'head_unfetched', detail: { code: 'fetch_failed' } }]);
  const missing = await world.run({ entry: async () => current('e'.repeat(40)) });
  assert.deepEqual(missing.reasons, [{ code: 'head_unfetched', detail: { code: 'head_missing' } }]);
  // An error of another kind is no seam refusal: it is the run's failure.
  await assert.rejects(
    world.run({
      fetchCommit: async () => {
        throw new Error('a defect');
      },
    }),
    /a defect/u,
  );
});

test('a base configuration that cannot be read reports nothing', async (t) => {
  const world = await queueWorld(t);
  const broken = world.repository.commitOn(world.base, { 'temrax.config.json': '{' }, 'Broken');
  const group = squash(world.repository, broken, world.head);
  const answer = await world.run({ base: broken, group } as Partial<QueueRunInput>);
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.reasons[0]!.code, 'configuration_refused');
});
