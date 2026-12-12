// Synthetic rollouts. Expected times and pseudonyms are independent of the adapter.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  codexRolloutSource,
  createCodexRolloutReading,
  readTelemetryRecord,
} from '../src/index.ts';
import { eventsOf, fixtureText, recordOf, telemetry } from './support.ts';

const parent = 'canary-parent';
const child = 'canary-child';
const sibling = 'canary-sibling';
const context = { ...telemetry, context: {} };
const at = (second: number) => `2030-01-02T04:00:0${second}.123456Z`;
const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex');
const session = hash('codex-thread', parent);
const agent = hash('codex-thread', child);

const meta = (id: string, fields: object = {}) => ({
  type: 'session_meta',
  payload: { id, cwd: '/canary-folder', ...fields },
});
const root = meta(parent);
const link = (id = child, owner = parent) =>
  meta(id, {
    source: {
      subagent: {
        thread_spawn: { parent_thread_id: owner, depth: 1, agent_nickname: 'canary-name' },
      },
    },
  });
const marker = (kind: string, second: number, id = child, turn = 'canary-turn') => ({
  type: 'event_msg',
  timestamp: at(second),
  payload: {
    type: 'item_completed',
    thread_id: parent,
    turn_id: turn,
    started_at_ms: 111,
    completed_at_ms: 222,
    item: {
      type: 'SubAgentActivity',
      id: `canary-item-${second}`,
      kind,
      agent_thread_id: id,
      agent_path: '/canary-path',
      model: 'canary-model',
      reasoning_effort: null,
    },
  },
});
const start = marker('started', 2);
const end = marker('completed', 5);
const file = (rows: object[]) => recordOf(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

function read(...files: object[][]) {
  const batch = createCodexRolloutReading();
  const outside: (readonly string[])[] = [];
  const local = files.flatMap((rows) =>
    readTelemetryRecord(batch.source, file(rows), context, (names) => outside.push(names)),
  );
  const events = eventsOf([...local, ...batch.subagentLines()]);
  const edges = events.filter(
    (event) => event.kind === 'time_span' && event.payload.phase === 'subagent',
  );
  const gaps = events.filter((event) => event.kind === 'gap').map((event) => event.payload);
  return { events, edges, gaps, local, outside };
}

const missing = { dimension: 'time', reason: 'missing_time', records: 1 };
const invalid = { dimension: 'time', reason: 'invalid_record', records: 1 };

test('a linked child has exactly two version 2 edges at the marker line times', () => {
  const expected = ['start', 'end'].map((edge, index) => ({
    schemaVersion: 2,
    kind: 'time_span',
    eventId: hash('codex-rollout', session, 'time_span', `subagent-${edge}`, agent),
    occurredAt: index ? at(5) : at(2),
    observedAt: context.observedAt,
    stream: 'operational',
    source: {
      adapter: 'codex-rollout',
      adapterVersion: 2,
      formatVersion: 'structure-1',
      clientVersion: null,
    },
    context: { session, client: 'codex' },
    payload: {
      span: hash('codex-subagent', session, agent),
      edge,
      phase: 'subagent',
      activity: 'work',
      waitReason: null,
    },
  }));
  const result = read([root, start, end], [link()]);
  assert.deepEqual(result.events, expected);
  assert.deepEqual(result.outside, [[], [], [], []]);
  assert.doesNotMatch(JSON.stringify(result), /canary/u);
  assert.deepEqual(
    read([meta(child, { parent_thread_id: parent })], [root, start, end]).events,
    expected,
  );
});

test('one file, split markers in reverse folder order and replayed files prove the same pair', () => {
  const expected = read([root, start, end], [link()]).events;
  assert.deepEqual(read([root, end], [link()], [root, start]).events, expected);
  assert.deepEqual(
    read([root, start, end], [root, start, end], [link()], [link()]).events,
    expected,
  );
  for (const version of ['7.6.5', '8.9.0', undefined]) {
    const header = meta(parent, { cli_version: version });
    const result = read([header, start, end], [link()]);
    assert.deepEqual(
      result.events,
      expected.map((event) => ({
        ...event,
        source: { ...event.source, clientVersion: version ?? null },
      })),
    );
  }
});

test('missing, conflicting, interrupted or ambiguous evidence leaves a gap and no edge', () => {
  const reused = marker('completed', 6);
  reused.payload.item.id = start.payload.item.id;
  for (const files of [
    [[root, start, end]],
    [[link()]],
    [[root, start], [link()]],
    [[root, end], [link()]],
    [[root, start, end], [link(child, sibling)]],
    [[root, start, end], [link()], [link(child, sibling)]],
    [[root, start, marker('completed', 5, child, 'other-turn')], [link()]],
    [[root, start, marker('completed', 1)], [link()]],
    [[root, end, start], [link()]],
    [[root, start, end], [link()], [root, end, start]],
    [[root, start, { ...end, timestamp: start.timestamp }], [link()]],
    [[root, start, marker('completed', 3, child, 'other-turn'), end], [link()]],
    [[root, start, marker('interrupted', 3), end], [link()]],
    [[root, start, reused], [link()]],
    [[root, start, marker('started', 3), end], [link()]],
    [[root, start, end, marker('completed', 6)], [link()]],
  ]) {
    const result = read(...files);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.gaps, [missing]);
  }
  assert.deepEqual(
    eventsOf(readTelemetryRecord(codexRolloutSource, file([root, start]), context)).map(
      (event) => event.payload,
    ),
    [missing],
  );
});

test('interleaved and nested siblings both leave gaps, consecutive siblings do not', () => {
  const other = marker('started', 3, sibling);
  for (const second of [4, 6]) {
    const done = marker('completed', second, sibling);
    const markers = second < 5 ? [start, other, done, end] : [start, other, end, done];
    const result = read([root, ...markers], [link()], [link(sibling)]);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.gaps, [missing, missing]);
  }
  const consecutive = read(
    [root, start, end, marker('started', 6, sibling), marker('completed', 7, sibling)],
    [link()],
    [link(sibling)],
  );
  assert.equal(consecutive.edges.length, 4);
  assert.deepEqual(consecutive.gaps, []);
  const tied = [root, { ...other, timestamp: at(5) }, marker('completed', 7, sibling)];
  for (const files of [
    [[root, start, end], tied],
    [tied, [root, start, end]],
  ])
    assert.deepEqual(read(...files, [link()], [link(sibling)]).gaps, [missing, missing]);
});

test('a later interaction continues the child, a fresh spawn adds another span', () => {
  const original = read([root, start, end], [link()]);
  const continued = [
    root,
    marker('interacted', 6, child, 'later'),
    marker('completed', 7, child, 'later'),
  ];
  assert.deepEqual(read(continued, [root, start, end], [link()]).events, original.events);
  const fresh = [
    root,
    marker('started', 6, sibling, 'later'),
    marker('completed', 7, sibling, 'later'),
  ];
  const result = read([root, start, end], fresh, [link()], [link(sibling)]);
  assert.deepEqual(result.events.slice(0, 2), original.events);
  assert.equal(new Set(result.edges.map((event) => event.eventId)).size, 4);
  assert.deepEqual(result.gaps, []);
});

test('fork history by thread or ordinal is excluded while fresh child activity survives', () => {
  const fork = meta(parent, { forked_from_id: 'previous', subagent_history_start_ordinal: 4 });
  const inherited = marker('started', 1);
  inherited.payload.thread_id = 'previous';
  const result = read(
    [
      fork,
      { ...inherited, ordinal: 2 },
      { ...marker('started', 1), ordinal: 3 },
      { ...start, ordinal: 4 },
      { ...end, ordinal: 5 },
    ],
    [link()],
  );
  assert.deepEqual(result.events, read([root, start, end], [link()]).events);
  assert.deepEqual(read([meta(parent, { forked_from_id: 'previous' }), inherited]).events, []);
  assert.deepEqual(read([fork, start, { ...end, ordinal: 5 }], [link()]).gaps, [invalid]);
  const malformed = meta(parent, { subagent_history_start_ordinal: 1.5 });
  assert.deepEqual(read([malformed, { ...start, ordinal: 4 }], [link()]).gaps, [invalid]);
});

test('claim 8: each level of a consumed activity or parent link is closed', () => {
  for (const [path, expected] of [
    [[0, 1], 'extra'],
    [[0, 1, 'payload'], 'item_completed.extra'],
    [[0, 1, 'payload', 'item'], 'item_completed.item.extra'],
    [[1, 0, 'payload', 'source'], 'session_meta.source.extra'],
    [[1, 0, 'payload', 'source', 'subagent'], 'session_meta.source.subagent.extra'],
    [
      [1, 0, 'payload', 'source', 'subagent', 'thread_spawn'],
      'session_meta.source.subagent.thread_spawn.extra',
    ],
  ] as const) {
    const files = structuredClone([[root, start, end], [link()]]);
    let holder: any = files;
    for (const key of path) holder = holder[key];
    holder.extra = 'canary-answer';
    const result = read(...files);
    assert.deepEqual(
      result.outside.filter((names) => names.length),
      [[expected]],
    );
    assert.deepEqual(result.gaps, [invalid]);
    assert.deepEqual(result.edges, []);
    assert.doesNotMatch(JSON.stringify(result), /canary/u);
  }
});

test('bad marker values or a conflicting nested link never time a child', () => {
  for (const bad of [
    { ...end, timestamp: '2030-02-30T12:34:56Z' },
    { ...end, timestamp: undefined },
    { ...end, payload: { ...end.payload, thread_id: 'different' } },
    { ...end, payload: { ...end.payload, turn_id: '' } },
    { ...end, payload: { ...end.payload, completed_at_ms: 0.5 } },
    marker('unknown', 5),
  ]) {
    const result = read([root, start, bad], [link()]);
    assert.deepEqual(result.edges, []);
    assert.deepEqual(result.gaps, [invalid]);
  }
  const conflict = meta(child, {
    parent_thread_id: sibling,
    source: { subagent: { thread_spawn: { parent_thread_id: parent } } },
  });
  assert.deepEqual(read([root, start, end], [conflict]).gaps, [invalid]);
  const broken = meta(child, { parent_thread_id: parent, source: { subagent: [] } });
  assert.deepEqual(read([root, start, end], [broken]).gaps, [invalid]);
});

test('a parent abort closes only its turn, with no child end inferred at abort or EOF', () => {
  const boundary = (type: string, second: number) => ({
    type: 'event_msg',
    timestamp: at(second),
    payload: { type, turn_id: 'canary-turn' },
  });
  const begun = [root, boundary('task_started', 1), start];
  const complete = read([...begun, end, boundary('task_complete', 7)], [link()]);
  const aborted = read([...begun, boundary('turn_aborted', 7)], [link()]);
  assert.equal(complete.edges.length, 2);
  assert.deepEqual(aborted.edges, []);
  assert.deepEqual(aborted.gaps, [missing]);
  assert.deepEqual(complete.local, aborted.local);
  assert.equal(complete.local.length, 2);
  assert.equal(read([...begun, end, boundary('turn_aborted', 7)], [link()]).edges.length, 2);
});

test('activity and its refused twin keep turn and usage lines byte identical, including IDs', () => {
  const rows = fixtureText('codex-rollout-0.171.0.jsonl')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  rows[0].payload.id = parent;
  const baseline = read(rows);
  assert.deepEqual(
    baseline.events.map((event) => event.kind),
    ['time_span', 'usage', 'usage', 'time_span'],
  );
  // Replace two ignored messages in place. Usage IDs include the physical line index.
  rows[4] = start;
  rows[8] = end;
  const paired = read(rows, [link()]);
  assert.equal(paired.edges.length, 2);
  assert.deepEqual(paired.local, baseline.local);
  rows[8] = { ...end, extra: 'canary' };
  const refused = read(rows, [link()]);
  assert.deepEqual(refused.gaps, [invalid]);
  assert.deepEqual(
    refused.local.filter((line) => JSON.parse(line).kind !== 'gap'),
    baseline.local,
  );
});
