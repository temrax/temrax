// Row M7.6e: job P resolves the subject of a queue run, the pull request, its head H, Q's tree and
// the chosen contract, with G's own steps. Each case runs P's resolution and G's queue run on one
// world with the same seams: where G binds a subject P resolves the same one, and where G stops
// before its judgement P refuses with G's first reason, detail included.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeContract } from '@temrax/verify';
import {
  checkPublishedRecords,
  judgeQueueRun,
  QueueRunSeamRefusal,
  queueRunReads,
  queueSubjectWith,
  resolveQueueSubject,
  writeContractChoice,
  type QueueRunInput,
  type QueueRunReads,
  type QueueRunReasonCode,
} from '../src/index.ts';
import {
  bothReviews,
  CONTRACTS,
  current,
  ENTRY,
  NAME,
  PULL,
  queueWorld,
  squash,
  tipsOf,
} from './support/queue-run-world.ts';
import { configOf, contractHead } from './support/world.ts';

type World = Awaited<ReturnType<typeof queueWorld>>;

/** P's answer and G's on the same seams. */
async function both(world: World, seams: Partial<QueueRunInput> = {}) {
  return {
    p: await resolveQueueSubject(world.input(seams)),
    g: await judgeQueueRun(world.input(seams)),
  };
}

/** P refuses with `code`, and G's first reason is P's reason, detail included. */
async function refusesAlike(
  world: World,
  seams: Partial<QueueRunInput>,
  code: QueueRunReasonCode,
): Promise<void> {
  const { p, g } = await both(world, seams);
  assert.equal(p.outcome, 'refused', JSON.stringify(p));
  if (p.outcome !== 'refused') return;
  assert.equal(p.reason.code, code);
  assert.deepEqual(p.reason, g.reasons[0]);
  assert.equal(g.decision, null);
}

test('P resolves the subject G binds: the entry pull request, H, the tree of Q and the chosen contract', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const { p, g } = await both(world);
  assert.equal(p.outcome, 'resolved', JSON.stringify(p));
  if (p.outcome !== 'resolved') return;
  const tree = world.repository.run('rev-parse', `${world.group}^{tree}`);
  assert.deepEqual(p.subject, {
    pullRequest: PULL,
    head: world.head,
    tree,
    contract: world.contract,
  });
  // G's decision record names the same subject and contract.
  const record = g.decision!.record;
  assert.deepEqual(
    {
      pullRequest: record.subject.pullRequest,
      head: record.subject.head,
      tree: record.subject.tree,
      contract: g.contract,
    },
    p.subject,
  );
  assert.equal(record.subject.repository, NAME);
  // P reads the entry once, G twice: the read before the result is G's alone.
  world.calls.entry = 0;
  await resolveQueueSubject(world.input());
  assert.equal(world.calls.entry, 1);
});

test('approver oracle: only the package with a revoked approver loses its choice in P and G', async (t) => {
  const world = await queueWorld(t, { choose: false });
  const { git } = world.repository;
  const store = { ...git, ref: CONTRACTS };
  const previous = await storeContract(store, { ...contractHead(), package: 'other' }, []);
  const former = ['Owner-One', 'Former'];
  const narrow = (name: string, parent: string, account: string) =>
    storeContract(
      store,
      {
        ...contractHead({ risks: [] }),
        package: name,
        revision: 2,
        previous: parent,
        authorizer: { role: 'approver', account },
      },
      former,
    );
  const revoked = await narrow('other', previous, 'Former');
  const listed = await narrow('demo', world.contract, 'owner-one');
  const choice = { repository: NAME, head: world.head, pullRequest: PULL, contract: revoked };
  const refusal = {
    code: 'contract_chain_unauthorized',
    ref: CONTRACTS,
    detail: { package: 'other', revision: 2, reason: 'approver_unlisted' },
  };
  // Both choices were legitimate at the earlier base. Only Owner-One is listed now.
  const old = configOf({ approvers: former });
  assert.equal((await writeContractChoice(git, old, choice)).status, 'written');
  assert.deepEqual(await writeContractChoice(git, world.config, choice), {
    status: 'refused',
    reason: refusal,
  });
  const otherPull = PULL + 1;
  const allowed = { ...choice, contract: listed, pullRequest: otherPull };
  assert.equal((await writeContractChoice(git, world.config, allowed)).status, 'written');
  const published = await checkPublishedRecords(git, world.config, NAME);
  assert.equal(published.status, 'checked');
  assert.equal(published.counts[CONTRACTS], 4);
  for (const digest of [previous, revoked])
    assert.deepEqual(published.unauthorizedContracts?.get(digest), refusal);
  const blocked = await both(world);
  assert.equal(blocked.p.outcome, 'refused');
  assert.deepEqual(blocked.p.reason, { code: 'records_refused', detail: refusal });
  assert.deepEqual(blocked.g.reasons[0], blocked.p.reason);
  assert.equal(blocked.g.decision, null);
  const accepted = await both(world, {
    entry: async () => ({
      outcome: 'current',
      entry: { entry: ENTRY, pull: otherPull, head: world.head },
    }),
  });
  assert.equal(accepted.p.outcome, 'resolved');
  assert.equal(accepted.p.subject.contract, listed);
  assert.equal(accepted.g.contract, listed);
  assert.ok(accepted.g.decision);
  assert.ok(
    !accepted.g.decision.record.reasons.some(({ code }) => code === 'contract_unauthorized'),
  );
});

test('a refused, unreadable or stale entry refuses P as it voids G', async (t) => {
  const world = await queueWorld(t);
  await refusesAlike(
    world,
    { entry: async () => ({ outcome: 'refused', reason: 'group_not_single' }) },
    'entry_refused',
  );
  await refusesAlike(
    world,
    { entry: async () => ({ outcome: 'unreadable', code: 'platform_unavailable' }) },
    'entry_unreadable',
  );
  for (const reason of ['entry_missing', 'base_moved', 'entry_not_current'])
    await refusesAlike(world, { entry: async () => ({ outcome: 'stale', reason }) }, 'entry_stale');
  // The twin: the entry is current.
  assert.equal((await resolveQueueSubject(world.input())).outcome, 'resolved');
});

test('Q on another parent, an unknown Q, a tree that is not the merge and a missing H refuse P as G', async (t) => {
  const world = await queueWorld(t);
  const merge = world.repository.mergeOf(world.base, world.head);
  await refusesAlike(world, { group: merge }, 'subject_parents');
  const elsewhere = squash(world.repository, world.head, world.head);
  await refusesAlike(world, { group: elsewhere }, 'subject_parents');
  await refusesAlike(world, { group: 'f'.repeat(40) }, 'subject_unreadable');
  await refusesAlike(world, { mergeTree: async () => ({ conflict: true }) }, 'tree_differs');
  const extra = world.repository.commitOn(world.group, { 'src/extra.ts': 'export {};\n' }, 'More');
  const changed = world.repository.run(
    'commit-tree',
    `${extra}^{tree}`,
    '-p',
    world.base,
    '-m',
    'Delivery (#7)',
  );
  await refusesAlike(world, { group: changed }, 'tree_differs');
  await refusesAlike(world, { entry: async () => current('e'.repeat(40)) }, 'head_unfetched');
  await refusesAlike(
    world,
    {
      fetchCommit: async (commit) => {
        if (commit === world.head) throw new QueueRunSeamRefusal('fetch_failed');
      },
    },
    'head_unfetched',
  );
  await refusesAlike(
    world,
    {
      fetchCommit: async (commit) => {
        if (commit === world.group) throw new QueueRunSeamRefusal('fetch_failed');
      },
    },
    'subject_unreadable',
  );
  // An error of another kind is no seam refusal: it is P's failure, as it is G's.
  await assert.rejects(
    resolveQueueSubject(
      world.input({
        fetchCommit: async () => {
          throw new Error('a defect');
        },
      }),
    ),
    /a defect/u,
  );
});

test('a refusal names the pull request and head of the entry once P read it current, else none', async (t) => {
  const world = await queueWorld(t);
  // Before the entry: Q on another parent.
  const merge = world.repository.mergeOf(world.base, world.head);
  const early = await resolveQueueSubject(world.input({ group: merge }));
  assert.equal(early.outcome, 'refused');
  assert.equal(early.outcome === 'refused' && early.entry, null);
  // An entry that is not current names nothing either.
  const stale = await resolveQueueSubject(
    world.input({ entry: async () => ({ outcome: 'stale', reason: 'entry_missing' }) }),
  );
  assert.equal(stale.outcome === 'refused' && stale.entry, null);
  // After the entry: a tree that is not the merge, and records that do not arrive.
  for (const seams of [
    { mergeTree: async () => ({ conflict: true }) },
    {
      fetchRecords: async () => {
        throw new QueueRunSeamRefusal('listing_unreadable');
      },
    },
  ] as Partial<QueueRunInput>[]) {
    const late = await resolveQueueSubject(world.input(seams));
    assert.equal(late.outcome, 'refused');
    assert.deepEqual(late.outcome === 'refused' && late.entry, {
      pullRequest: PULL,
      head: world.head,
    });
  }
});

test('a base configuration that cannot be read refuses P as G', async (t) => {
  const world = await queueWorld(t);
  const broken = world.repository.commitOn(world.base, { 'temrax.config.json': '{' }, 'Broken');
  const group = squash(world.repository, broken, world.head);
  await refusesAlike(world, { base: broken, group }, 'configuration_refused');
});

test('records the check refuses, a refused fetch and tips that keep moving refuse P as G', async (t) => {
  const world = await queueWorld(t);
  await refusesAlike(
    world,
    {
      fetchRecords: async () => {
        throw new QueueRunSeamRefusal('listing_unreadable');
      },
    },
    'records_unfetched',
  );
  // A remote that moved at every fetch: three judgements, then not current.
  await refusesAlike(
    world,
    {
      fetchRecords: async () => {
        throw new QueueRunSeamRefusal('remote_moved');
      },
    },
    'not_current',
  );
  // The twin: a remote that moved once is read again, and P resolves.
  let fetches = 0;
  const once = await resolveQueueSubject(
    world.input({
      fetchRecords: async (refs) => {
        fetches += 1;
        if (fetches === 1) throw new QueueRunSeamRefusal('remote_moved');
        return tipsOf(world.repository.git, refs);
      },
    }),
  );
  assert.equal(once.outcome, 'resolved');
  assert.equal(fetches, 2);
  await world.addVerdict({ repository: 'temrax/other' });
  await refusesAlike(world, {}, 'records_refused');
});

test('without a choice for H P plans nothing; a choice for another head does not count', async (t) => {
  const world = await queueWorld(t, { choose: false });
  const other = await writeContractChoice(world.repository.git, world.config, {
    repository: NAME,
    pullRequest: PULL,
    head: world.base,
    contract: world.contract,
  });
  assert.equal(other.status, 'written');
  await refusesAlike(world, {}, 'contract_unchosen');
  // The twin: the choice for H.
  const chosen = await writeContractChoice(world.repository.git, world.config, {
    repository: NAME,
    pullRequest: PULL,
    head: world.head,
    contract: world.contract,
  });
  assert.equal(chosen.status, 'written');
  assert.equal((await resolveQueueSubject(world.input())).outcome, 'resolved');
});

test('two different contracts chosen for H refuse contract_ambiguous; the same one twice resolves', async (t) => {
  const world = await queueWorld(t);
  const input = world.input();
  // The published check refuses two choices for one head first: the reads are scripted here.
  const reads = (choices: string[]): QueueRunReads => ({
    ...queueRunReads(input),
    choices: async () => choices,
  });
  const other = 'c'.repeat(64);
  const ambiguous = await queueSubjectWith(input, reads([world.contract, other]));
  assert.deepEqual(ambiguous, {
    outcome: 'refused',
    reason: { code: 'contract_ambiguous', detail: { choices: [world.contract, other].sort() } },
    entry: { pullRequest: PULL, head: world.head },
  });
  const twice = await queueSubjectWith(input, reads([world.contract, world.contract]));
  assert.equal(twice.outcome, 'resolved');
});
