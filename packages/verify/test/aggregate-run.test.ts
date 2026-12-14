// An aggregate run end to end (REQ-VERIFY-014): started on the owner's assignment, one verification
// of the whole window from the marker to the candidate, and the marker moved only by a green run
// that ran every group. Fixtures are invented.
import { configuration, approvedCases, exactInventory } from './support/failures.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { StackAdapter, StackResult } from '@temrax/core/evidence';
import {
  aggregateStatus,
  readGreenPointer,
  proposeFailures,
  finishAggregate,
  gitMarkerStore,
  readMarker,
  startAggregate,
} from '../src/index.ts';
import { recorded } from './support/verification-cases.ts';
import { decisions } from './support/approved.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';
import { buildStep, testStep, toyGroups } from './support/world.ts';

/**
 * The trusted adapter the planner asks for the breadth of the whole tree: the toy build step is its
 * fixed step, and every path affects the toy groups with their tests, beside `extra` groups (each
 * planned with a test step over its members, or a static check when it has none); `refused`
 * describes nothing.
 */
function planningAdapter(
  extra: readonly { group: string; members: string[] }[] = [],
  refused = false,
): StackAdapter {
  const unused = () => Promise.reject(new Error('not part of planning'));
  const groups = [
    { group: 'toy-alpha', members: ['toy/test/alpha.test.ts'] },
    { group: 'toy-beta', members: ['toy/test/beta.test.ts'] },
    ...extra,
  ];
  const drafts = new Map(toyGroups().map((group) => [group.group, group.steps]));
  return {
    layout: unused,
    inventory: unused,
    evidence: unused,
    async describe(): Promise<StackResult<'describe'>> {
      if (refused) return { outcome: 'refused', reason: 'unavailable' };
      return {
        outcome: 'answered',
        output: {
          adapter: 'toy-stack',
          adapterVersion: 1,
          pathClasses: ['source', 'test'],
          testKinds: ['unit'],
          runners: [{ runner: 'node', runnerVersion: 1 }],
          riskClasses: ['toy-risk'],
          fixed: [buildStep()],
        },
      };
    },
    async affected(): Promise<StackResult<'affected'>> {
      return {
        outcome: 'answered',
        output: {
          tests: groups.flatMap((group) =>
            group.members.map((path) => ({ path, testKind: 'unit' })),
          ),
          groups,
          unknown: [],
        },
      };
    },
    async steps(asked): Promise<StackResult<'steps'>> {
      return {
        outcome: 'answered',
        output: {
          steps: asked.flatMap(({ group, members }) =>
            (
              drafts.get(group) ??
              (members.length === 0
                ? [buildStep({ label: group, class: 'static', fixed: false, outputs: [] })]
                : [testStep(members[0]!, { members: [...members] })])
            ).map((step) => ({
              group,
              step,
              qualification: { outcome: 'qualified' as const, reason: null },
              listing: null,
              report: null,
            })),
          ),
        },
      };
    },
  };
}

const holder = { pid: 4343, created: '1' + '0'.repeat(17) };
const host = '3'.repeat(64);

async function aggregateWorld(
  context: Parameters<typeof verificationWorld>[0],
  mode?: 'required' | 'observing',
) {
  const world = await verificationWorld(
    context,
    mode ? { configuration, verify: { effectLevel: mode } } : {},
  );
  const { toy, base, head } = world.world;
  const repository = { repository: toy.repository, git: toy.git };
  const markers = gitMarkerStore({ ...repository, ref: 'refs/temrax/marker' });
  const start = (run: string) =>
    startAggregate({
      repository,
      markers,
      candidate: head,
      assignment: { candidate: head, since: base },
      run,
      holder,
      host,
    });
  return { world, repository, markers, start, base, head };
}

test('a green run over the whole window moves the marker to its candidate', async (t) => {
  const { world, repository, markers, start, base, head } = await aggregateWorld(t, 'observing');
  const answer = exactInventory(world);
  const approval = await world.approveCounted(answer);
  const run = 'a1'.repeat(16);
  const started = await start(run);
  assert.equal(started.outcome, 'started');
  if (started.outcome !== 'started') return;
  assert.equal(started.token.since, base);
  // The plan of the window: base = the marker's start, head = the candidate.
  const beta = world.stepOf('beta');
  const stale = { step: beta.id, member: beta.members[0]!, case: 'd'.repeat(64) };
  const verification = await world.verify(answer, approval.digest, passing(), undefined, run, {
    records: {
      basePlan: world.world.plan,
      contract: world.world.contract,
      approvals: world.world.store,
    },
    knownFailing: { ...approvedCases(world, beta, { failures: [stale] }), aggregate: true },
  });
  assert.equal(verification.execution?.outcome, 'executed');
  assert.deepEqual(verification.execution.observations, [
    { ...stale, observation: 'unmatched_case' },
  ]);
  const proposal = proposeFailures(started.token, verification);
  assert.equal(proposal?.base, head);
  assert.deepEqual(proposal?.failures, []);
  assert.equal(verification.result.verdict, 'passed');
  const end = await finishAggregate({
    markers,
    store: world.store,
    approvals: world.world.store,
    journal: world.journalRoot,
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    adapter: planningAdapter(),
    token: started.token,
    green: verification.green,
  });
  assert.deepEqual(end, { outcome: 'advanced', lastGreen: head });
  const marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [head, null]);
  const status = await aggregateStatus({ repository, markers, candidate: head, recommendAfter: 1 });
  assert.deepEqual([status.since, status.merges, status.recommended], [head, [], false]);
});

test('a single-user aggregate refuses an exclusion before execution and leaves the marker', async (t) => {
  const { world, markers, start } = await aggregateWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const { scaffold } = await world.approveCounted(answer);
  const narrowed = await world.world.approve(
    { decisions: decisions(scaffold, { 'toy-beta': 'exclude' }) },
    scaffold,
  );
  const run = 'b2'.repeat(16);
  const started = await start(run);
  assert.equal(started.outcome, 'started');
  if (started.outcome !== 'started') return;
  const verification = await world.verify(answer, narrowed, passing(), undefined, run);
  assert.equal(verification.result.verdict, 'blocked');
  assert.deepEqual(verification.admission, { outcome: 'refused', reason: 'unsupported_mode' });
  assert.equal(verification.execution, null);
  assert.equal(verification.green, null);
  assert.equal(readGreenPointer(world.journalRoot, run), null);
  const end = await finishAggregate({
    markers,
    store: world.store,
    approvals: world.world.store,
    journal: world.journalRoot,
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    adapter: planningAdapter(),
    token: started.token,
    green: verification.green,
  });
  assert.deepEqual(end, { outcome: 'kept', reason: 'not_green' });
  const marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [null, null]);
});

test('a green run whose plan misses part of the breadth of the whole tree leaves the marker', async (t) => {
  for (const [adapter, reason] of [
    [planningAdapter([{ group: 'toy-gamma', members: ['toy/test/gamma.test.ts'] }]), 'narrowed'],
    [
      planningAdapter([
        { group: 'toy-delta', members: ['toy/test/beta.test.ts', 'toy/test/delta.test.ts'] },
      ]),
      'narrowed',
    ],
    // A build or static check of a group without test members.
    [planningAdapter([{ group: 'toy-lint', members: [] }]), 'narrowed'],
    [planningAdapter([], true), 'breadth_unknown'],
  ] as const) {
    const { world, markers, start } = await aggregateWorld(t);
    const answer = inventoryAnswer(world.world.plan);
    const approval = await world.approveCounted(answer);
    const run = 'c3'.repeat(16);
    const started = await start(run);
    assert.equal(started.outcome, 'started');
    if (started.outcome !== 'started') return;
    const verification = await world.verify(answer, approval.digest, passing(), undefined, run);
    assert.equal(verification.result.verdict, 'passed');
    const end = await finishAggregate({
      markers,
      store: world.store,
      approvals: world.world.store,
      journal: world.journalRoot,
      repository: { repository: world.world.toy.repository, git: world.world.toy.git },
      adapter,
      token: started.token,
      green: verification.green,
    });
    assert.deepEqual(end, { outcome: 'kept', reason });
    const marker = (await readMarker(markers)).marker!;
    assert.deepEqual([marker.lastGreen, marker.running], [null, null]);
  }
});

test('an omission covers no obligation and leaves no green pointer in the journal', async (t) => {
  const { world, markers, start } = await aggregateWorld(t, 'required');
  const inventory = exactInventory(world);
  assert.equal(inventory.outcome, 'answered');
  const beta = world.stepOf('beta');
  const answer = {
    outcome: 'answered' as const,
    output: {
      steps: inventory.output.steps.map((entry) =>
        entry.step === beta.id
          ? entry
          : { step: entry.step, outcome: 'not_listable' as const, files: null },
      ),
    },
  };
  const { scaffold, digest } = await world.approveCounted(answer);
  // Every group runs, the beta group only for breadth: nothing protects a known-failing step there.
  const broadly = await world.world.approve(
    {
      decisions: decisions(scaffold).map((entry) =>
        entry.group === 'toy-beta' && entry.decision === 'run'
          ? { ...entry, reason: 'broad' }
          : entry,
      ),
    },
    scaffold,
  );
  const run = 'd4'.repeat(16);
  const started = await start(run);
  assert.equal(started.outcome, 'started');
  if (started.outcome !== 'started') return;
  // The beta step is on the known-failing list and nothing protects it: it is not run.
  const records = {
    basePlan: world.world.plan,
    contract: world.world.contract,
    approvals: world.world.store,
  };
  const verification = await world.verify(answer, broadly, passing(), undefined, run, {
    knownFailing: approvedCases(world, beta),
    records,
  });
  const result = await recorded(world, verification);
  assert.deepEqual(
    [result.verdict, result.reason, result.gateValid, verification.blocks],
    ['blocked', 'uncovered', false, true],
  );
  assert.deepEqual(result.counts, {
    obligations: 3,
    fresh: 2,
    reused: 0,
    passed: 2,
    failed: 0,
    blocked: 1,
    cases: 3,
  });
  assert.equal(verification.green, null);
  assert.equal(readGreenPointer(world.journalRoot, run), null);
  assert.equal(verification.execution?.outcome, 'executed');
  assert.deepEqual(
    verification.execution.obligations.find((row) => row.step === beta.id),
    { step: beta.id, outcome: 'known_failing' },
  );
  assert.deepEqual(verification.execution.observations, []);
  assert.ok(!world.witnessed.some((call) => call.member === 'beta'), 'beta never ran');
  const end = await finishAggregate({
    markers,
    store: world.store,
    approvals: world.world.store,
    journal: world.journalRoot,
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    adapter: planningAdapter(),
    token: started.token,
    green: verification.green,
  });
  assert.deepEqual(end, { outcome: 'kept', reason: 'not_green' });
  // The affected twin reads the same journal for its unlistable step and covers all three.
  const later = 'e5'.repeat(16);
  const full = await world.verify(answer, digest, passing(), undefined, later, {
    knownFailing: approvedCases(world, beta),
    records,
  });
  assert.deepEqual(
    [full.result.verdict, full.result.gateValid, full.result.counts.fresh],
    ['passed', true, 3],
  );
  assert.ok(full.green);
  assert.equal(readGreenPointer(world.journalRoot, later), full.green);
  assert.equal((await readMarker(markers)).marker!.lastGreen, null);
});
