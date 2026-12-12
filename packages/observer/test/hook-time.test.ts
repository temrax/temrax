import assert from 'node:assert/strict';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import { readObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import { analyze, defaultPredicate, journalLines } from '../src/index.ts';
import { event, sha256 } from './support/events.ts';

const session = sha256('hook-session');
const delivery = 'TOY.1';
const at = (second: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, second)).toISOString();
const turn = (second: number, edge: 'start' | 'end') =>
  readObserverEvent(
    JSON.stringify({
      schemaVersion: 3,
      kind: 'time_span',
      stream: 'operational',
      eventId: sha256(String(second)),
      occurredAt: at(second),
      observedAt: at(80),
      source: {
        adapter: 'claude-hook',
        adapterVersion: 1,
        formatVersion: '2',
        clientVersion: null,
      },
      context: { client: 'claude-code', session, worktree: sha256('folder') },
      payload: { span: sha256('turn'), edge, activity: 'work', waitReason: null, phase: 'turn' },
    }),
  );

function pair(
  phase: string,
  from: number,
  until: number,
  wait: 'ci' | 'slot' | null = null,
  unit = delivery,
) {
  const window = phase === 'delivery';
  const span = sha256(phase + from);
  return (['start', 'end'] as const).map((edge) =>
    event(
      'time_span',
      {
        span,
        phase,
        edge,
        ...(wait
          ? { activity: 'wait' as const, waitReason: wait }
          : { activity: 'work' as const, waitReason: null }),
      },
      {
        adapter: window ? 'git-work-window' : 'example-operation',
        at: at(edge === 'start' ? from : until),
        context: window ? { session, delivery: unit } : { delivery: unit },
      },
    ),
  );
}

function figures(extra: ObserverEvent[]) {
  const { lines, refused } = journalLines(
    null,
    [
      ...pair('delivery', 0, 60),
      turn(55, 'end'),
      turn(10, 'end'),
      turn(0, 'start'),
      turn(50, 'start'),
      ...pair('review', 10, 50, null, 'TOY.2'),
      ...extra,
    ],
    at(90),
    false,
  );
  assert.equal(refused, 0);
  return analyze({
    journalLines: lines,
    deliveries: [{ delivery, merges: [] }],
    attribution: { attributed: [] },
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: ['claude-hook'],
  }).deliveries[0]!;
}

test('two closed turns give 15 working seconds and 40 seconds between stop and prompt', () => {
  const alone = figures([]);
  assert.equal(alone.secondsByPhase.turn, 15);
  assert.deepEqual(alone.waitSecondsByReason, { owner: 40 });
  const edges = pair('review', 20, 35);
  const open = figures([edges[0]!]);
  assert.equal(open.openSpans, 1);
  assert.deepEqual(open.waitSecondsByReason, { owner: 10 });
  assert.equal(open.secondsByPhase.review, undefined);
  const review = figures(edges);
  assert.equal(review.openSpans, 0);
  assert.equal(review.secondsByPhase.turn, 15);
  assert.equal(review.secondsByPhase.review, 15);
  assert.deepEqual(review.waitSecondsByReason, { review: 15, owner: 25 });
});

test('intersecting review, CI and slot intervals consume each second of the gap once', () => {
  const result = figures([
    ...pair('review', 5, 20),
    ...pair('ci', 15, 30, 'ci'),
    ...pair('ci', 17, 24, 'ci'),
    ...pair('slot', 25, 35, 'slot'),
  ]);
  // Review covers [10,20), CI [20,30), slot [30,35), then input [35,50).
  assert.deepEqual(result.waitSecondsByReason, { review: 10, ci: 10, slot: 5, owner: 15 });
  assert.equal(result.secondsByPhase.ci, 22);
  assert.equal(result.secondsByPhase.slot, 10);
});
