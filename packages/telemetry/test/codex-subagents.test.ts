// Synthetic rollouts. Expected times and pseudonyms are independent of the adapter.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { CodexSubagents, RolloutActivity, type Activity } from '../src/codex-subagents.ts';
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
  const batch = createCodexRolloutReading(context);
  const outside: (readonly string[])[] = [];
  const local = files.flatMap((rows) => batch.read(file(rows), (names) => outside.push(names)));
  const lines = batch.subagentLines();
  const events = eventsOf([...local, ...lines]);
  const edges = events.filter(
    (event) => event.kind === 'time_span' && event.payload.phase === 'subagent',
  );
  const gaps = events.filter((event) => event.kind === 'gap').map((event) => event.payload);
  return { events, edges, gaps, local, lines, outside };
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
      adapterVersion: 3,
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
  assert.deepEqual(read([root, end, start], [link()]).events, expected);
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

test('copies with different client versions retain the pair and only shared attributes', () => {
  const first = meta(parent, { cli_version: '7.6.5' });
  const other = meta(parent, { cli_version: '8.9.0' });
  const expected = read([root, start], [first, end], [link()]).lines;
  for (const order of permutations([
    [first, start, end],
    [other, start],
    [first, end],
  ]))
    assert.deepEqual(read(...order, [link()]).lines, expected);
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

function permutations<T>(items: T[]): T[][] {
  if (!items.length) return [[]];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, position) => position !== index)).map((rest) => [item, ...rest]),
  );
}

test('a sibling at the completion instant conflicts in every file order and grouping', () => {
  const later = 'canary-later';
  const separate = [marker('started', 7, later), marker('completed', 8, later)];
  for (const kind of ['interacted', 'interrupted', 'completed']) {
    const tied = { ...marker(kind, 6, sibling), timestamp: at(5).replace('Z', '000Z') };
    const grouped = read([root, start, end, tied, ...separate], [link()], [link(later)]);
    assert.deepEqual(grouped.gaps, [missing, missing]);
    assert.equal(grouped.edges.length, 2);
    for (const files of permutations([
      [root, start],
      [root, end],
      [root, tied, ...separate],
      [link()],
    ]))
      assert.deepEqual(read(...files, [link(later)]).lines, grouped.lines);
    const after = read([root, start, end, marker(kind, 6, sibling)], [link()]);
    assert.deepEqual(after.gaps, [missing]);
    assert.equal(after.edges.length, 2);
  }
});

test('gap identity and session follow the child across collections and conflicting parents', () => {
  const other = marker('completed', 5);
  other.payload.thread_id = sibling;
  const files = [[root, start], [meta(sibling), other], [link()]];
  const orphan = read([link()]);
  assert.deepEqual(orphan.gaps, [missing]);
  const event = orphan.events[0]!;
  assert.deepEqual(event.context, { client: 'codex', session: agent });
  assert.equal(event.eventId, hash('codex-rollout', agent, 'gap', 'subagent', 'missing_time'));
  assert.deepEqual(read([root, start]).lines, orphan.lines);
  for (const order of permutations(files)) assert.deepEqual(read(...order).lines, orphan.lines);

  const badLink = meta(child, { source: { subagent: { thread_spawn: {} } } });
  const badActivity = { ...start, extra: 'canary' };
  const refused = read([badLink]);
  assert.deepEqual(refused.gaps, [invalid]);
  assert.equal(
    refused.events[0]!.eventId,
    hash('codex-rollout', agent, 'gap', 'subagent', 'invalid_record'),
  );
  assert.deepEqual(read([root, badActivity]).lines, refused.lines);
  assert.deepEqual(read([badLink], [root, badActivity]).lines, refused.lines);
});

test('a marker before the spawn contradicts the pair even in a separate file', () => {
  const before = marker('interacted', 1);
  const after = marker('interacted', 3);
  for (const files of [
    [[root, before, start, end]],
    [
      [root, end, start],
      [root, before],
    ],
  ]) {
    const result = read(...files, [link()]);
    assert.deepEqual(result.gaps, [missing]);
    assert.deepEqual(result.edges, []);
  }
  assert.deepEqual(
    read([root, end, after, start], [link()]).events,
    read([root, start, end], [link()]).events,
  );
});

test('a closed other source makes no parent claim and does not disclose its value', () => {
  const header = (subagent: object) => meta(child, { source: { subagent } });
  const other = { other: 'canary-task' };
  const result = read([header(other)]);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.outside, [[]]);
  assert.deepEqual(read([root, start, end], [header(other)]).gaps, [missing]);
  assert.doesNotMatch(JSON.stringify(result), /canary/u);
  for (const extra of [{ extra: true }, { thread_spawn: { parent_thread_id: parent } }]) {
    const rejected = read([header({ ...other, ...extra })]);
    assert.deepEqual(rejected.gaps, [invalid]);
    assert.equal(rejected.outside[0]!.length, 1);
  }
  assert.deepEqual(read([header({ other: {} })]).gaps, [invalid]);
});

test('an answer of the reviewer of the client is a gap unless a reviewer of that thread records it', () => {
  const total = { input_tokens: 11, cached_input_tokens: 0, output_tokens: 7, total_tokens: 18 };
  const usage = { ...total, cache_write_input_tokens: 0, reasoning_output_tokens: 0 };
  const repeated = {
    type: 'event_msg',
    timestamp: at(3),
    payload: {
      ...{ type: 'raw_response_completed', response_id: 'canary-response', usage_metadata: null },
      guardian: { parent_turn_id: 'toy', model: 'canary-model', incomplete_error: false },
      token_usage: usage,
    },
  };
  const reviewer = (response: string, owner = parent) => [
    meta(child, { source: { subagent: { other: 'guardian' } }, parent_thread_id: owner }),
    { type: 'token_usage_record', timestamp: at(3), payload: { response_id: response, usage } },
  ];
  const lost = (...files: object[][]) => {
    const { events, gaps } = read(...files);
    assert.doesNotMatch(JSON.stringify(events), /canary/u);
    const own = events.filter(({ context }) => context.session === hash('codex-thread', parent));
    // Each gap of usage stands with the thread under review, where the answer was given.
    const usageGap = { dimension: 'usage', reason: 'invalid_record', records: 1 };
    const found = gaps.filter((gap) => isDeepStrictEqual(gap, usageGap)).length;
    assert.equal(own.filter(({ kind }) => kind === 'gap').length, found);
    return found;
  };
  // In every order of the files.
  assert.equal(lost([root, repeated], reviewer('canary-response')), 0);
  assert.equal(lost(reviewer('canary-response'), [root, repeated]), 0);
  // No file of the reviewer, one that holds another answer, and the reviewer of another thread.
  assert.equal(lost([root, repeated]), 1);
  assert.equal(lost([root, repeated], reviewer('canary-other')), 1);
  assert.equal(lost([root, repeated], reviewer('canary-response', 'canary-stranger')), 1);
});

test('a task of the client that names its thread is a helper of it, with no time of its own', () => {
  const header = (fields: object) =>
    meta(child, { source: { subagent: { other: 'canary-task' } }, ...fields });
  const named = read([header({ parent_thread_id: parent })]);
  assert.deepEqual([named.gaps, named.edges, named.outside], [[missing], [], [[]]]);
  assert.doesNotMatch(JSON.stringify(named), /canary/u);
  // A thread cannot have called itself, and a name in another form is none.
  for (const refused of [child, 7])
    assert.deepEqual(read([header({ parent_thread_id: refused })]).gaps, [invalid]);
});

const sourceGap = { dimension: 'source', reason: 'invalid_record', records: 1 };

test('a decoder failure after staging a marker cannot supply a missing completion', (t) => {
  const batch = createCodexRolloutReading(context);
  batch.read(file([link()]));
  batch.read(file([root, start]));
  const add = RolloutActivity.prototype.add;
  const failure = t.mock.method(
    RolloutActivity.prototype,
    'add',
    function (this: RolloutActivity, marker: Activity) {
      add.call(this, marker);
      throw new Error('canary-failure');
    },
  );
  const failed = batch.read(file([root, end]));
  failure.mock.restore();
  assert.deepEqual(
    eventsOf(failed).map((event) => event.payload),
    [sourceGap],
  );
  assert.deepEqual(
    eventsOf(batch.subagentLines()).map((event) => event.payload),
    [missing],
  );
  batch.read(file([root, end]));
  assert.deepEqual(batch.subagentLines(), read([root, start, end], [link()]).lines);
});

test('a throwing or misattributing finalizer yields a reader gap and preserves local events', (t) => {
  const rows = [
    root,
    start,
    end,
    {
      type: 'event_msg',
      timestamp: at(6),
      payload: { type: 'task_complete', turn_id: 'canary-turn' },
    },
  ];
  const clean = read(rows, [link()]);
  assert.equal(clean.local.length, 1);
  const redirected = { ...clean.edges[0], context: { delivery: 'other' } };
  for (const fail of [
    () => {
      throw new Error('canary-failure');
    },
    () => [JSON.stringify(redirected)],
  ]) {
    const injected = t.mock.method(CodexSubagents.prototype, 'lines', fail);
    const result = read(rows, [link()]);
    injected.mock.restore();
    assert.deepEqual(result.local, clean.local);
    assert.deepEqual(result.gaps, [sourceGap]);
    assert.deepEqual(result.edges, []);
  }
});
