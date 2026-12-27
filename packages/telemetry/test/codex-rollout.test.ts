// The Codex rollout source against its recorded example: usage as differences of cumulative
// totals, turn time spans, read by structure whatever client version wrote it (REQ-OBS-018), claim
// 8 and claim 13 (a line outside the reading, an unproven baseline and a response without totals
// are gaps, never zero).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { codexRolloutSource, readTelemetryRecord } from '../src/index.ts';
import {
  eventsOf,
  fixtureText,
  clientGapsOf,
  clientVersion,
  kindsOf,
  recordOf,
  telemetry,
} from './support.ts';

const name = 'codex-rollout-0.171.0.jsonl';
const version = '0.171.0-alpha.13.2';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const thread = sha256('codex-thread\nexample-thread-1');
const unattributed = {
  ...telemetry,
  context: { delivery: 'example-delivery-7', role: 'implement' },
};
const read = (text: string) =>
  readTelemetryRecord(codexRolloutSource, recordOf(text), unattributed);
// The member names of every line outside the reading, as the reader reports them; a line inside
// the reading is reported with no member.
const judged = (text: string) => {
  const names: (readonly string[])[] = [];
  readTelemetryRecord(codexRolloutSource, recordOf(text), unattributed, (members) =>
    names.push(members),
  );
  return names;
};
const outsideOf = (text: string) => judged(text).filter((members) => members.length > 0);
const withoutVersion = (lines: readonly string[]) =>
  eventsOf(lines).map((event) => ({ ...event, source: { ...event.source, clientVersion: null } }));
const rows = () =>
  fixtureText(name)
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const textOf = (lines: object[]) => lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
const gap = (
  dimension: string,
  reason: string,
  records = 1,
  clientVersion: string | null = version,
) => ({
  dimension,
  reason,
  records,
  clientVersion,
});
const tokens = (event: { payload: unknown }) => (event.payload as { tokens: unknown }).tokens;

test('an unrepresentable window or effort preserves both usages in the version 1 chain', () => {
  const clean = eventsOf(read(fixtureText(name)));
  const usages = clean.filter((event) => event.kind === 'usage');
  assert.deepEqual(
    usages.map((event) => event.eventId),
    [5, 9].map((index) => sha256(`codex-rollout\n${thread}\nusage\nusage\n${index}`)),
  );
  for (const token of ['0', '-1', '1.5', '0.99999999999999999', '9007199254740992', '"wide"']) {
    const text = fixtureText(name).replace(
      '"model_context_window":1000000',
      `"model_context_window":${token}`,
    );
    const expected = clean.map((event) =>
      event === usages[0]
        ? { ...event, payload: { ...event.payload, contextWindow: null } }
        : event,
    );
    assert.deepEqual(eventsOf(read(text)), expected, token);
  }
  const lines = rows();
  lines[1].payload.effort = 'High';
  assert.deepEqual(
    eventsOf(read(textOf(lines))),
    clean.map((event) =>
      event.kind === 'usage' ? { ...event, payload: { ...event.payload, effort: null } } : event,
    ),
  );
});

test('the recorded example gives each response once and the turn as a span', () => {
  const events = eventsOf(read(fixtureText(name)));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['time_span', 'usage', 'usage', 'time_span'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'codex-rollout',
      adapterVersion: 3,
      formatVersion: 'structure-1',
      clientVersion: version,
    });
    assert.deepEqual(event.context, {
      delivery: 'example-delivery-7',
      role: 'implement',
      session: thread,
      client: 'codex',
    });
  }
  const [start, first, second, end] = events;
  for (const [event, size] of [
    [first, 1000],
    [second, 1500],
  ] as const) {
    assert.ok(event?.kind === 'usage' && event.schemaVersion === 2);
    const { effort, contextWindow, contextTokens, cacheWriteTiers } = event.payload;
    assert.deepEqual(
      [effort, contextWindow, contextTokens, cacheWriteTiers],
      ['high', 1000000, size, null],
    );
  }
  assert.deepEqual(tokens(first!), {
    input: 1000,
    cachedInput: 800,
    cacheWrite: 0,
    output: 50,
    reasoning: 20,
  });
  assert.deepEqual(tokens(second!), {
    input: 1500,
    cachedInput: 1000,
    cacheWrite: 0,
    output: 40,
    reasoning: 10,
  });
  assert.equal((first!.payload as { model: string }).model, 'example-model-b');
  assert.deepEqual(
    [first!.occurredAt, second!.occurredAt],
    ['2030-01-02T04:00:05.000Z', '2030-01-02T04:00:09.000Z'],
  );
  const span = sha256(['codex-turn', 'example-thread-1', 'example-turn-1'].join('\n'));
  assert.deepEqual(
    [start!.payload, start!.occurredAt, end!.payload, end!.occurredAt],
    [
      { span, edge: 'start', phase: 'turn', activity: 'work', waitReason: null },
      '2030-01-02T04:00:01.000Z',
      { span, edge: 'end', phase: 'turn', activity: 'work', waitReason: null },
      '2030-01-02T04:00:10.000Z',
    ],
  );
});

test('REQ-OBS-018: a rollout of another client version, or none, gives the same events', () => {
  const recorded = read(fixtureText(name));
  const other = rows();
  other[0].payload.cli_version = '9.8.7';
  const none = rows();
  delete none[0].payload.cli_version;
  for (const [label, changed, attribute] of [
    ['another version', other, '9.8.7'],
    ['no version', none, null],
  ] as const) {
    const lines = read(textOf(changed));
    assert.deepEqual(withoutVersion(lines), withoutVersion(recorded), label);
    assert.ok(
      eventsOf(lines).every((event) => clientVersion(event) === attribute),
      label,
    );
  }
});

test('claim 8: a missing session start or thread id is a gap of the record', () => {
  assert.deepEqual(clientGapsOf(read(textOf(rows().slice(1)))), [
    gap('source', 'invalid_record', 1, null),
  ]);
  const anonymous = rows();
  delete anonymous[0].payload.id;
  assert.deepEqual(clientGapsOf(read(textOf(anonymous))), [
    gap('source', 'invalid_record', 1, null),
  ]);
});

// A second turn after the recorded one: its context, start, one response and end.
function secondTurn(context: Record<string, unknown> = {}) {
  const lines = rows();
  const turnContext = structuredClone(lines[1]);
  turnContext.timestamp = '2030-01-02T04:00:11.000Z';
  turnContext.payload = { ...turnContext.payload, turn_id: 'example-turn-2', ...context };
  const started = structuredClone(lines[2]);
  started.timestamp = '2030-01-02T04:00:11.000Z';
  started.payload.turn_id = 'example-turn-2';
  const counted = structuredClone(lines[9]);
  counted.timestamp = '2030-01-02T04:00:12.000Z';
  const total = counted.payload.info.total_token_usage;
  total.input_tokens += 10;
  total.output_tokens += 1;
  total.total_tokens += 11;
  counted.payload.info.last_token_usage = {
    input_tokens: 10,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
    reasoning_output_tokens: 0,
    total_tokens: 11,
  };
  const ended = structuredClone(lines[10]);
  ended.timestamp = '2030-01-02T04:00:13.000Z';
  ended.payload.turn_id = 'example-turn-2';
  return [...lines, turnContext, started, counted, ended];
}

test('claim 13: one turn context outside the reading leaves that turn a gap; the others are measured', () => {
  const usageCount = (lines: readonly string[]) =>
    eventsOf(lines).filter((event) => event.kind === 'usage').length;
  const outside = textOf(secondTurn({ example_profile: { id: 'example' } }));
  const lines = read(outside);
  assert.equal(usageCount(lines), 2);
  assert.ok(clientGapsOf(lines).some((entry) => entry.dimension === 'usage'));
  assert.deepEqual(outsideOf(outside), [['turn_context.example_profile']]);
  // Twin: the measured member of a turn context is inside the reading; both turns are measured.
  const inside = textOf(secondTurn({ active_permission_profile: { id: 'example' } }));
  assert.equal(usageCount(read(inside)), 3);
  assert.deepEqual(clientGapsOf(read(inside)), []);
  assert.deepEqual(outsideOf(inside), []);
});

test('the reading names the members measured on recorded lines; none of them is read as a count', () => {
  const widened = rows();
  widened[0].payload = {
    ...widened[0].payload,
    agent_nickname: 'example-agent',
    agent_path: 'example-path',
    forked_from_id: 'example-thread-0',
  };
  widened[1].payload.active_permission_profile = { id: 'example', extends: 'example-base' };
  widened[10].payload = {
    ...widened[10].payload,
    type: 'turn_aborted',
    reason: 'interrupted',
  };
  for (const key of ['last_agent_message', 'time_to_first_token_ms', 'error'])
    delete widened[10].payload[key];
  // Between two totals, a line of the measured type keeps the chain of totals.
  widened.splice(6, 0, {
    timestamp: '2030-01-02T04:00:05.000Z',
    type: 'inter_agent_communication_metadata',
    payload: { trigger_turn: false },
    ordinal: 6,
  });
  assert.deepEqual(outsideOf(textOf(widened)), []);
  // The session start, the turn context, the token counts and the turn edges are judged; messages
  // and lines of a type free of counts are not.
  assert.equal(judged(fixtureText(name)).length, 8);
  const lines = read(textOf(widened));
  assert.deepEqual(clientGapsOf(lines), []);
  assert.deepEqual(
    eventsOf(lines).map((event) => event.kind),
    ['time_span', 'usage', 'usage', 'time_span'],
  );
  // Twin: a line type not measured breaks the chain and is named by its type.
  const unknown = rows();
  unknown.splice(6, 0, {
    timestamp: '2030-01-02T04:00:05.000Z',
    type: 'example_line',
    payload: {},
  });
  assert.deepEqual(outsideOf(textOf(unknown)), [['type.(other)']]);
  assert.ok(clientGapsOf(read(textOf(unknown))).length > 0);
});

test('claim 13: a total that starts above its last response is an unproven baseline, never zero', () => {
  // A resumed thread: its first total holds earlier responses beside the last one.
  const resumed = rows();
  resumed[5].payload.info.last_token_usage = {
    ...resumed[5].payload.info.last_token_usage,
    input_tokens: 400,
    cached_input_tokens: 300,
  };
  const lines = read(textOf(resumed));
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'missing_usage')]);
  assert.deepEqual(tokens(eventsOf(lines).filter((event) => event.kind === 'usage')[0]!), {
    input: 1500,
    cachedInput: 1000,
    cacheWrite: 0,
    output: 40,
    reasoning: 10,
  });
});

test('a decreasing total, an unreadable counter or reasoning outside the output is a gap', () => {
  for (const change of [
    (info: any) => (info.total_token_usage = { ...info.total_token_usage, output_tokens: 10 }),
    (info: any) => (info.total_token_usage = { ...info.total_token_usage, input_tokens: -1 }),
    (info: any) => delete info.total_token_usage.output_tokens,
    (info: any) => (info.last_usage_includes_reasoning = false),
  ]) {
    const broken = rows();
    change(broken[9].payload.info);
    const lines = read(textOf(broken));
    assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
  }
  const rounded = fixtureText(name).replace(
    '"output_tokens":90',
    '"output_tokens":89.99999999999999999',
  );
  assert.deepEqual(clientGapsOf(read(rounded)), [gap('usage', 'invalid_record')]);
});

test('usage before any model and per-response records without totals are gaps', () => {
  const modelless = rows().filter((line) => line.type !== 'turn_context');
  assert.deepEqual(clientGapsOf(read(textOf(modelless))), [
    gap('usage', 'invalid_record'),
    gap('usage', 'invalid_record'),
  ]);
  const recordsOnly = rows().filter((line) => line.payload?.type !== 'token_count');
  const lines = read(textOf(recordsOnly));
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'missing_usage', 1, null)]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 0);
});

test('unreadable lines are counted and a growing rollout keeps its event ids', () => {
  const lines = read(`${fixtureText(name)}not json\n{"type":"event_msg"`);
  assert.deepEqual(clientGapsOf(lines), [
    gap('source', 'invalid_record', 2, null),
    gap('usage', 'invalid_record'),
  ]);
  const early = eventsOf(read(textOf(rows().slice(0, 6)))).map((event) => event.eventId);
  const later = eventsOf(read(fixtureText(name))).map((event) => event.eventId);
  assert.deepEqual(later.slice(0, 2), early);
  const turnWithoutId = rows();
  delete turnWithoutId[2].payload.turn_id;
  assert.deepEqual(clientGapsOf(read(textOf(turnWithoutId))), [gap('time', 'missing_time')]);
});

test('claim 8: an unknown member in a counter, a token count or a turn context is a gap', () => {
  const variants: [string, (lines: any[]) => void][] = [
    ['counter', (lines) => (lines[9].payload.info.total_token_usage.example_tokens = 1)],
    ['info', (lines) => (lines[9].payload.info.example = 1)],
    ['token count', (lines) => (lines[9].payload.example = 1)],
  ];
  for (const [label, change] of variants) {
    const changed = rows();
    change(changed);
    const lines = read(textOf(changed));
    assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')], label);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1, label);
  }
  const context = rows();
  context[1].payload.example = 1;
  const lines = read(textOf(context));
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 0);
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'invalid_record'),
    gap('usage', 'invalid_record'),
  ]);
  const edge = rows();
  edge[10].payload.example = 1;
  assert.deepEqual(clientGapsOf(read(textOf(edge))), [gap('time', 'invalid_record')]);
  const line = rows();
  line[5].example = 1;
  assert.deepEqual(clientGapsOf(read(textOf(line))), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  // Lines the adapter does not read (messages) are not judged by their members.
  const message = rows();
  message[4].metadata = { example: true };
  assert.deepEqual(clientGapsOf(read(textOf(message))), []);
  const start = rows();
  start[0].example = 1;
  assert.deepEqual(clientGapsOf(read(textOf(start))), [gap('source', 'invalid_record', 1, null)]);
  assert.deepEqual(outsideOf(textOf(start)), [['example']]);
});

test('after a decreasing total the next total only sets a new baseline; nothing is counted twice', () => {
  const total = (input: number, output: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  });
  const count = (second: number, now: object, last: object) => ({
    timestamp: `2030-01-02T04:01:${String(second).padStart(2, '0')}.000Z`,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: now, last_token_usage: last, last_usage_includes_reasoning: true },
    },
  });
  const [meta, context] = rows();
  const lines = read(
    textOf([
      meta,
      context,
      count(1, total(1000, 50), total(1000, 50)),
      count(2, total(500, 25), total(500, 25)),
      count(3, total(2500, 90), total(2000, 65)),
      count(4, total(3000, 100), total(500, 10)),
    ]),
  );
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  assert.deepEqual(
    eventsOf(lines)
      .filter((event) => event.kind === 'usage')
      .map((event) => [
        (tokens(event) as { input: number }).input,
        (tokens(event) as { output: number }).output,
      ]),
    [
      [1000, 50],
      [500, 10],
    ],
  );
});

test('a per-response record after the last total is covered by no total: a gap', () => {
  const late = rows();
  late.splice(10, 0, { ...late[6], timestamp: '2030-01-02T04:00:09.500Z' });
  const lines = read(textOf(late));
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'missing_usage', 1, null)]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 2);
});

test('a refused count in the middle breaks the chain: its tokens never move to a later total', () => {
  const total = (input: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
    reasoning_output_tokens: 0,
    total_tokens: input + 1,
  });
  const count = (second: number, now: object, last: object, extra: object = {}) => ({
    timestamp: `2030-01-02T04:02:${String(second).padStart(2, '0')}.000Z`,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: now,
        last_token_usage: last,
        last_usage_includes_reasoning: true,
        ...extra,
      },
    },
  });
  const [meta, context] = rows();
  const first = { ...total(100) };
  const lines = read(
    textOf([
      meta,
      context,
      count(1, first, first),
      count(2, total(150), { ...total(50), output_tokens: 0, total_tokens: 50 }, { example: 1 }),
      count(3, total(200), { ...total(50), output_tokens: 0, total_tokens: 50 }),
      count(4, total(250), { ...total(50), output_tokens: 0, total_tokens: 50 }),
    ]),
  );
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  const usage = eventsOf(lines).filter((event) => event.kind === 'usage');
  assert.deepEqual(
    usage.map((event) => [event.occurredAt, (tokens(event) as { input: number }).input]),
    [
      ['2030-01-02T04:02:01.000Z', 100],
      ['2030-01-02T04:02:04.000Z', 50],
    ],
  );
});

test('a token count without info, parts beyond their totals, or an unreadable turn context are gaps', () => {
  const missing = rows();
  delete missing[9].payload.info;
  assert.deepEqual(clientGapsOf(read(textOf(missing))), [gap('usage', 'invalid_record')]);
  for (const change of [
    (info: any) => (info.total_token_usage.reasoning_output_tokens = 100),
    (info: any) => (info.last_token_usage.cached_input_tokens = 1600),
    (info: any) => (info.total_token_usage.cached_input_tokens = 2600),
  ]) {
    const beyond = rows();
    change(beyond[9].payload.info);
    const lines = read(textOf(beyond));
    assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
  }
  // A difference whose parts do not fit: reasoning grows more than output.
  const uneven = rows();
  uneven[9].payload.info.total_token_usage.reasoning_output_tokens = 65;
  uneven[9].payload.info.last_token_usage.reasoning_output_tokens = 40;
  assert.deepEqual(clientGapsOf(read(textOf(uneven))), [gap('usage', 'invalid_record')]);
  // A turn context that cannot be read after a readable one leaves no model to use.
  const stale = rows();
  stale.splice(6, 0, {
    timestamp: '2030-01-02T04:00:05.500Z',
    type: 'turn_context',
    payload: 'example',
  });
  const lines = read(textOf(stale));
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'invalid_record'),
  ]);
  // An event whose payload cannot be read may have been a count: the chain breaks.
  const opaque = rows();
  opaque.splice(8, 0, { timestamp: '2030-01-02T04:00:07.500Z', type: 'event_msg', payload: [1] });
  assert.deepEqual(clientGapsOf(read(textOf(opaque))), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
});

test('a total whose input and cached input both fall is a decrease: the chain breaks', () => {
  const total = (input: number, cached: number) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: 0,
    output_tokens: 10,
    reasoning_output_tokens: 0,
    total_tokens: input + 10,
  });
  const count = (second: number, now: object, last: object) => ({
    timestamp: `2030-01-02T04:03:${String(second).padStart(2, '0')}.000Z`,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: now, last_token_usage: last, last_usage_includes_reasoning: true },
    },
  });
  const [meta, context] = rows();
  const lines = read(
    textOf([
      meta,
      context,
      count(1, total(1000, 500), total(1000, 500)),
      count(2, total(900, 400), total(100, 0)),
      count(3, total(1200, 400), total(300, 0)),
    ]),
  );
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
});

test('a line that is unreadable or of an unknown type between totals breaks the chain', () => {
  const total = (input: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
    reasoning_output_tokens: 0,
    total_tokens: input + 1,
  });
  const count = (second: number, now: object, last: object) =>
    JSON.stringify({
      timestamp: `2030-01-02T04:04:${String(second).padStart(2, '0')}.000Z`,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: now,
          last_token_usage: last,
          last_usage_includes_reasoning: true,
        },
      },
    });
  const [meta, context] = rows().map((line) => JSON.stringify(line));
  const refusedCount = count(2, total(150), total(50)).replace(
    '"type":"event_msg"',
    '"type":"event_msg","type":"event_msg"',
  );
  // A type that only reads as an allowed one after string conversion is no allowed type.
  const arrayType = count(2, total(150), total(50)).replace(
    '"type":"event_msg"',
    '"type":["response_item"]',
  );
  for (const between of [
    refusedCount,
    '{"timestamp":"2030-01-02T04:04:02.000Z","type":"example","payload":{}}',
    arrayType,
  ]) {
    const lines = read(
      [
        meta,
        context,
        count(1, total(100), total(100)),
        between,
        count(3, total(200), total(50)),
        count(4, total(250), total(50)),
      ].join('\n') + '\n',
    );
    const usage = eventsOf(lines).filter((event) => event.kind === 'usage');
    assert.deepEqual(
      usage.map((event) => [event.occurredAt, (tokens(event) as { input: number }).input]),
      [
        ['2030-01-02T04:04:01.000Z', 100],
        ['2030-01-02T04:04:04.000Z', 50],
      ],
    );
    assert.ok(
      clientGapsOf(lines).some(
        (entry) => entry.dimension === 'usage' && entry.reason === 'missing_usage',
      ),
    );
  }
});

// The recorded rollout with one line placed between the second and third token counts.
function between(line: object) {
  const lines = rows();
  lines.splice(6, 0, line);
  return lines;
}
const usageTimes = (lines: readonly string[]) =>
  eventsOf(lines)
    .filter((event) => event.kind === 'usage')
    .map((event) => event.occurredAt);

test('an event type not known to carry no usage breaks the chain; its type is never shown', () => {
  const at = '2030-01-02T04:00:05.000Z';
  const unknown = between({
    timestamp: at,
    type: 'event_msg',
    payload: { type: 'EXAMPLE_CANARY' },
  });
  // The next total only starts a new chain: a gap, never a count moved past the unknown line.
  const lines = read(textOf(unknown));
  assert.deepEqual(clientGapsOf(lines), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  assert.deepEqual(outsideOf(textOf(unknown)), [['event_msg.(other)']]);
  assert.ok(!JSON.stringify(outsideOf(textOf(unknown))).includes('EXAMPLE_CANARY'));
  // A line type is shown as a placeholder too, whatever its form.
  const typed = between({ timestamp: at, type: 'EXAMPLE_CANARY', payload: {} });
  assert.deepEqual(outsideOf(textOf(typed)), [['type.(other)']]);
  // Twin: an event measured to carry no usage total keeps the chain and is not judged.
  const known = between({
    timestamp: at,
    type: 'event_msg',
    payload: { type: 'item_completed', content_token_count: 3 },
  });
  assert.deepEqual(usageTimes(read(textOf(known))), usageTimes(read(fixtureText(name))));
  assert.deepEqual(clientGapsOf(read(textOf(known))), []);
  assert.deepEqual(outsideOf(textOf(known)), []);
});

test('an answer of the reviewer of the client keeps the chain, in its measured shape only', () => {
  const answer = {
    type: 'raw_response_completed',
    response_id: 'EXAMPLE_CANARY',
    guardian: { parent_turn_id: 'toy', model: 'example-reviewer', incomplete_error: false },
    token_usage: { input_tokens: 11, output_tokens: 7 },
    usage_metadata: null,
  };
  const lineOf = (payload: object) =>
    textOf(between({ timestamp: '2030-01-02T04:00:05.000Z', type: 'event_msg', payload }));
  // One file cannot show that the reviewer's own rollout holds it, so it is a gap. No total is lost.
  assert.deepEqual(usageTimes(read(lineOf(answer))), usageTimes(read(fixtureText(name))));
  assert.deepEqual(clientGapsOf(read(lineOf(answer))), [gap('usage', 'invalid_record')]);
  assert.deepEqual(outsideOf(lineOf(answer)), []);
  // An older reader lost the next total as well. Only that gap can retire here.
  const readable = new Set<string>();
  const text = lineOf(answer);
  const caller = { ...unattributed, readable } as typeof unattributed;
  readTelemetryRecord(codexRolloutSource, recordOf(text), caller);
  const all = text.trimEnd().split('\n');
  const at = all.findIndex((line) => line.includes('raw_response_completed'));
  const next = all.findIndex((line, index) => index > at && line.includes('"token_count"'));
  assert.deepEqual(
    [...readable],
    [next].map((index) => sha256(`codex-rollout\n${thread}\ngap\nusage\n${index}`)),
  );
  // An answer of the thread itself, or one in another form, may hold what nothing else records.
  const { guardian, ...own } = answer;
  for (const other of [
    own,
    { ...answer, response_id: null },
    { ...answer, guardian: null },
    { ...answer, extra: 1 },
    { ...answer, guardian: { ...guardian, extra: 1 } },
  ])
    assert.deepEqual(clientGapsOf(read(lineOf(other))), [
      gap('usage', 'invalid_record'),
      gap('usage', 'missing_usage'),
    ]);
});

test('an inter-agent line keeps the chain only in its measured shape, without a number', () => {
  const at = '2030-01-02T04:00:05.000Z';
  const counted = between({
    timestamp: at,
    type: 'inter_agent_communication_metadata',
    payload: { trigger_turn: false, total_token_usage: 5 },
  });
  assert.deepEqual(clientGapsOf(read(textOf(counted))), [
    gap('usage', 'invalid_record'),
    gap('usage', 'missing_usage'),
  ]);
  assert.deepEqual(outsideOf(textOf(counted)), [
    ['inter_agent_communication_metadata.total_token_usage'],
  ]);
  // Twin: the measured shape keeps the chain.
  const measured = between({
    timestamp: at,
    type: 'inter_agent_communication_metadata',
    payload: { trigger_turn: true },
    ordinal: 6,
  });
  assert.deepEqual(usageTimes(read(textOf(measured))), usageTimes(read(fixtureText(name))));
  assert.deepEqual(clientGapsOf(read(textOf(measured))), []);
  assert.deepEqual(outsideOf(textOf(measured)), []);
});

test('a measured turn-context member that holds a number leaves its turn a gap', () => {
  const counted = textOf(secondTurn({ active_permission_profile: { id: 'example', tokens: 1 } }));
  assert.equal(eventsOf(read(counted)).filter((event) => event.kind === 'usage').length, 2);
  assert.deepEqual(outsideOf(counted), [['turn_context.active_permission_profile']]);
  const meta = rows();
  meta[0].payload.agent_nickname = { name: 'example', count: 2 };
  assert.deepEqual(clientGapsOf(read(textOf(meta))), [gap('source', 'invalid_record', 1, null)]);
  assert.deepEqual(outsideOf(textOf(meta)), [['session_meta.agent_nickname']]);
});

test('a gap of several lines names no version; a failed rollout keeps its gap id under any version', () => {
  const text = `${fixtureText(name)}{"type":"event_msg"\n[1]\n`;
  assert.deepEqual(
    clientGapsOf(read(text)).filter((entry) => entry.dimension === 'source'),
    [gap('source', 'invalid_record', 2, null)],
  );
  const anonymous = rows();
  delete anonymous[0].payload.id;
  const first = eventsOf(read(textOf(anonymous)));
  anonymous[0].payload.cli_version = '9.8.7';
  const newer = eventsOf(read(textOf(anonymous)));
  assert.equal(newer[0]!.eventId, first[0]!.eventId);
  // Twin: a change beyond the version is another reading, with another id.
  anonymous[0].payload.cwd = '/work/example-other';
  assert.notEqual(eventsOf(read(textOf(anonymous)))[0]!.eventId, first[0]!.eventId);
});

test("a helper's file repeats its caller's head and still counts its first answer", () => {
  const [meta, ...rest] = rows();
  const spawn = { parent_thread_id: 'example-caller', depth: 1 };
  const own = {
    ...meta,
    payload: { ...meta.payload, source: { subagent: { thread_spawn: spawn } } },
  };
  const head = { ...meta, payload: { ...meta.payload, id: 'example-caller' } };
  const expected = usageTimes(read(textOf([own, ...rest])));
  assert.equal(expected.length, 2);
  assert.deepEqual(usageTimes(read(textOf([own, head, ...rest]))), expected);
  // Anywhere else, in another shape or in a file that is no helper's, it may stand for a lost count.
  for (const lines of [
    [own, ...rest.slice(0, 1), head, ...rest.slice(1)],
    [own, { ...head, payload: { ...head.payload, example_count: 7 } }, ...rest],
    [meta, head, ...rest],
  ])
    assert.equal(usageTimes(read(textOf(lines))).length, 1);
});
