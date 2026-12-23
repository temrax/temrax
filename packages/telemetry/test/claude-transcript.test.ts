// The Claude Code transcript source against its recorded example: one usage per model call, read
// by structure whatever client version wrote it (REQ-OBS-018), claim 8 at the line and record level,
// claim 13 (a line outside the reading and a model call without usage are gaps, never zero).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TelemetryContext } from '@temrax/core/observation';
import { claudeTranscriptSource, readTelemetryRecord } from '../src/index.ts';
import {
  eventsOf,
  fixtureText,
  clientGapsOf,
  clientVersion,
  kindsOf,
  recordOf,
  telemetry,
} from './support.ts';

const name = 'claude-transcript-2.1.334.jsonl';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const session = sha256('claude-session\nexample-session-1');
const unattributed = { ...telemetry, context: { delivery: 'example-delivery-7' } };
const readAll = (text: string, context: TelemetryContext = unattributed) =>
  readTelemetryRecord(claudeTranscriptSource, recordOf(text), context);
// The turns have a test of their own at the end.
const read = (text: string, context?: TelemetryContext) =>
  readAll(text, context).filter((line) => JSON.parse(line).kind !== 'time_span');
// The member names of every line outside the reading, as the reader reports them; a line inside
// the reading is reported with no member.
const judged = (text: string) => {
  const names: (readonly string[])[] = [];
  readTelemetryRecord(claudeTranscriptSource, recordOf(text), unattributed, (members) =>
    names.push(members),
  );
  return names;
};
const outsideOf = (text: string) => judged(text).filter((members) => members.length > 0);
const rows = () =>
  fixtureText(name)
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const textOf = (lines: object[]) => lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
// A gap that stands for several lines names no client version; one of a message names the
// version of the line that wrote it.
const gap = (
  dimension: string,
  reason: string,
  records = 1,
  clientVersion: string | null = null,
) => ({
  dimension,
  reason,
  records,
  clientVersion,
});

test('a mismatched tier split leaves the version 1 message usage intact', () => {
  const [message] = rows().slice(1);
  message.effort = 'high';
  const [clean] = eventsOf(read(textOf([message])));
  assert.ok(clean?.kind === 'usage' && clean.schemaVersion === 2);
  assert.equal(
    clean.eventId,
    sha256(`claude-transcript\n${session}\nusage\nmessage\nexample-message-1`),
  );
  assert.deepEqual(clean.payload.cacheWriteTiers, { fiveMinutes: 0, oneHour: 200 });
  assert.equal(clean.payload.effort, 'high');
  message.message.usage.cache_creation.ephemeral_5m_input_tokens = 1;
  assert.deepEqual(eventsOf(read(textOf([message]))), [
    { ...clean, payload: { ...clean.payload, cacheWriteTiers: null } },
  ]);
});

test('effort is optional and never divides copies of the same transcript message', () => {
  const [, first, second] = rows();
  first.effort = 'high';
  second.effort = 'low';
  const [clean] = eventsOf(read(textOf([first])));
  assert.ok(clean?.kind === 'usage' && clean.schemaVersion === 2);
  assert.deepEqual(eventsOf(read(textOf([first, second]))), [clean]);
  for (const effort of ['High', 'x.high', 'sk-' + 'a'.repeat(20)]) {
    first.effort = effort;
    assert.deepEqual(eventsOf(read(textOf([first, second]))), [
      { ...clean, payload: { ...clean.payload, effort: null } },
    ]);
  }
});

test('the recorded example gives one usage per model call in the neutral token form', () => {
  const events = eventsOf(read(fixtureText(name)));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['usage', 'usage'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'claude-transcript',
      adapterVersion: 3,
      formatVersion: 'structure-1',
      clientVersion: '2.1.334',
    });
    assert.deepEqual(event.context, {
      delivery: 'example-delivery-7',
      session,
      client: 'claude-code',
    });
  }
  assert.deepEqual(
    events.map((event) => [event.occurredAt, event.payload]),
    [
      [
        '2030-01-02T03:00:05.000Z',
        {
          provider: 'anthropic',
          model: 'example-model-a',
          billing: null,
          effort: null,
          contextWindow: null,
          contextTokens: 3210,
          cacheWriteTiers: { fiveMinutes: 0, oneHour: 200 },
          tokens: { input: 3210, cachedInput: 3000, cacheWrite: 200, output: 40, reasoning: 15 },
        },
      ],
      [
        '2030-01-02T03:00:20.000Z',
        {
          provider: 'anthropic',
          model: 'example-model-a',
          billing: null,
          effort: null,
          contextWindow: null,
          contextTokens: 3215,
          cacheWriteTiers: { fiveMinutes: 0, oneHour: 0 },
          tokens: { input: 3215, cachedInput: 3210, cacheWrite: 0, output: 60, reasoning: null },
        },
      ],
    ],
  );
});

test('a growing transcript keeps its event ids; a caller session is kept', () => {
  const lines = rows();
  const early = eventsOf(read(textOf(lines.slice(0, 3)))).map((event) => event.eventId);
  const later = eventsOf(read(textOf(lines))).map((event) => event.eventId);
  assert.equal(early.length, 1);
  assert.equal(later[0], early[0]);
  const named = eventsOf(read(fixtureText(name), telemetry));
  assert.deepEqual(
    named.map((event) => [event.kind, event.context.session]),
    [
      ['usage', telemetry.context.session],
      ['usage', telemetry.context.session],
    ],
  );
});

test('a line above the line bound is a counted gap; the record is read on', () => {
  const long = JSON.stringify({
    type: 'user',
    sessionId: 'example-session-1',
    version: '2.1.334',
    message: { content: 'x'.repeat(8 * 1024 * 1024) },
  });
  const lines = read(`${long}\n${fixtureText(name)}`);
  assert.deepEqual(kindsOf(lines), ['gap', 'usage', 'usage']);
  assert.deepEqual(clientGapsOf(lines), [gap('source', 'invalid_record')]);
});

test('claim 8: unreadable lines and an unfinished last line are counted gaps; the rest is read', () => {
  const text = fixtureText(name);
  const lines = read(`${text}{"type":"assistant"\n[1]\n{"type":"system"`);
  assert.deepEqual(kindsOf(lines), ['gap', 'gap', 'usage', 'usage']);
  assert.deepEqual(clientGapsOf(lines), [
    gap('source', 'invalid_record', 2),
    gap('source', 'invalid_record'),
  ]);
  // Two sessions in one transcript are no transcript of one session.
  const mixed = rows();
  mixed[4].sessionId = 'example-session-2';
  assert.deepEqual(clientGapsOf(read(textOf(mixed))), [gap('source', 'invalid_record')]);
});

// Each event with its version attribute set aside: what the reading made of the line.
const withoutVersion = (lines: readonly string[]) =>
  eventsOf(lines).map((event) => ({ ...event, source: { ...event.source, clientVersion: null } }));

test('REQ-OBS-018: the same lines under another client version, or none, give the same events', () => {
  const recorded = read(fixtureText(name));
  const other = rows().map((line) => ({ ...line, version: '9.8.7' }));
  const none = rows().map(({ version, ...line }) => line);
  for (const [label, text, attribute] of [
    ['another version', textOf(other), '9.8.7'],
    ['no version', textOf(none), null],
  ] as const) {
    const lines = read(text);
    assert.deepEqual(withoutVersion(lines), withoutVersion(recorded), label);
    assert.deepEqual(eventsOf(lines).map(clientVersion), [attribute, attribute], label);
  }
  // A version the event schema cannot hold is kept as no version, never refused.
  const odd = rows().map((line) => ({ ...line, version: ' 2.1 beta' }));
  assert.deepEqual(
    eventsOf(read(textOf(odd))).map((event) => [event.kind, clientVersion(event)]),
    [
      ['usage', null],
      ['usage', null],
    ],
  );
});

test('REQ-OBS-018: each event carries the version of its own line; a grown transcript keeps them', () => {
  const lines = rows();
  lines[4] = { ...lines[4], version: '9.8.7' };
  const events = eventsOf(read(textOf(lines)));
  assert.deepEqual(events.map(clientVersion), ['2.1.334', '9.8.7']);
  // Read again after it grew under a newer client, the earlier message is byte-equal.
  const early = read(textOf(rows().slice(0, 3)));
  const grown = read(textOf(lines));
  assert.equal(early.length, 1);
  assert.equal(grown[0], early[0]);
  // Two copies of one message written by two client versions are one message, with the version of
  // the first copy.
  const copies = rows();
  copies[2] = { ...copies[2], version: '9.8.7' };
  assert.deepEqual(
    eventsOf(read(textOf(copies))).map((event) => [event.kind, clientVersion(event)]),
    [
      ['usage', '2.1.334'],
      ['usage', '2.1.334'],
    ],
  );
});

test('claim 8 and 13: a line outside the reading is a counted gap, never read; its members are named', () => {
  const outside = rows();
  outside[4] = { ...outside[4], exampleMember: true };
  outside[4].message = { ...outside[4].message, example_part: 1 };
  const lines = read(textOf(outside));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.deepEqual(outsideOf(textOf(outside)), [['exampleMember', 'message.example_part']]);
  // Twin: the recorded lines are inside the reading; each assistant line is judged once.
  assert.deepEqual(outsideOf(fixtureText(name)), []);
  assert.equal(judged(fixtureText(name)).length, 3);
  assert.equal(judged(textOf(outside)).length, 3);
  // A member name of another form is named as one placeholder, never as written.
  const named = rows();
  named[4] = { ...named[4], 'example key/1': 1 };
  assert.deepEqual(outsideOf(textOf(named)), [['(other)']]);
});

test('the reading names the members measured on recorded lines; none of them is read as a count', () => {
  const widened = rows();
  for (const index of [1, 2, 4]) {
    widened[index] = {
      ...widened[index],
      toolLimits: { tools: ['example-tool'] },
      attributionPlugin: 'example-plugin',
      closesQuietTurn: false,
      isApiErrorMessage: false,
      entrypointInherited: true,
    };
    widened[index].message = {
      ...widened[index].message,
      safeguard_results: [{ type: 'example', status: { type: 'example', tool_uses: {} } }],
    };
  }
  assert.deepEqual(outsideOf(textOf(widened)), []);
  assert.deepEqual(withoutVersion(read(textOf(widened))), withoutVersion(read(fixtureText(name))));
});

test('claim 13: a model call without usage or with an unreadable counter is a gap, never zero', () => {
  const withoutUsage = rows();
  delete withoutUsage[4].message.usage;
  const lines = read(textOf(withoutUsage));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'missing_usage', 1, '2.1.334')]);
  for (const change of [
    (usage: any) => (usage.output_tokens = -1),
    (usage: any) => (usage.cache_read_input_tokens = 1.5),
    (usage: any) => delete usage.input_tokens,
    (usage: any) => (usage.iterations = [{ model: 'example-advisor', input_tokens: 1 }]),
  ]) {
    const broken = rows();
    change(broken[4].message.usage);
    assert.deepEqual(clientGapsOf(read(textOf(broken))), [
      gap('usage', 'invalid_record', 1, '2.1.334'),
    ]);
  }
  const text = fixtureText(name).replace(
    '"output_tokens":60',
    '"output_tokens":59.99999999999999999',
  );
  assert.deepEqual(clientGapsOf(read(text)), [gap('usage', 'invalid_record', 1, '2.1.334')]);
});

test('a message written twice with different usage is a gap, not two usages and not one of them', () => {
  const conflicting = rows();
  conflicting[2].message.usage = { ...conflicting[2].message.usage, output_tokens: 41 };
  const lines = read(textOf(conflicting));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.equal((eventsOf(lines)[0]!.payload as { tokens: { output: number } }).tokens.output, 60);
});

test('a thinking count above the output is not taken as reasoning', () => {
  const lines = rows();
  lines[1].message.usage.output_tokens_details.thinking_tokens = 41;
  lines[2].message.usage.output_tokens_details.thinking_tokens = 41;
  const [usage] = eventsOf(read(textOf(lines)));
  assert.equal((usage!.payload as { tokens: { reasoning: unknown } }).tokens.reasoning, null);
});

test('claim 8: unknown members or a malformed assistant line are gaps', () => {
  const line = '2.1.334';
  const variants: [string, (lines: any[]) => void, object][] = [
    [
      'usage member',
      (lines) => (lines[4].message.usage.example_tokens = 1),
      gap('usage', 'invalid_record', 1, line),
    ],
    [
      'nested member',
      (lines) => (lines[4].message.usage.cache_creation.example = 1),
      gap('usage', 'invalid_record', 1, line),
    ],
    [
      'iteration member',
      (lines) => (lines[4].message.usage.iterations[0].example = 1),
      gap('usage', 'invalid_record', 1, line),
    ],
    [
      'iteration sum',
      (lines) => (lines[4].message.usage.iterations[0].output_tokens = 59),
      gap('usage', 'invalid_record', 1, line),
    ],
    ['message member', (lines) => (lines[4].message.example = 1), gap('usage', 'invalid_record')],
    ['line member', (lines) => (lines[4].example = 1), gap('usage', 'invalid_record')],
    ['message id', (lines) => delete lines[4].message.id, gap('source', 'invalid_record')],
    [
      'service tier',
      (lines) => (lines[4].message.usage.service_tier = 1),
      gap('usage', 'invalid_record', 1, line),
    ],
  ];
  for (const [label, change, expected] of variants) {
    const changed = rows();
    change(changed);
    const lines = read(textOf(changed));
    assert.deepEqual(clientGapsOf(lines), [expected], label);
    assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1, label);
  }
});

test('every copy of a message is judged by its exact tokens; a differing copy is a gap', () => {
  const text = fixtureText(name);
  const at = text.indexOf(
    '"output_tokens":40',
    text.indexOf('example-message-1', text.indexOf('example-message-1') + 1),
  );
  const second = `${text.slice(0, at)}"output_tokens":40.00000000000000001${text.slice(at + '"output_tokens":40'.length)}`;
  const lines = read(second);
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.equal(eventsOf(lines).filter((event) => event.kind === 'usage').length, 1);
});

test('an iteration of another model is a gap even when the sums still agree', () => {
  const advised = rows();
  const usage = advised[4].message.usage;
  usage.iterations.push({
    type: 'message',
    model: 'example-advisor',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  });
  assert.deepEqual(clientGapsOf(read(textOf(advised))), [
    gap('usage', 'invalid_record', 1, '2.1.334'),
  ]);
  const same = rows();
  same[4].message.usage.iterations[0].model = 'example-model-a';
  assert.deepEqual(clientGapsOf(read(textOf(same))), []);
});

test('a refused copy refuses its whole message, even beside a readable copy', () => {
  const broken = rows();
  broken[2].message.usage.output_tokens = 41;
  broken[2].message.usage.iterations[0].output_tokens = 41;
  delete broken[2].message.model;
  const lines = read(textOf(broken));
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.deepEqual(
    eventsOf(lines)
      .filter((event) => event.kind === 'usage')
      .map((event) => (event.payload as { tokens: { output: number } }).tokens.output),
    [60],
  );
});

test('a copy with an invalid time refuses its message, in either order', () => {
  for (const index of [1, 2]) {
    const broken = rows();
    broken[index].timestamp = '2030-02-30T03:00:05.000Z';
    const lines = read(textOf(broken));
    assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')], String(index));
    assert.deepEqual(
      eventsOf(lines)
        .filter((event) => event.kind === 'usage')
        .map((event) => (event.payload as { tokens: { output: number } }).tokens.output),
      [60],
    );
  }
});

test('a version the event reader refuses is kept as no version, never a gap', () => {
  // Built here: a version in the form of an access key, which the event reader refuses.
  const keyShaped = ['AKIA', 'X'.repeat(16)].join('');
  const refused = rows().map((line) => ({ ...line, version: keyShaped }));
  const events = eventsOf(read(textOf(refused)));
  assert.deepEqual(
    events.map((event) => [event.kind, clientVersion(event)]),
    [
      ['usage', null],
      ['usage', null],
    ],
  );
  assert.deepEqual(withoutVersion(read(textOf(refused))), withoutVersion(read(fixtureText(name))));
});

test('a measured member that holds a number is outside the reading', () => {
  const counted = rows();
  counted[4] = { ...counted[4], toolLimits: { tools: ['example-tool'], input_tokens: 7 } };
  const lines = read(textOf(counted));
  assert.deepEqual(kindsOf(lines), ['usage', 'gap']);
  assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record')]);
  assert.deepEqual(outsideOf(textOf(counted)), [['toolLimits']]);
  const safeguards = rows();
  safeguards[4].message = { ...safeguards[4].message, safeguard_results: [{ type: 'x', n: 1 }] };
  assert.deepEqual(outsideOf(textOf(safeguards)), [['message.safeguard_results']]);
  // Twin: the same members without a number are inside.
  const plain = rows();
  plain[4] = { ...plain[4], toolLimits: { tools: ['example-tool'] } };
  assert.deepEqual(outsideOf(textOf(plain)), []);
  assert.deepEqual(kindsOf(read(textOf(plain))), ['usage', 'usage']);
});

test('an unknown member of an iteration cache creation is named', () => {
  const nested = rows();
  nested[4].message.usage.iterations[0].cache_creation.example_tokens = 1;
  assert.deepEqual(outsideOf(textOf(nested)), [
    ['message.usage.iterations.cache_creation.example_tokens'],
  ]);
  assert.deepEqual(clientGapsOf(read(textOf(nested))), [
    gap('usage', 'invalid_record', 1, '2.1.334'),
  ]);
});

test('a transcript of two sessions is one gap whose id no client version decides', () => {
  const two = rows();
  two[4].sessionId = 'example-session-2';
  const first = eventsOf(read(textOf(two)));
  const newer = eventsOf(read(textOf(two.map((line) => ({ ...line, version: '9.8.7' })))));
  assert.deepEqual(clientGapsOf(read(textOf(two))), [gap('source', 'invalid_record')]);
  assert.equal(newer.length, 1);
  assert.equal(newer[0]!.eventId, first[0]!.eventId);
  // Twin: a change beyond the version is another reading, with another id.
  const other = structuredClone(two);
  other[1].message.usage.output_tokens = 41;
  assert.notEqual(eventsOf(read(textOf(other)))[0]!.eventId, first[0]!.eventId);
});

test('a turn runs from its prompt to the first answer that ends it, and only a typed prompt was awaited', () => {
  const [prompt, , , result, answer] = rows();
  const at = (second: number) => `2030-01-02T03:00:${String(second).padStart(2, '0')}.000Z`;
  const asked = (second: number, more: object = {}) => ({
    ...prompt,
    uuid: `prompt-${second}`,
    timestamp: at(second),
    ...more,
  });
  const answered = (second: number, stop: string, more: object = {}) => ({
    ...answer,
    timestamp: at(second),
    message: { ...answer.message, id: `answer-${second}`, stop_reason: stop },
    ...more,
  });
  const lines = [
    asked(1),
    answered(2, 'tool_use'),
    { ...result, timestamp: at(3) },
    // Neither a subagent's end nor a second prompt ends the turn or starts another one.
    answered(4, 'end_turn', { isSidechain: true }),
    asked(5),
    answered(6, 'end_turn'),
    answered(7, 'end_turn'),
    // The client summed up the conversation, and it started a turn itself.
    asked(8, { isCompactSummary: true }),
    asked(9, { isMeta: true }),
    answered(12, 'stop_sequence'),
    asked(20),
    answered(25, 'end_turn'),
  ];
  const spans = (text: string) => {
    const open = new Map<string, number>();
    return eventsOf(readAll(text)).flatMap((event) => {
      if (event.kind !== 'time_span') return [];
      const { span, edge, activity, waitReason, phase } = event.payload;
      assert.deepEqual([phase, clientVersion(event)], ['turn', '2.1.334']);
      const second = Number(event.occurredAt!.slice(17, 19));
      if (edge === 'end') return [[activity, waitReason, open.get(span), second]];
      open.set(span, second);
      return [];
    });
  };
  const expected = [
    ['work', null, 1, 6],
    ['work', null, 9, 12],
    ['wait', 'owner', 12, 20],
    ['work', null, 20, 25],
  ];
  assert.deepEqual(spans(textOf(lines)), expected);
  // A longer file keeps every event, and no text of a prompt leaves the reading.
  const early = readAll(textOf(lines.slice(0, 7)));
  const all = readAll(textOf(lines));
  assert.ok(early.every((line) => all.includes(line)));
  assert.ok(!all.join('').includes('Example prompt text'));

  // A prompt outside the closed reading is a counted gap, and what it began stays unknown.
  const unknown = lines.with(10, asked(20, { exampleMember: 1 }));
  assert.deepEqual(spans(textOf(unknown)), expected.slice(0, 2));
  assert.deepEqual(clientGapsOf(readAll(textOf(unknown))), [gap('time', 'invalid_record')]);
  assert.deepEqual(outsideOf(textOf(unknown)), [['exampleMember']]);
});

test("the advisor's and a subagent's answers stand apart, each with how it was paid", () => {
  const [, message] = rows();
  const route = (credential: string) => ({
    type: 'api-request-route',
    provider: 'anthropic',
    credential,
    sessionId: 'example-session-1',
  });
  const answer = (id: string, more: object = {}) => ({
    ...structuredClone(message),
    ...more,
    message: { ...structuredClone(message.message), id },
  });
  const advised = answer('advised');
  const [own] = advised.message.usage.iterations;
  const advice = {
    ...own,
    type: 'advisor_message',
    model: 'example-advisor',
    input_tokens: 500,
    output_tokens: 70,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  };
  advised.message.usage.iterations = [own, advice];
  const lines = [
    answer('unknown'),
    route('login'),
    advised,
    answer('helped', { isSidechain: true, agentId: 'example-agent' }),
    route('key'),
    answer('paid'),
    route('something else'),
    answer('again'),
  ];
  const usages = (text: string) =>
    eventsOf(read(text)).flatMap((event) =>
      event.kind === 'usage'
        ? [[event.context.role, event.payload.model, event.payload.billing, event.payload.tokens]]
        : [],
    );
  const tokens = { input: 3210, cachedInput: 3000, cacheWrite: 200, output: 40, reasoning: 15 };
  const model = 'example-model-a';
  assert.deepEqual(usages(textOf(lines)), [
    [undefined, model, null, tokens],
    [undefined, model, 'subscription', tokens],
    [
      'advisor',
      'example-advisor',
      'subscription',
      { input: 500, cachedInput: 0, cacheWrite: 0, output: 70, reasoning: null },
    ],
    ['helper', model, 'subscription', tokens],
    [undefined, model, 'api', tokens],
    [undefined, model, null, tokens],
  ]);
  // An older reader left one gap for the message with advice. Only that gap can retire.
  const readable = new Set<string>();
  readTelemetryRecord(claudeTranscriptSource, recordOf(textOf(lines)), {
    ...unattributed,
    readable,
  } as TelemetryContext);
  assert.deepEqual([...readable], [sha256(`claude-transcript\n${session}\ngap\nmessage\nadvised`)]);
  // An advisor without a model, another kind of iteration of another model and a wrong sum stay gaps.
  for (const change of [
    { ...advice, model: undefined },
    { ...advice, type: 'message' },
    { ...advice, output_tokens: '70' },
  ]) {
    advised.message.usage.iterations = [own, change];
    const lines = read(textOf([advised]));
    assert.deepEqual(clientGapsOf(lines), [gap('usage', 'invalid_record', 1, '2.1.334')]);
  }
});
