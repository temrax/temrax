// Counter-test of row M7.6e: job P resolves the subject of a merge queue run, the pull request, its
// head H, the tree of the group commit Q and the chosen contract, from Q and its base B. An oracle
// written apart from the implementation, from the resolution table alone, decides every scenario
// from its declared facts: the first step that fails names the refusal, the entry is read once and
// only past the subject checks, the later seams are reached only by the steps before them, and only
// a run through every step resolves. On the same seams G's queue run must agree: P's refusal is G's
// first reason with no decision, and P's subject is the one G's decision binds. Repositories,
// entries, records and accounts are invented.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  judgeQueueRun,
  QueueRunSeamRefusal,
  resolveQueueSubject,
  writeContractChoice,
  type EntryRead,
  type QueueRunAnswer,
  type QueueRunReasonCode,
  type QueueSubjectAnswer,
} from '../src/index.ts';
import { ENTRY, NAME, PULL, queueWorld, squash, tipsOf } from './support/queue-run-world.ts';

/** How Q stands to B and to the head the entry names. */
type GroupForm =
  /** The merge tree of B and the head, with B as its one parent: what the queue builds. */
  | 'squash'
  /** A merge commit of the head onto B: two parents. */
  | 'merge'
  /** A squash whose one parent is the head, not B. */
  | 'other_base'
  /** One parent B, but a tree that is not the merge of B and the head. */
  | 'other_tree'
  /** No object of the repository. */
  | 'unknown'
  /** A tree of the repository, not a commit. */
  | 'tree_id';
type BaseForm = 'base' | 'broken_config' | 'unknown' | 'tree_id';
/** H, a second head H2 whose squash is Q, or a head the repository never receives. */
type HeadForm = 'H' | 'H2' | 'absent';
type MergeForm = 'git' | 'conflict' | 'refused' | 'wrong_tree';
type FetchAnswer = 'tips' | 'remote_moved' | 'listing_unreadable' | 'transport_failed';

interface Scenario {
  readonly name: string;
  readonly groupFetch?: 'done' | 'refused';
  readonly group?: GroupForm;
  readonly base?: BaseForm;
  readonly entry?: EntryRead['outcome'];
  readonly pull?: number;
  readonly head?: HeadForm;
  readonly headFetch?: 'done' | 'refused';
  readonly merge?: MergeForm;
  /** The answers of the successive record fetches; past the list, the tips. */
  readonly fetches?: readonly FetchAnswer[];
}

type Facts = Required<Omit<Scenario, 'name'>>;

/** The published stores of the world a scenario runs in. */
interface Stores {
  readonly choice: 'for_H' | 'none' | 'for_another_head';
  readonly records: 'clean' | 'foreign';
}

function factsOf(scenario: Scenario): Facts {
  return {
    groupFetch: scenario.groupFetch ?? 'done',
    group: scenario.group ?? 'squash',
    base: scenario.base ?? 'base',
    entry: scenario.entry ?? 'current',
    pull: scenario.pull ?? PULL,
    head: scenario.head ?? 'H',
    headFetch: scenario.headFetch ?? 'done',
    merge: scenario.merge ?? 'git',
    fetches: scenario.fetches ?? [],
  };
}

// The oracle.

type Outcome = 'resolved' | QueueRunReasonCode;

/** The resolution table's step numbers. */
const ENTRY_STEP = 3;
const HEAD_STEP = 4;
const MERGE_STEP = 5;
/** Fetches of the records in all before moving tips give up. */
const MOST_RECORD_FETCHES = 3;

interface Expectation {
  readonly outcome: Outcome;
  /** The step the resolution ended at: the failing one, or 9 when every step passed. */
  readonly step: number;
  readonly recordFetches: number;
}

const notCommits: ReadonlySet<string> = new Set(['unknown', 'tree_id']);

/** The resolution table, read from the declared facts only. */
function expectedResolution(scenario: Scenario, stores: Stores): Expectation {
  const facts = factsOf(scenario);
  let recordFetches = 0;
  const end = (outcome: Outcome, step: number): Expectation => ({ outcome, step, recordFetches });
  if (facts.groupFetch === 'refused' || notCommits.has(facts.group) || notCommits.has(facts.base))
    return end('subject_unreadable', 1);
  if (facts.group === 'merge' || facts.group === 'other_base') return end('subject_parents', 2);
  if (facts.entry !== 'current') return end(`entry_${facts.entry}` as const, ENTRY_STEP);
  if (facts.headFetch === 'refused' || facts.head === 'absent')
    return end('head_unfetched', HEAD_STEP);
  if (facts.merge !== 'git' || facts.group === 'other_tree') return end('tree_differs', MERGE_STEP);
  if (facts.base === 'broken_config') return end('configuration_refused', 6);
  for (;;) {
    const answer = facts.fetches[recordFetches] ?? 'tips';
    recordFetches += 1;
    if (answer === 'tips') break;
    if (answer !== 'remote_moved') return end('records_unfetched', 7);
    if (recordFetches === MOST_RECORD_FETCHES) return end('not_current', 7);
  }
  if (stores.records === 'foreign') return end('records_refused', 8);
  const chosen = stores.choice === 'for_H' && facts.head === 'H' && facts.pull === PULL;
  return end(chosen ? 'resolved' : 'contract_unchosen', 9);
}

// The scenarios.

const moved = (times: number): FetchAnswer[] => Array.from({ length: times }, () => 'remote_moved');

/** Every row of the table, and pairs of failing steps where the earlier one must decide. */
const withChoiceClean: readonly Scenario[] = [
  { name: 'a squash of H onto B with a current entry resolves' },
  { name: 'a refused fetch of the group commit', groupFetch: 'refused' },
  { name: 'a group commit that is no object of the repository', group: 'unknown' },
  { name: 'a group commit that names a tree', group: 'tree_id' },
  { name: 'a base that is no object of the repository', base: 'unknown' },
  { name: 'a base that names a tree', base: 'tree_id' },
  { name: 'a group that is a merge commit of H onto B', group: 'merge' },
  { name: 'a group squashed onto another base', group: 'other_base' },
  { name: 'a stale entry', entry: 'stale' },
  { name: 'a refused entry', entry: 'refused' },
  { name: 'an unreadable entry', entry: 'unreadable' },
  { name: 'a refused fetch of H', headFetch: 'refused' },
  { name: 'a head that is still absent after its fetch', head: 'absent' },
  { name: 'a merge of H onto B that conflicts', merge: 'conflict' },
  { name: 'a refused merge seam', merge: 'refused' },
  { name: 'a merge seam that answers another tree', merge: 'wrong_tree' },
  { name: 'a group with parent B and another tree', group: 'other_tree' },
  { name: 'a broken configuration at B', base: 'broken_config' },
  { name: 'a refused record fetch', fetches: ['listing_unreadable'] },
  { name: 'the remote moved twice, then the tips', fetches: moved(2) },
  { name: 'the remote moved three times', fetches: moved(3) },
  { name: 'the remote moved four times, judged after three', fetches: moved(4) },
  {
    name: 'the remote moved once, then a listing refusal',
    fetches: [...moved(1), 'listing_unreadable'],
  },
  {
    name: 'the remote moved twice, then a transport refusal',
    fetches: [...moved(2), 'transport_failed'],
  },
  { name: 'an entry for another pull request at H has no choice', pull: PULL + 1 },
  { name: 'an entry for a second head H2 has no choice', head: 'H2' },
  // Two failing steps: the earlier decides.
  { name: 'a refused fetch of a merge commit group', groupFetch: 'refused', group: 'merge' },
  { name: 'an unknown base and a stale entry', base: 'unknown', entry: 'stale' },
  { name: 'an unknown group and a broken configuration', group: 'unknown', base: 'broken_config' },
  { name: 'a merge commit group and an unreadable entry', group: 'merge', entry: 'unreadable' },
  { name: 'a group on another base and an absent head', group: 'other_base', head: 'absent' },
  { name: 'a refused entry and a refused fetch of H', entry: 'refused', headFetch: 'refused' },
  {
    name: 'an unreadable entry and a broken configuration',
    entry: 'unreadable',
    base: 'broken_config',
  },
  { name: 'a refused fetch of H and a conflicting merge', headFetch: 'refused', merge: 'conflict' },
  { name: 'an absent head and a broken configuration', head: 'absent', base: 'broken_config' },
  {
    name: 'a conflicting merge and a broken configuration',
    merge: 'conflict',
    base: 'broken_config',
  },
  {
    name: 'another tree and a remote that moved three times',
    group: 'other_tree',
    fetches: moved(3),
  },
  {
    name: 'a broken configuration and a refused record fetch',
    base: 'broken_config',
    fetches: ['listing_unreadable'],
  },
  { name: 'another merge tree for H2 without a choice', head: 'H2', merge: 'wrong_tree' },
];

/** The same world after a verdict record of another repository was published. */
const withChoiceForeign: readonly Scenario[] = [
  { name: 'a verdict record of another repository' },
  { name: 'a refused fetch of H and a foreign record', headFetch: 'refused' },
  { name: 'a stale entry and a foreign record', entry: 'stale' },
  { name: 'a broken configuration and a foreign record', base: 'broken_config' },
  { name: 'the remote moved three times and a foreign record', fetches: moved(3) },
  { name: 'a listing refusal and a foreign record', fetches: ['listing_unreadable'] },
  { name: 'the remote moved twice, then the tips, and a foreign record', fetches: moved(2) },
  { name: 'a foreign record and no choice for another pull request', pull: PULL + 1 },
];

/** A world where no contract was chosen at all. */
const withoutChoice: readonly Scenario[] = [
  { name: 'no choice for any head' },
  { name: 'a stale entry and no choice', entry: 'stale' },
  { name: 'a conflicting merge and no choice', merge: 'conflict' },
  { name: 'the remote moved three times and no choice', fetches: moved(3) },
  { name: 'the remote moved once, then the tips, and no choice', fetches: moved(1) },
];

/** The same world after a choice for another head of the pull request was published. */
const withChoiceForAnotherHead: readonly Scenario[] = [
  { name: 'only a choice for another head' },
  {
    name: 'a merge commit group, an unreadable entry and only a choice for another head',
    group: 'merge',
    entry: 'unreadable',
  },
  {
    name: 'a refused record fetch and only a choice for another head',
    fetches: ['transport_failed'],
  },
];

// The world and the seams.

type World = Awaited<ReturnType<typeof queueWorld>>;
type Commits = ReturnType<typeof commitsOf>;

/** The bases, heads and group commits a world offers its scenarios, each built once. */
function commitsOf(world: World) {
  const { repository } = world;
  const treeOf = (commit: string) => repository.run('rev-parse', `${commit}^{tree}`);
  const broken = repository.commitOn(world.base, { 'temrax.config.json': '{' }, 'Broken');
  const bases: Readonly<Record<BaseForm, string>> = {
    base: world.base,
    broken_config: broken,
    unknown: 'c'.repeat(40),
    tree_id: treeOf(world.base),
  };
  const second = repository.commitOn(world.base, { 'src/b.ts': 'export const b = 2;\n' }, 'H2');
  const heads: Readonly<Record<HeadForm, string>> = {
    H: world.head,
    H2: second,
    absent: 'e'.repeat(40),
  };
  const built = new Map<string, string>();
  const once = (key: string, build: () => string): string => {
    const known = built.get(key);
    if (known !== undefined) return known;
    const commit = build();
    built.set(key, commit);
    return commit;
  };
  const squashOf = (base: string, head: string) =>
    once(`squash ${base} ${head}`, () => squash(repository, base, head));
  const groupOf = (form: GroupForm, baseForm: BaseForm, headForm: HeadForm): string => {
    // A base that is no commit stands for the world's base in Q's history, and an absent head for
    // H in Q's tree: those scenarios end before Q's tree matters.
    const base = notCommits.has(baseForm) ? world.base : bases[baseForm];
    const head = headForm === 'absent' ? world.head : heads[headForm];
    const squashed = squashOf(base, head);
    switch (form) {
      case 'squash':
        return squashed;
      case 'merge':
        return once(`merge ${base} ${head}`, () => repository.mergeOf(base, head));
      case 'other_base':
        return squashOf(head, head);
      case 'other_tree':
        return once(`other ${base} ${head}`, () => {
          const more = repository.commitOn(squashed, { 'src/extra.ts': 'export {};\n' }, 'More');
          return repository.run('commit-tree', treeOf(more), '-p', base, '-m', 'Delivery');
        });
      case 'unknown':
        return 'f'.repeat(40);
      case 'tree_id':
        return treeOf(squashed);
    }
  };
  return { bases, heads, groupOf, treeOf, baseTree: treeOf(world.base) };
}

function entryReadOf(facts: Facts, head: string): EntryRead {
  switch (facts.entry) {
    case 'current':
      return { outcome: 'current', entry: { entry: ENTRY, pull: facts.pull, head } };
    case 'stale':
      return { outcome: 'stale', reason: 'base_moved' };
    case 'refused':
      return { outcome: 'refused', reason: 'group_not_single' };
    case 'unreadable':
      return { outcome: 'unreadable', code: 'platform_unavailable' };
  }
}

/** A fresh input for one run of the scenario, with a log of what the run asked its seams. */
function scriptedInput(world: World, commits: Commits, scenario: Scenario) {
  const facts = factsOf(scenario);
  const base = commits.bases[facts.base];
  const head = commits.heads[facts.head];
  const group = commits.groupOf(facts.group, facts.base, facts.head);
  const read = entryReadOf(facts, head);
  const gitMerge = world.input().mergeTree;
  const log = {
    entryArguments: [] as unknown[],
    fetched: [] as string[],
    merged: [] as string[][],
    recordFetches: 0,
  };
  const input = world.input({
    base,
    group,
    entry: async (expected) => {
      log.entryArguments.push(expected);
      return read;
    },
    fetchCommit: async (commit) => {
      log.fetched.push(commit);
      const refused =
        (commit === group && facts.groupFetch === 'refused') ||
        (commit === head && facts.headFetch === 'refused');
      if (refused) throw new QueueRunSeamRefusal('fetch_failed');
    },
    mergeTree: async (left, right) => {
      log.merged.push([left, right]);
      if (facts.merge === 'conflict') return { conflict: true };
      if (facts.merge === 'refused') throw new QueueRunSeamRefusal('git_failed');
      if (facts.merge === 'wrong_tree') return { tree: commits.baseTree };
      return gitMerge(left, right);
    },
    fetchRecords: async (refs) => {
      const answer = facts.fetches[log.recordFetches] ?? 'tips';
      log.recordFetches += 1;
      if (answer !== 'tips') throw new QueueRunSeamRefusal(answer);
      return tipsOf(world.repository.git, refs);
    },
  });
  return { input, log, base, group, head, pull: facts.pull };
}

// The checks.

/** What P answered and asked of its seams, in the oracle's terms. */
function observed(answer: QueueSubjectAnswer, run: ReturnType<typeof scriptedInput>) {
  return {
    outcome: answer.outcome === 'resolved' ? 'resolved' : answer.reason.code,
    subject: answer.outcome === 'resolved' ? answer.subject : null,
    entryReads: run.log.entryArguments.length,
    entryArguments: run.log.entryArguments.filter((expected) => expected !== undefined),
    fetched: run.log.fetched,
    merged: run.log.merged,
    recordFetches: run.log.recordFetches,
  };
}

/** What the oracle expects P to answer and ask, for the same run. */
function expected(
  expectation: Expectation,
  run: ReturnType<typeof scriptedInput>,
  world: World,
  commits: Commits,
) {
  const subject =
    expectation.outcome === 'resolved'
      ? {
          pullRequest: run.pull,
          head: run.head,
          tree: commits.treeOf(run.group),
          contract: world.contract,
        }
      : null;
  return {
    outcome: expectation.outcome,
    subject,
    entryReads: expectation.step >= ENTRY_STEP ? 1 : 0,
    entryArguments: [],
    fetched: expectation.step >= HEAD_STEP ? [run.group, run.head] : [run.group],
    merged: expectation.step >= MERGE_STEP ? [[run.base, run.head]] : [],
    recordFetches: expectation.recordFetches,
  };
}

/** G's answer in the terms of P's: its first reason and no decision, or the subject it binds. */
function queueRunView(answer: QueueSubjectAnswer, run: QueueRunAnswer) {
  if (answer.outcome === 'refused') {
    const first = run.reasons[0];
    return {
      reason: first === undefined ? null : { code: first.code, detail: first.detail },
      decided: run.decision !== null,
    };
  }
  const bound = run.decision?.record.subject;
  return {
    subject:
      bound === undefined
        ? null
        : {
            pullRequest: bound.pullRequest,
            head: bound.head,
            tree: bound.tree,
            contract: run.contract,
          },
    decided: run.decision !== null,
  };
}

function subjectView(answer: QueueSubjectAnswer) {
  if (answer.outcome === 'refused')
    return { reason: { code: answer.reason.code, detail: answer.reason.detail }, decided: false };
  return { subject: answer.subject, decided: true };
}

async function checkScenarios(
  t: TestContext,
  world: World,
  commits: Commits,
  stores: Stores,
  scenarios: readonly Scenario[],
): Promise<void> {
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const expectation = expectedResolution(scenario, stores);
      const run = scriptedInput(world, commits, scenario);
      const answer = await resolveQueueSubject(run.input);
      assert.deepEqual(observed(answer, run), expected(expectation, run, world, commits));
      const queueRun = await judgeQueueRun(scriptedInput(world, commits, scenario).input);
      assert.deepEqual(queueRunView(answer, queueRun), subjectView(answer));
    });
  }
}

const tableRows: readonly Outcome[] = [
  'subject_unreadable',
  'subject_parents',
  'entry_stale',
  'entry_refused',
  'entry_unreadable',
  'head_unfetched',
  'tree_differs',
  'configuration_refused',
  'records_unfetched',
  'not_current',
  'records_refused',
  'contract_unchosen',
  'resolved',
];

test('the scenarios reach every row of the resolution table', () => {
  const reached = new Set<Outcome>();
  const phases: [Stores, readonly Scenario[]][] = [
    [{ choice: 'for_H', records: 'clean' }, withChoiceClean],
    [{ choice: 'for_H', records: 'foreign' }, withChoiceForeign],
    [{ choice: 'none', records: 'clean' }, withoutChoice],
    [{ choice: 'for_another_head', records: 'clean' }, withChoiceForAnotherHead],
  ];
  for (const [stores, scenarios] of phases)
    for (const scenario of scenarios) reached.add(expectedResolution(scenario, stores).outcome);
  assert.deepEqual([...reached].sort(), [...tableRows].sort());
});

test('with a choice for H, P follows the table step by step and G agrees with P', async (t) => {
  const world = await queueWorld(t);
  const commits = commitsOf(world);
  await checkScenarios(t, world, commits, { choice: 'for_H', records: 'clean' }, withChoiceClean);
  await world.addVerdict({ repository: 'temrax/other' });
  const foreign = { choice: 'for_H', records: 'foreign' } as const;
  await checkScenarios(t, world, commits, foreign, withChoiceForeign);
});

test('without a choice for H, P refuses as the table says and G agrees with P', async (t) => {
  const world = await queueWorld(t, { choose: false });
  const commits = commitsOf(world);
  await checkScenarios(t, world, commits, { choice: 'none', records: 'clean' }, withoutChoice);
  const other = await writeContractChoice(world.repository.git, world.config, {
    repository: NAME,
    pullRequest: PULL,
    head: world.base,
    contract: world.contract,
  });
  assert.equal(other.status, 'written');
  await checkScenarios(
    t,
    world,
    commits,
    { choice: 'for_another_head', records: 'clean' },
    withChoiceForAnotherHead,
  );
});
