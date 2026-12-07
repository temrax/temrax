// Counter-test for the bound merge of `vcs-local`. The oracle below is written from the design note
// (docs/design/vcs-contracts.md, "Binding" and "Enqueued and merged") alone. It predicts the answer
// from facts read with the test's own Git calls, and the adapter has to agree on the outcome or
// refusal, the stored state and the value of `main`.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { AdapterRefusal } from '@temrax/core/vcs';
import { createLocalVcs, openLocalVcs } from '@temrax/vcs-local';

import { testGit } from '../../supervisor/test/support/real-git.ts';

type Adapter = Awaited<ReturnType<typeof createLocalVcs>>;
type StoredState = 'draft' | 'ready' | 'queued' | 'merged';
type SetupState = StoredState;
type MainOption = 'atBase' | 'moved' | 'unchanged';
type Shape = 'descends' | 'diverged';
type TreeChoice = 'right' | 'baseTree' | 'random';

const RANDOM_TREE = 'abcdef0123456789abcdef0123456789abcdef01';

const gitEnvironment: NodeJS.ProcessEnv = (() => {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.toUpperCase().startsWith('GIT_')) environment[name] = value;
  }
  const date = '2026-01-02T03:04:05Z';
  return {
    ...environment,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Counter Test',
    GIT_AUTHOR_EMAIL: 'counter@example.invalid',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'Counter Test',
    GIT_COMMITTER_EMAIL: 'counter@example.invalid',
    GIT_COMMITTER_DATE: date,
  };
})();

function git(repo: string, args: readonly string[], input?: string): string {
  return execFileSync(testGit, ['--git-dir', repo, ...args], {
    env: gitEnvironment,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync(
      testGit,
      ['--git-dir', repo, 'merge-base', '--is-ancestor', ancestor, descendant],
      {
        env: gitEnvironment,
        stdio: 'ignore',
      },
    );
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

function readMain(repo: string): string {
  return git(repo, ['rev-parse', 'refs/heads/main']);
}

function setMain(repo: string, commit: string): void {
  git(repo, ['update-ref', 'refs/heads/main', commit]);
}

// ---------------------------------------------------------------------------------------------
// Fixture: commits with different trees.
//   A -- B -- C        (A, B, C chain)
//   A -- D             (D is a sibling of B and C)
//   E                  (unrelated root), X (unrelated root, where main "moves" to)

interface World {
  readonly A: string;
  readonly B: string;
  readonly C: string;
  readonly D: string;
  readonly E: string;
  readonly X: string;
  readonly treeOfCommit: ReadonlyMap<string, string>;
}

function buildWorld(repo: string): World {
  const treeOfCommit = new Map<string, string>();
  const commit = (label: string, parent?: string): string => {
    const blob = git(repo, ['hash-object', '-w', '--stdin'], label);
    const tree = git(repo, ['mktree'], `100644 blob ${blob}\tfile.txt\n`);
    const made = git(repo, [
      'commit-tree',
      tree,
      ...(parent === undefined ? [] : ['-p', parent]),
      '-m',
      label,
    ]);
    treeOfCommit.set(made, tree);
    return made;
  };
  const A = commit('a');
  const B = commit('b', A);
  const C = commit('c', B);
  const D = commit('d', A);
  const E = commit('e');
  const X = commit('x');
  return { A, B, C, D, E, X, treeOfCommit };
}

interface Stored {
  readonly base: string;
  readonly head: string;
}

function storedFor(world: World, shape: Shape): Stored {
  return shape === 'descends' ? { base: world.A, head: world.C } : { base: world.B, head: world.D };
}

// ---------------------------------------------------------------------------------------------
// Oracle.

interface MergeCall {
  readonly id: number;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
}

interface MergeFacts {
  readonly queue: boolean;
  /** Stored state before the call; undefined when no such request exists. */
  readonly state: StoredState | undefined;
  readonly storedBase: string;
  readonly storedHead: string;
  readonly headTree: string;
  readonly baseIsAncestorOfHead: boolean;
  readonly main: string;
  readonly call: MergeCall;
}

type Prediction =
  | {
      readonly kind: 'ok';
      readonly outcome: string;
      readonly stateAfter: StoredState;
      readonly mainAfter: string;
    }
  | {
      readonly kind: 'refused';
      readonly reason: string;
      readonly stateAfter: StoredState | undefined;
      readonly mainAfter: string;
    };

const isObjectId = (value: string): boolean => /^[0-9a-f]{40}$/.test(value);
const isRequestNumber = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

function predictMerge(facts: MergeFacts): Prediction {
  const refuse = (reason: string): Prediction => ({
    kind: 'refused',
    reason,
    stateAfter: facts.state,
    mainAfter: facts.main,
  });
  const { call } = facts;
  // 1. input, then unknown request
  if (
    !isRequestNumber(call.id) ||
    !isObjectId(call.base) ||
    !isObjectId(call.head) ||
    !isObjectId(call.tree)
  ) {
    return refuse('invalid_input');
  }
  if (facts.state === undefined) return refuse('missing_pr');
  // 2. binding, in this order
  if (call.base !== facts.storedBase) return refuse('base_mismatch');
  if (call.head !== facts.storedHead) return refuse('head_mismatch');
  if (call.tree !== facts.headTree) return refuse('tree_mismatch');
  // 3. state
  if (facts.state === 'merged')
    return { kind: 'ok', outcome: 'merged', stateAfter: 'merged', mainAfter: facts.main };
  if (facts.state === 'queued')
    return { kind: 'ok', outcome: 'enqueued', stateAfter: 'queued', mainAfter: facts.main };
  if (facts.state !== 'ready') return refuse('wrong_state');
  // 4. target
  if (facts.main !== facts.storedBase) return refuse('stale_base');
  if (!facts.baseIsAncestorOfHead) return refuse('non_fast_forward');
  // 5. publication
  if (facts.queue)
    return { kind: 'ok', outcome: 'enqueued', stateAfter: 'queued', mainAfter: facts.main };
  return { kind: 'ok', outcome: 'merged', stateAfter: 'merged', mainAfter: facts.storedHead };
}

interface LandFacts {
  readonly state: StoredState | undefined;
  readonly storedBase: string;
  readonly storedHead: string;
  readonly baseIsAncestorOfHead: boolean;
  readonly main: string;
}

function predictLand(facts: LandFacts): Prediction {
  if (facts.state === undefined) {
    return { kind: 'refused', reason: 'missing_pr', stateAfter: undefined, mainAfter: facts.main };
  }
  if (facts.state !== 'queued') {
    return {
      kind: 'refused',
      reason: 'wrong_state',
      stateAfter: facts.state,
      mainAfter: facts.main,
    };
  }
  // The tree is the stored head's own tree and cannot differ, so only step 4 is observable.
  if (facts.main !== facts.storedBase) {
    return { kind: 'refused', reason: 'stale_base', stateAfter: 'ready', mainAfter: facts.main };
  }
  if (!facts.baseIsAncestorOfHead) {
    return {
      kind: 'refused',
      reason: 'non_fast_forward',
      stateAfter: 'ready',
      mainAfter: facts.main,
    };
  }
  return { kind: 'ok', outcome: 'merged', stateAfter: 'merged', mainAfter: facts.storedHead };
}

// ---------------------------------------------------------------------------------------------
// Harness.

interface Context {
  readonly vcs: Adapter;
  readonly repo: string;
  readonly world: World;
  readonly queue: boolean;
  nextId: number;
}

type Attempt = ({ readonly ok: unknown } | { readonly reason: string }) & {
  readonly refBefore: string;
  readonly stateBefore: string | undefined;
};

// The object the request ref names, or '' when there is none.
function readPullRef(repo: string, id: number): string {
  return git(repo, ['for-each-ref', '--format=%(objectname)', `refs/temrax/pulls/${id}`]).trim();
}

async function attempt(
  context: Context,
  id: number,
  call: () => Promise<unknown>,
): Promise<Attempt> {
  const refBefore = Number.isSafeInteger(id) && id > 0 ? readPullRef(context.repo, id) : '';
  // Read with Git, not through the adapter under test.
  const stateBefore = refBefore
    ? String(JSON.parse(git(context.repo, ['cat-file', 'blob', `${refBefore}:pr.json`])).state)
    : undefined;
  try {
    return { ok: await call(), refBefore, stateBefore };
  } catch (error) {
    if (error instanceof AdapterRefusal)
      return { reason: String(error.reason), refBefore, stateBefore };
    throw error;
  }
}

async function prepare(
  context: Context,
  id: number,
  stored: Stored,
  state: SetupState,
  main: MainOption,
): Promise<void> {
  const { vcs, repo, world, queue } = context;
  setMain(repo, stored.base);
  await vcs.openDraft({ id, base: stored.base, head: stored.head });
  if (state !== 'draft') await vcs.ready(id);
  if (state === 'merged' || state === 'queued') {
    await vcs.merge({ id, ...stored, tree: treeOf(world, stored.head) });
    if (state === 'merged' && queue) await vcs.land(id);
  }
  assert.equal((await vcs.read(id)).state, state, 'fixture: stored state before the call');
  if (main === 'atBase') setMain(repo, stored.base);
  if (main === 'moved') setMain(repo, world.X);
}

function treeOf(world: World, commit: string): string {
  const tree = world.treeOfCommit.get(commit);
  assert.notEqual(tree, undefined, 'fixture: known commit');
  return tree as string;
}

async function verify(
  context: Context,
  id: number,
  predicted: Prediction,
  actual: Attempt,
  okOutcome: (value: unknown) => string,
  stored?: Stored,
): Promise<void> {
  const { vcs, repo } = context;
  const actualResult = 'ok' in actual ? okOutcome(actual.ok) : `refused:${actual.reason}`;
  const predictedResult =
    predicted.kind === 'ok' ? predicted.outcome : `refused:${predicted.reason}`;
  const actualState = predicted.stateAfter === undefined ? undefined : (await vcs.read(id)).state;
  assert.deepEqual(
    { result: actualResult, state: actualState, main: readMain(repo) },
    { result: predictedResult, state: predicted.stateAfter, main: predicted.mainAfter },
  );
  // No call ever changes the stored base or head. A refusal that keeps the state does not even
  // rewrite the ref; only a stale `land` puts the request back to `ready`.
  const expected =
    stored === undefined || predicted.stateAfter === undefined
      ? undefined
      : { version: 1, id, base: stored.base, head: stored.head, state: predicted.stateAfter };
  if (expected !== undefined) assert.deepEqual(await vcs.read(id), expected, 'stored request');
  if (predicted.kind === 'refused' && predicted.stateAfter === actual.stateBefore)
    assert.equal(readPullRef(repo, id), actual.refBefore, 'a refusal leaves the request ref');
  if (predicted.kind === 'ok' && 'ok' in actual) {
    const pull = (actual.ok as { pull?: { state: string } }).pull;
    if (pull !== undefined) assert.equal(pull.state, predicted.stateAfter, 'state in the answer');
    if (pull !== undefined && expected !== undefined)
      assert.deepEqual(pull, expected, 'request in the answer');
  }
}

function observeMergeFacts(
  context: Context,
  stored: Stored,
  state: StoredState | undefined,
  call: MergeCall,
): MergeFacts {
  const { repo, world, queue } = context;
  return {
    queue,
    state,
    storedBase: stored.base,
    storedHead: stored.head,
    headTree: treeOf(world, stored.head),
    baseIsAncestorOfHead: isAncestor(repo, stored.base, stored.head),
    main: readMain(repo),
    call,
  };
}

// ---------------------------------------------------------------------------------------------
// Scenarios.

interface MergeScenario {
  readonly label: string;
  readonly state: SetupState;
  readonly shape: Shape;
  readonly base: 'right' | 'wrong';
  readonly head: 'right' | 'wrong';
  readonly tree: TreeChoice;
  readonly main: MainOption;
}

function scenario(
  label: string,
  overrides: Partial<Omit<MergeScenario, 'label'>> = {},
): MergeScenario {
  return {
    label,
    state: 'ready',
    shape: 'descends',
    base: 'right',
    head: 'right',
    tree: 'right',
    main: 'atBase',
    ...overrides,
  };
}

const sharedMergeScenarios: readonly MergeScenario[] = [
  scenario('ready, binding right, main at base'),
  scenario('ready, wrong base', { base: 'wrong' }),
  scenario('ready, wrong head', { head: 'wrong' }),
  scenario('ready, tree of the base', { tree: 'baseTree' }),
  scenario('ready, random tree', { tree: 'random' }),
  scenario('ready, wrong base and wrong head', { base: 'wrong', head: 'wrong' }),
  scenario('ready, wrong head and random tree', { head: 'wrong', tree: 'random' }),
  scenario('ready, wrong base and tree of the base', { base: 'wrong', tree: 'baseTree' }),
  scenario('ready, everything wrong', { base: 'wrong', head: 'wrong', tree: 'random' }),
  scenario('ready, main moved', { main: 'moved' }),
  scenario('ready, main moved and wrong base', { main: 'moved', base: 'wrong' }),
  scenario('ready, main moved and random tree', { main: 'moved', tree: 'random' }),
  scenario('ready, head does not descend from base', { shape: 'diverged' }),
  scenario('ready, diverged and main moved', { shape: 'diverged', main: 'moved' }),
  scenario('ready, diverged and wrong head', { shape: 'diverged', head: 'wrong' }),
  scenario('draft, binding right', { state: 'draft' }),
  scenario('draft, wrong base', { state: 'draft', base: 'wrong' }),
  scenario('draft, tree of the base', { state: 'draft', tree: 'baseTree' }),
  scenario('draft, main moved', { state: 'draft', main: 'moved' }),
  scenario('draft, diverged', { state: 'draft', shape: 'diverged' }),
  scenario('merged, repeat with the same binding', { state: 'merged', main: 'unchanged' }),
  scenario('merged, repeat with the same binding after main moved', {
    state: 'merged',
    main: 'moved',
  }),
  scenario('merged, repeat with a wrong head', {
    state: 'merged',
    head: 'wrong',
    main: 'unchanged',
  }),
  scenario('merged, repeat with a wrong tree', {
    state: 'merged',
    tree: 'random',
    main: 'unchanged',
  }),
  scenario('merged, repeat with a wrong base', {
    state: 'merged',
    base: 'wrong',
    main: 'unchanged',
  }),
];

const queuedMergeScenarios: readonly MergeScenario[] = [
  scenario('queued, repeat with the same binding', { state: 'queued', main: 'unchanged' }),
  scenario('queued, repeat with the same binding after main moved', {
    state: 'queued',
    main: 'moved',
  }),
  scenario('queued, repeat with a wrong head', {
    state: 'queued',
    head: 'wrong',
    main: 'unchanged',
  }),
  scenario('queued, repeat with a wrong tree', {
    state: 'queued',
    tree: 'baseTree',
    main: 'unchanged',
  }),
  scenario('queued, repeat with a wrong base', {
    state: 'queued',
    base: 'wrong',
    main: 'unchanged',
  }),
];

function callFor(world: World, stored: Stored, id: number, chosen: MergeScenario): MergeCall {
  const tree =
    chosen.tree === 'right'
      ? treeOf(world, stored.head)
      : chosen.tree === 'baseTree'
        ? treeOf(world, stored.base)
        : RANDOM_TREE;
  return {
    id,
    base: chosen.base === 'right' ? stored.base : world.E,
    head: chosen.head === 'right' ? stored.head : world.E,
    tree,
  };
}

interface LandScenario {
  readonly label: string;
  readonly state: SetupState;
  readonly main: MainOption;
}

const landScenariosQueueOn: readonly LandScenario[] = [
  { label: 'land queued, main unchanged', state: 'queued', main: 'unchanged' },
  { label: 'land queued, main moved', state: 'queued', main: 'moved' },
  { label: 'land ready', state: 'ready', main: 'atBase' },
  { label: 'land draft', state: 'draft', main: 'atBase' },
  { label: 'land merged', state: 'merged', main: 'unchanged' },
];

const landScenariosQueueOff: readonly LandScenario[] = [
  { label: 'land ready', state: 'ready', main: 'atBase' },
  { label: 'land draft', state: 'draft', main: 'atBase' },
];

const asLandOutcome = (value: unknown): string => {
  const outcome = (value as { outcome?: string } | undefined)?.outcome;
  return outcome === undefined ? 'merged' : outcome;
};
const asMergeOutcome = (value: unknown): string => String((value as { outcome: unknown }).outcome);

function defineSuite(mode: string, queue: boolean): void {
  // One repository per mode: its scenarios share `main`, so they run one after another.
  describe(`vcs-local counter-test, ${mode}`, { concurrency: false }, () => {
    let scratch = '';
    let context: Context;

    before(async () => {
      scratch = await mkdtemp(join(tmpdir(), 'temrax-counter-'));
      const repo = join(scratch, 'repo.git');
      const vcs = await createLocalVcs(repo, { queue });
      context = { vcs, repo, world: buildWorld(repo), queue, nextId: 1 };
    });

    after(async () => {
      await rm(scratch, { recursive: true, force: true });
    });

    const mergeScenarios = queue
      ? [...sharedMergeScenarios, ...queuedMergeScenarios]
      : sharedMergeScenarios;
    for (const chosen of mergeScenarios) {
      test(`merge: ${chosen.label}`, async () => {
        const id = context.nextId++;
        const stored = storedFor(context.world, chosen.shape);
        await prepare(context, id, stored, chosen.state, chosen.main);
        const call = callFor(context.world, stored, id, chosen);
        const predicted = predictMerge(observeMergeFacts(context, stored, chosen.state, call));
        const actual = await attempt(context, id, () => context.vcs.merge(call));
        await verify(context, id, predicted, actual, asMergeOutcome, stored);
      });
    }

    test('merge: malformed request number or object ids are invalid_input', async () => {
      const id = context.nextId++;
      const stored = storedFor(context.world, 'descends');
      await prepare(context, id, stored, 'ready', 'atBase');
      const right = {
        id,
        base: stored.base,
        head: stored.head,
        tree: treeOf(context.world, stored.head),
      };
      const malformed: readonly MergeCall[] = [
        { ...right, id: 0 },
        { ...right, id: -1 },
        { ...right, id: 1.5 },
        { ...right, id: 2 ** 53 },
        { ...right, base: right.base.toUpperCase() },
        { ...right, head: right.head.slice(0, 39) },
        { ...right, tree: 'g'.repeat(40) },
        { ...right, tree: '' },
      ];
      for (const call of malformed) {
        const predicted = predictMerge(observeMergeFacts(context, stored, 'ready', call));
        assert.equal(predicted.kind, 'refused');
        const actual = await attempt(context, id, () => context.vcs.merge(call));
        await verify(context, id, predicted, actual, asMergeOutcome, stored);
      }
    });

    test('merge: an unknown request is missing_pr', async () => {
      const id = context.nextId++;
      const stored = storedFor(context.world, 'descends');
      setMain(context.repo, stored.base);
      const call = {
        id,
        base: stored.base,
        head: stored.head,
        tree: treeOf(context.world, stored.head),
      };
      const predicted = predictMerge(observeMergeFacts(context, stored, undefined, call));
      const actual = await attempt(context, id, () => context.vcs.merge(call));
      await verify(context, id, predicted, actual, asMergeOutcome, stored);
    });

    for (const chosen of queue ? landScenariosQueueOn : landScenariosQueueOff) {
      test(`land: ${chosen.label}`, async () => {
        const id = context.nextId++;
        const stored = storedFor(context.world, 'descends');
        await prepare(context, id, stored, chosen.state, chosen.main);
        const predicted = predictLand({
          state: chosen.state,
          storedBase: stored.base,
          storedHead: stored.head,
          baseIsAncestorOfHead: isAncestor(context.repo, stored.base, stored.head),
          main: readMain(context.repo),
        });
        const actual = await attempt(context, id, () =>
          (context.vcs as unknown as { land(id: number): Promise<unknown> }).land(id),
        );
        await verify(context, id, predicted, actual, asLandOutcome, stored);
      });
    }

    test('land: an unknown request is missing_pr', async () => {
      const id = context.nextId++;
      const predicted = predictLand({
        state: undefined,
        storedBase: context.world.A,
        storedHead: context.world.C,
        baseIsAncestorOfHead: true,
        main: readMain(context.repo),
      });
      const actual = await attempt(context, id, () =>
        (context.vcs as unknown as { land(id: number): Promise<unknown> }).land(id),
      );
      await verify(context, id, predicted, actual, asLandOutcome);
    });

    test('a reopened adapter sees the stored state and, with a queue, still enqueues', async () => {
      const id = context.nextId++;
      const stored = storedFor(context.world, 'descends');
      await prepare(context, id, stored, 'ready', 'atBase');
      const reopened = await openLocalVcs(context.repo);
      const call = {
        id,
        base: stored.base,
        head: stored.head,
        tree: treeOf(context.world, stored.head),
      };
      const predicted = predictMerge(observeMergeFacts(context, stored, 'ready', call));
      const actual = await attempt(context, id, () => reopened.merge(call));
      await verify(context, id, predicted, actual, asMergeOutcome, stored);
    });
  });
}

describe('vcs-local bound merge against the oracle', { concurrency: true }, () => {
  defineSuite('queue off', false);
  defineSuite('queue on', true);
});
