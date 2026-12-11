import assert from 'node:assert/strict';
import test from 'node:test';
import { githubPullSource, readTelemetryRecord } from '../src/index.ts';
import { eventsOf, observedAt, recordOf } from './support.ts';

const common = { schemaVersion: 1, pull: '11', commit: 'b'.repeat(40) };
const timeline = {
  ...common,
  kind: 'timeline',
  opened: '2030-01-02T01:00:00Z',
  ready: '2030-01-02T01:20:00Z',
  merged: '2030-01-02T01:44:00Z',
  queue: [
    { entered: '2030-01-02T01:28:00Z', removed: '2030-01-02T01:30:00Z' },
    { entered: '2030-01-02T01:34:00Z', removed: null },
  ],
};
const run = {
  id: '47000000001',
  attempt: '2',
  start: '2030-01-02T01:20:00Z',
  completedAt: '2030-01-02T01:24:00Z',
  updatedAt: '2030-01-02T01:25:00Z',
};
const ci = { ...common, kind: 'ci', runs: [run] };
const context = { delivery: 'TOY.1' };
const read = (value: object | string, at = observedAt) =>
  eventsOf(
    readTelemetryRecord(githubPullSource, recordOf(value), {
      stream: 'operational',
      observedAt: at,
      context,
    }),
  );

function gap(value: object | string, reason: string) {
  const events = read(value);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'gap');
  assert.equal(events[0]!.payload.reason, reason);
}

test('the landing and the two queue stays keep distinct times and the reason each stay ended', () => {
  const events = read(timeline);
  assert.equal(events.length, 9);
  for (const event of events) {
    assert.deepEqual(event.context, context);
    assert.deepEqual(event.source, {
      adapter: 'github-pull',
      adapterVersion: 1,
      formatVersion: '1',
    });
  }
  assert.equal(events[0]!.kind, 'merge');
  assert.deepEqual(events[0]!.payload, { delivery: 'TOY.1', commit: common.commit });
  assert.equal(events[0]!.occurredAt, timeline.merged);
  assert.deepEqual(
    events.slice(1).map((event) => {
      assert.equal(event.kind, 'time_span');
      return [event.payload.span, event.payload.edge, event.payload.waitReason, event.occurredAt];
    }),
    [
      ['pr-11-opened', 'start', null, timeline.opened],
      ['pr-11-opened', 'end', null, timeline.merged],
      ['pr-11-ready', 'start', null, timeline.ready],
      ['pr-11-ready', 'end', null, timeline.merged],
      ['pr-11-queue-1-drop', 'start', 'ci', timeline.queue[0]!.entered],
      ['pr-11-queue-1-drop', 'end', 'ci', timeline.queue[0]!.removed],
      ['pr-11-queue-2-merge', 'start', 'ci', timeline.queue[1]!.entered],
      ['pr-11-queue-2-merge', 'end', 'ci', timeline.merged],
    ],
  );
});

test('an unreadable projection, including an unknown version, gives one gap and no measurement', () => {
  gap({ ...timeline, schemaVersion: 2 }, 'unknown_format_version');
  for (const value of [
    '{',
    JSON.stringify(ci).replace('"schemaVersion":1', '"schemaVersion":1.00000000000000001'),
    { ...timeline, body: 'example' },
    { ...timeline, opened: '2030-02-30T01:20:00Z' },
    { ...timeline, ready: '2030-01-02T00:59:59Z' },
    { ...timeline, queue: timeline.queue.toReversed() },
    { ...timeline, queue: [{ entered: timeline.merged, removed: timeline.opened }] },
    { ...ci, pull: '11.1' },
    { ...ci, runs: [run, run] },
    { ...ci, runs: [{ ...run, completedAt: timeline.opened }] },
    { ...ci, runs: [{ ...run, completedAt: null, updatedAt: timeline.opened }] },
    { ...ci, runs: [{ ...run, id: 'unsafe/path' }] },
    { ...ci, kind: 'other' },
  ])
    gap(value, 'invalid_record');
  gap({ ...ci, runs: [] }, 'missing_time');
  gap({ ...ci, runs: [{ ...run, completedAt: null, updatedAt: null }] }, 'missing_time');
  gap({ ...common, kind: 'gap', part: 'source', reason: 'missing_source' }, 'missing_source');
});

test('only an explicit completion gives measured CI edges and a CI wait', () => {
  for (const kind of ['ci', 'group']) {
    const measured = read({ ...ci, kind });
    const estimate = read({ ...ci, kind, runs: [{ ...run, completedAt: null }] });
    const edges = (events: typeof measured) =>
      events.map((event) => {
        assert.equal(event.kind, 'time_span');
        return [
          event.payload.phase,
          event.payload.edge,
          event.payload.waitReason,
          event.occurredAt,
        ];
      });
    assert.deepEqual(edges(measured), [
      ['ci', 'start', 'ci', run.start],
      ['ci', 'end', 'ci', run.completedAt],
    ]);
    assert.deepEqual(edges(estimate), [
      ['ci_estimated', 'start', null, run.start],
      ['ci_estimated', 'end', null, run.updatedAt],
    ]);
    assert.equal(new Set([...measured, ...estimate].map((event) => event.eventId)).size, 4);
  }
});

test('the run and attempt identify a pair across listing order and observation time', () => {
  const pair = read(ci);
  assert.ok(!JSON.stringify(pair).includes(run.id));
  assert.deepEqual(
    pair.map((event) => event.occurredAt),
    [run.start, run.completedAt],
  );
  const ids = pair.map((event) => event.eventId);
  const other = { ...run, id: '47000000002' };
  const later = read({ ...ci, runs: [other, run] }, '2030-01-03T00:00:00Z');
  assert.deepEqual(
    later.slice(2).map((event) => event.eventId),
    ids,
  );
  const attempts = read({ ...ci, runs: [{ ...run, attempt: '3' }] });
  const group = read({ ...ci, kind: 'group' });
  assert.equal(new Set([...later, ...attempts, ...group].map((event) => event.eventId)).size, 8);
});
