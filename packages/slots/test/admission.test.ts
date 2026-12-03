import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSlotState, type LoadHold, type WindowHold } from '@temrax/schema/slot-state';
import {
  admit,
  capacityFor,
  dequeue,
  earlierThan,
  emptyState,
  enqueue,
  freeSlots,
  reapEntries,
} from '../src/admission.ts';
import { acquisition, invented, record } from './support/world.ts';

const at = '2026-01-01T00:00:00.000Z';
const later = '2026-01-01T01:00:00.000Z';
function loadHold(n: number, slots: number[]): LoadHold {
  return {
    acquisition: acquisition(n),
    holder: invented(100 + n),
    label: 'toy',
    slots,
    acquiredAt: at,
    deadline: later,
    job: null,
    leases: [],
    cancel: null,
  };
}
function windowHold(n: number): WindowHold {
  const { slots: _slots, ...hold } = loadHold(n, [1]);
  return hold;
}
const valid = (state: unknown) => parseSlotState(JSON.stringify(state));

test('a load request takes free numbers within its own N and never beside the window', () => {
  const two = { request: 'load', lanes: 1 } as const;
  assert.deepEqual(capacityFor(emptyState, two, 2), [1]);
  assert.deepEqual(capacityFor(record({ load: [loadHold(1, [1])] }), two, 2), [2]);
  assert.equal(capacityFor(record({ load: [loadHold(1, [1]), loadHold(2, [2])] }), two, 2), null);
  assert.equal(capacityFor(record({ window: windowHold(1) }), two, 2), null);
  // Lanes count: two lanes need two free numbers and room in N.
  assert.equal(
    capacityFor(record({ load: [loadHold(1, [1])] }), { request: 'load', lanes: 2 }, 2),
    null,
  );
  assert.deepEqual(capacityFor(emptyState, { request: 'load', lanes: 2 }, 3), [1, 2]);
  // A hold taken under a larger N elsewhere still counts against this contender's N.
  assert.equal(capacityFor(record({ load: [loadHold(1, [3]), loadHold(2, [1])] }), two, 2), null);
  assert.deepEqual(freeSlots(record({ load: [loadHold(1, [2])] }), 3), [1, 3]);
});

test('the window needs no hold at all and load slots need no window', () => {
  const exclusive = { request: 'exclusive' } as const;
  assert.equal(capacityFor(emptyState, exclusive, 2), 'window');
  assert.equal(capacityFor(record({ load: [loadHold(1, [1])] }), exclusive, 2), null);
  assert.equal(capacityFor(record({ window: windowHold(1) }), exclusive, 2), null);
});

test('arrival order is the revision of the queuing write and earlier contenders are listed', () => {
  const base = { holder: invented(7), label: 'toy', arrivedAt: at, deadline: later };
  const first = enqueue(emptyState, {
    ...base,
    acquisition: acquisition(1),
    request: 'exclusive',
  } as never);
  const second = enqueue(first, {
    ...base,
    acquisition: acquisition(2),
    request: 'load',
    lanes: 1,
  } as never);
  valid(second);
  assert.deepEqual(
    second.waiting.map((contender) => contender.arrival),
    [1, 2],
  );
  assert.equal(second.revision, 2);
  assert.deepEqual(
    earlierThan(second, acquisition(2)).map((c) => c.acquisition),
    [acquisition(1)],
  );
  assert.equal(earlierThan(second, acquisition(1)).length, 0);
  assert.equal(earlierThan(second, acquisition(9)).length, 2, 'a newcomer comes after everyone');
  const admitted = admit(second, windowHold(1), 'window');
  valid(admitted);
  assert.deepEqual(
    admitted.waiting.map((c) => c.acquisition),
    [acquisition(2)],
  );
  assert.equal(dequeue(admitted, acquisition(1)), null);
  assert.equal(dequeue(admitted, acquisition(2))?.waiting.length, 0);
});

test('reap removes only entries still present with the same holder and keeps a bounded list', () => {
  const state = record({ load: [loadHold(1, [1]), loadHold(2, [2])], revision: 4 });
  const entry = (n: number, pid = 100 + n) => ({
    acquisition: acquisition(n),
    entry: 'load' as const,
    holder: invented(pid),
    reapedAt: later,
    reason: 'holder_ended' as const,
  });
  const next = reapEntries(state, [entry(1), entry(2, 999), entry(3)])!;
  valid(next);
  assert.deepEqual(
    next.load.map((hold) => hold.acquisition),
    [acquisition(2)],
  );
  assert.deepEqual(
    next.reaped.map((item) => item.acquisition),
    [acquisition(1)],
  );
  assert.equal(reapEntries(next, [entry(1)]), null);
  let many = record({});
  for (let n = 1; n <= 300; n++)
    many = reapEntries(record({ ...many, load: [loadHold(n, [1])] }), [entry(n)])!;
  assert.equal(many.reaped.length, 256);
  assert.equal(many.reaped[0]!.acquisition, acquisition(45));
  valid(many);
});
