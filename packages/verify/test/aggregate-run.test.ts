// An aggregate run end to end (REQ-VERIFY-014): started on the owner's assignment, one verification
// of the whole window from the marker to the candidate, and the marker moved only by a green run
// that ran every group. Fixtures are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { StackAdapter, StackResult } from '@temrax/core/evidence';
import {
  aggregateStatus,
  finishAggregate,
  gitMarkerStore,
  readMarker,
  startAggregate,
} from '../src/index.ts';
import { decisions } from './support/approved.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';

/**
 * The trusted adapter asked for the breadth: its answer for every path of the tree names the toy
 * groups with their tests, and `extra` groups beside them; `refused` answers nothing.
 */
function broadAdapter(
  extra: readonly { group: string; members: string[] }[] = [],
  refused = false,
): StackAdapter {
  const unused = () => Promise.reject(new Error('only affected is asked'));
  return {
    describe: unused,
    layout: unused,
    steps: unused,
    inventory: unused,
    evidence: unused,
    async affected(): Promise<StackResult<'affected'>> {
      if (refused) return { outcome: 'refused', reason: 'unavailable' };
      const groups = [
        { group: 'toy-alpha', members: ['toy/test/alpha.test.ts'] },
        { group: 'toy-beta', members: ['toy/test/beta.test.ts'] },
        ...extra,
      ];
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
  };
}

const holder = { pid: 4343, created: '1' + '0'.repeat(17) };
const host = '3'.repeat(64);

async function aggregateWorld(context: Parameters<typeof verificationWorld>[0]) {
  const world = await verificationWorld(context);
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
  const { world, repository, markers, start, base, head } = await aggregateWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const run = 'a1'.repeat(16);
  const started = await start(run);
  assert.equal(started.outcome, 'started');
  if (started.outcome !== 'started') return;
  assert.equal(started.token.since, base);
  // The plan of the window: base = the marker's start, head = the candidate.
  const verification = await world.verify(answer, approval.digest, passing(), undefined, run);
  assert.equal(verification.result.verdict, 'passed');
  const end = await finishAggregate({
    markers,
    store: world.store,
    approvals: world.world.store,
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    adapter: broadAdapter(),
    token: started.token,
    green: verification.green,
  });
  assert.deepEqual(end, { outcome: 'advanced', lastGreen: head });
  const marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [head, null]);
  const status = await aggregateStatus({ repository, markers, candidate: head, recommendAfter: 1 });
  assert.deepEqual([status.since, status.merges, status.recommended], [head, [], false]);
});

test('a green run whose approval excluded a group checked less than the window: the marker stays', async (t) => {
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
  assert.equal(verification.result.verdict, 'passed');
  const end = await finishAggregate({
    markers,
    store: world.store,
    approvals: world.world.store,
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    adapter: broadAdapter(),
    token: started.token,
    green: verification.green,
  });
  assert.deepEqual(end, { outcome: 'kept', reason: 'narrowed' });
  const marker = (await readMarker(markers)).marker!;
  assert.deepEqual([marker.lastGreen, marker.running], [null, null]);
});

test('a green run whose plan misses part of the breadth of the whole tree leaves the marker', async (t) => {
  for (const [adapter, reason] of [
    [broadAdapter([{ group: 'toy-gamma', members: ['toy/test/gamma.test.ts'] }]), 'narrowed'],
    [
      broadAdapter([
        { group: 'toy-delta', members: ['toy/test/beta.test.ts', 'toy/test/delta.test.ts'] },
      ]),
      'narrowed',
    ],
    [broadAdapter([], true), 'breadth_unknown'],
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
