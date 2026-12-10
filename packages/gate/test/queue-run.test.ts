// The gate in the merge queue run (`docs/design/queue-gate.md`, "The queue run of temrax gate"): the
// group commit Q bound to its current queue entry and the head H, Q's tree the merge of H onto B,
// and the judgement from the published records with the local gate's composition. The platform, the
// transport and the views are the test's; Git, the stores and the judgement are real. In stage 1a
// every judged decision carries `verify_missing`, so a twin is the absence of a reason, never an
// open gate. Repositories, records, entries and accounts are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import {
  baseConfiguration,
  gitGovernanceStore,
  refTips,
  storeContract,
  type GitRepository,
} from '@temrax/verify';
import {
  judgeGate,
  judgeQueueRun,
  QueueRunSeamRefusal,
  writeContractChoice,
  type EntryRead,
  type PublishedTip,
  type QueueRunAnswer,
  type QueueRunInput,
  type VerifyRunJudgement,
} from '../src/index.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { gateRepository, type GateRepository } from './support/repository.ts';
import {
  contractHead,
  reviewView,
  subject,
  verdict,
  type ConfigOptions,
  type VerdictOptions,
} from './support/world.ts';

const NAME = subject.repository;
const PULL = 7;
const ENTRY = 'MQE_lQDOExample0000000001';
const CONTRACTS = 'refs/temrax/contracts';
const DELIVERY = { 'src/a.ts': 'export const a = 2;\n' };

const current = (head: string): EntryRead => ({
  outcome: 'current',
  entry: { entry: ENTRY, pull: PULL, head },
});

/** The squash commit the queue builds: the merge tree of base and head, with the base as its parent. */
function squash(repository: GateRepository, base: string, head: string): string {
  const tree = repository.run('merge-tree', '--write-tree', base, head).split('\n')[0]!;
  return repository.run('commit-tree', tree, '-p', base, '-m', `Delivery (#${PULL})`);
}

function mergeTreeOf(repository: GateRepository, base: string, head: string) {
  try {
    const answer = execFileSync(
      testGit,
      ['-C', repository.git.repository, 'merge-tree', '--write-tree', base, head],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return { tree: answer.split('\n')[0]! };
  } catch (error) {
    if ((error as { status?: number }).status === 1) return { conflict: true as const };
    throw error;
  }
}

async function tipsOf(git: GitRepository, refs: readonly string[]): Promise<PublishedTip[]> {
  const held = new Map(
    (await refTips(git, refs)).map((line) => line.split('\0') as [string, string]),
  );
  return refs.map((ref) => ({ ref, commit: held.get(ref) ?? null }));
}

interface WorldOptions {
  readonly config?: ConfigOptions;
  readonly delivery?: Readonly<Record<string, string | null>>;
  /** Another delivery that moved `main` after the head was made. */
  readonly mainMove?: Readonly<Record<string, string | null>>;
  /** Write the operator's contract choice for H. */
  readonly choose?: boolean;
}

async function queueWorld(t: TestContext, options: WorldOptions = {}) {
  const repository = gateRepository(t, {
    ...(options.config === undefined ? {} : { config: options.config }),
    delivery: options.delivery ?? DELIVERY,
  });
  const { head } = repository;
  const before = repository.base;
  const base =
    options.mainMove === undefined
      ? before
      : repository.commitOn(before, options.mainMove, 'Another delivery');
  const group = squash(repository, base, head);
  const config = (await baseConfiguration(repository.git, base)).config;
  const contract = await storeContract({ ...repository.git, ref: CONTRACTS }, contractHead(), [
    'Owner-One',
  ]);
  if (options.choose !== false) {
    const chosen = await writeContractChoice(repository.git, config, {
      repository: NAME,
      pullRequest: PULL,
      head,
      contract,
    });
    assert.equal(chosen.status, 'written');
  }
  const calls = { entry: 0, fetched: [] as string[], fetchRecords: 0, listRecords: 0 };
  const input = (seams: Partial<QueueRunInput> = {}): QueueRunInput => ({
    git: repository.git,
    repository: NAME,
    base,
    group,
    enforcing: ['scripts/ci/'],
    entry: async () => {
      calls.entry += 1;
      return current(head);
    },
    // Q and H are in the repository already: the fetch is only counted.
    fetchCommit: async (commit) => {
      calls.fetched.push(commit);
    },
    mergeTree: async (left, right) => mergeTreeOf(repository, left, right),
    fetchRecords: async (refs) => {
      calls.fetchRecords += 1;
      return tipsOf(repository.git, refs);
    },
    listRecords: async (refs) => {
      calls.listRecords += 1;
      return tipsOf(repository.git, refs);
    },
    viewOf: async () => ({ sha256: reviewView.sha256, paths: [...reviewView.paths] }),
    ...seams,
  });
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  return {
    repository,
    before,
    base,
    head,
    group,
    config,
    contract,
    calls,
    input,
    run: (seams: Partial<QueueRunInput> = {}) => judgeQueueRun(input(seams)),
    /** A verdict on (B, H) unless the options name another pair. */
    addVerdict: async (fields: VerdictOptions = {}) =>
      (await verdicts.add(verdict({ repository: NAME, pullRequest: PULL, base, head, ...fields })))
        .digest,
  };
}

type QueueWorld = Awaited<ReturnType<typeof queueWorld>>;

/** Both reviews the standard configuration requires for the contract's risk tag, approving. */
async function bothReviews(world: QueueWorld, fields: VerdictOptions = {}): Promise<string[]> {
  return [
    await world.addVerdict(fields),
    await world.addVerdict({ role: 'second-review', used: 'astra', ...fields }),
  ].sort();
}

const codes = (answer: QueueRunAnswer) => answer.reasons.map((reason) => reason.code);
const decisionCodes = (answer: QueueRunAnswer) =>
  answer.decision?.record.reasons.map((reason) => [reason.code, reason.role]) ?? null;

/** A scripted entry: the first read, then the read before the result. */
function reads(first: EntryRead, last: EntryRead): QueueRunInput['entry'] {
  return async (expected) => (expected === undefined ? first : last);
}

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
  assert.equal(record.decision, 'would-block');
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

test('identical inputs give the local and the run decision the same record and digest', async (t) => {
  const world = await queueWorld(t, { mainMove: { 'docs/other.md': 'another delivery\n' } });
  await bothReviews(world);
  // The local gate judges its own merge commit of B and H: two parents, the same tree as Q.
  const merge = world.repository.mergeOf(world.base, world.head);
  assert.notEqual(merge, world.group);
  const local = await judgeGate({
    git: world.repository.git,
    subject: { repository: NAME, pullRequest: PULL, base: world.base, head: world.head, merge },
    contract: world.contract,
    green: null,
    verification: null,
    viewOf: world.input().viewOf,
  });
  assert.equal(local.status, 'decided');
  if (local.status !== 'decided') return;
  const run = await world.run();
  assert.equal(run.decision!.digest, local.digest);
  assert.deepEqual(run.decision!.record, local.decision);
  // Twin: a later blocking round is another input on both sides, and another digest on both.
  await world.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES', job: 'job-2' });
  const localAgain = await judgeGate({
    git: world.repository.git,
    subject: { repository: NAME, pullRequest: PULL, base: world.base, head: world.head, merge },
    contract: world.contract,
    green: null,
    verification: null,
    viewOf: world.input().viewOf,
  });
  const runAgain = await world.run();
  assert.equal(localAgain.status, 'decided');
  if (localAgain.status !== 'decided') return;
  assert.notEqual(localAgain.digest, local.digest);
  assert.equal(runAgain.decision!.digest, localAgain.digest);
});

test('the claim 1 table holds unchanged in the run: missing verdicts, a later blocking round, a superseded contract', async (t) => {
  const missing = await queueWorld(t);
  assert.deepEqual(decisionCodes(await missing.run()), [
    ['assignment_missing', 'review'],
    ['assignment_missing', 'second-review'],
    ['verify_missing', null],
  ]);

  const blocking = await queueWorld(t);
  await bothReviews(blocking);
  await blocking.addVerdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES', job: 'job-2' });
  assert.deepEqual(decisionCodes(await blocking.run()), [
    ['changes_requested', 'review'],
    // The second review counts only beside a counted first review.
    ['first_review_missing', 'second-review'],
    ['verify_missing', null],
  ]);

  const superseded = await queueWorld(t);
  await bothReviews(superseded);
  // Revision 2 of the package adds a risk tag: the chosen revision 1 is no longer its contract.
  const first = contractHead();
  await storeContract(
    { ...superseded.repository.git, ref: CONTRACTS },
    { ...first, risks: ['regression', 'security'], revision: 2, previous: superseded.contract },
    ['Owner-One'],
  );
  const answer = await superseded.run();
  assert.equal(answer.contract, superseded.contract);
  assert.deepEqual(decisionCodes(answer), [
    ['contract_unauthorized', null],
    ['verify_missing', null],
  ]);
});

test('a base move inside a verdict view blocks it as stale; a move outside the view keeps it effective', async (t) => {
  // The reviews were made on the base before another delivery moved main.
  const inside = await queueWorld(t, { mainMove: { 'src/b.ts': 'export const b = 2;\n' } });
  await bothReviews(inside, { base: inside.before });
  assert.deepEqual(decisionCodes(await inside.run()), [
    ['first_review_missing', 'second-review'],
    ['record_stale', 'review'],
    ['record_stale', 'second-review'],
    ['verify_missing', null],
  ]);
  const outside = await queueWorld(t, { mainMove: { 'docs/other.md': 'another delivery\n' } });
  await bothReviews(outside, { base: outside.before });
  assert.deepEqual(decisionCodes(await outside.run()), [['verify_missing', null]]);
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

test('without a contract choice for H the run judges nothing; a choice for another head does not count', async (t) => {
  const world = await queueWorld(t, { choose: false });
  await bothReviews(world);
  const other = await writeContractChoice(world.repository.git, world.config, {
    repository: NAME,
    pullRequest: PULL,
    head: world.base,
    contract: world.contract,
  });
  assert.equal(other.status, 'written');
  const answer = await world.run();
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.decision, null);
  assert.deepEqual(codes(answer), ['contract_unchosen']);
  assert.equal(answer.contract, null);
});

test('records the reader refuses report nothing: a record of another repository', async (t) => {
  const world = await queueWorld(t);
  await world.addVerdict({ repository: 'temrax/other' });
  const answer = await world.run();
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.reasons[0]!.code, 'records_refused');
  assert.equal(answer.reasons[0]!.detail.code, 'foreign_record');
  assert.equal(answer.reasons[0]!.detail.ref, 'refs/temrax/verdicts');
  // A transport refusal is the run's too.
  const unfetched = await world.run({
    fetchRecords: async () => {
      throw new QueueRunSeamRefusal('listing_unreadable');
    },
  });
  assert.deepEqual(unfetched.reasons, [
    { code: 'records_unfetched', detail: { code: 'listing_unreadable' } },
  ]);
});

test('moving tips are judged again, at most three times; a fetch that saw the remote move counts as one', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const moved = (tips: readonly PublishedTip[]) =>
    tips.map((tip) =>
      tip.ref === 'refs/temrax/verdicts' ? { ...tip, commit: 'd'.repeat(40) } : tip,
    );
  let lists = 0;
  const once = await world.run({
    listRecords: async (refs) => {
      lists += 1;
      const tips = await tipsOf(world.repository.git, refs);
      return lists === 1 ? moved(tips) : tips;
    },
  });
  assert.equal(once.judgements, 2);
  assert.notEqual(once.decision, null);
  assert.deepEqual(once.reasons, []);

  const always = await world.run({
    listRecords: async (refs) => moved(await tipsOf(world.repository.git, refs)),
  });
  assert.equal(always.outcome, 'void');
  assert.equal(always.decision, null);
  assert.deepEqual(always.reasons, [{ code: 'not_current', detail: { judgements: 3 } }]);

  let fetches = 0;
  const remoteMoved = await world.run({
    fetchRecords: async (refs) => {
      fetches += 1;
      if (fetches === 1) throw new QueueRunSeamRefusal('remote_moved');
      return tipsOf(world.repository.git, refs);
    },
  });
  assert.equal(remoteMoved.judgements, 2);
  assert.notEqual(remoteMoved.decision, null);
});

test('a mixed rule change is judged and blocks, naming both sides; each side alone does not', async (t) => {
  const mixed = await queueWorld(t, {
    delivery: { 'scripts/ci/gate.ts': 'export {};\n', 'src/a.ts': 'export const a = 2;\n' },
  });
  await bothReviews(mixed);
  const answer = await mixed.run();
  assert.equal(answer.outcome, 'blocked');
  assert.deepEqual(answer.reasons, [
    { code: 'mixed_rule_change', detail: { rule: ['scripts/ci/gate.ts'], product: ['src/a.ts'] } },
  ]);
  assert.notEqual(answer.decision, null);

  const tool = await queueWorld(t, { delivery: { 'scripts/ci/gate.ts': 'export {};\n' } });
  const toolRun = await tool.run();
  assert.deepEqual(toolRun.content, { kind: 'rule', rule: ['scripts/ci/gate.ts'], product: [] });
  assert.ok(!codes(toolRun).includes('mixed_rule_change'));
  // Without the enforcing list the same script is product code: the list lives with the caller.
  const unlisted = await mixed.run({ enforcing: [] });
  assert.deepEqual(unlisted.content!.kind, 'product');
});

test('a base configuration that cannot be read reports nothing', async (t) => {
  const world = await queueWorld(t);
  const broken = world.repository.commitOn(world.base, { 'temrax.config.json': '{' }, 'Broken');
  const group = squash(world.repository, broken, world.head);
  const answer = await world.run({ base: broken, group } as Partial<QueueRunInput>);
  assert.equal(answer.outcome, 'void');
  assert.equal(answer.reasons[0]!.code, 'configuration_refused');
});

test('stage 1b: G’s judgement of V gives the run its verify input; a failed V leaves verify_missing', async (t) => {
  const world = await queueWorld(t);
  await bothReviews(world);
  const green = 'd'.repeat(64);
  const asked: unknown[] = [];
  const verified = (mode: 'observing' | 'required'): VerifyRunJudgement =>
    ({
      status: 'verified',
      digest: green,
      green: { mode, binding: { contract: world.contract } },
      steps: [],
      serverApproval: {},
    }) as unknown as VerifyRunJudgement;
  const answer = await world.run({
    serverVerify: async (subject) => {
      asked.push(subject);
      return verified('required');
    },
  });
  // The seam is asked once, for the bound subject.
  assert.deepEqual(asked, [
    {
      pullRequest: PULL,
      head: world.head,
      tree: world.repository.run('rev-parse', `${world.group}^{tree}`),
    },
  ]);
  assert.deepEqual(answer.verify, { status: 'verified', green });
  assert.deepEqual(decisionCodes(answer), []);
  assert.equal(answer.decision!.record.inputs.verify, green);
  // An observing V counts as observing, as a local green record does.
  const observing = await world.run({ serverVerify: async () => verified('observing') });
  assert.deepEqual(decisionCodes(observing), [['verify_observing', null]]);
  // Its twins: a failed, a refused and a stale judgement give verify_missing and name the cause.
  for (const judgement of [
    { status: 'failed' },
    { status: 'refused', code: 'plan_missing' },
    { status: 'confirmation_stale', detail: 'tree' },
  ] as const) {
    const failed = await world.run({ serverVerify: async () => judgement });
    assert.deepEqual(decisionCodes(failed), [['verify_missing', null]]);
    assert.deepEqual(failed.verify, judgement);
  }
  // Without the seam (no V planned) the run reports no judgement of V.
  assert.equal((await world.run()).verify, null);
});
