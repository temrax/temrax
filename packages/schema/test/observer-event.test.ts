import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import {
  ObserverEventRefusal,
  parseJournalEntry,
  parseObserverEvent,
} from '@temrax/schema/observer-event';

const folder = new URL('./fixtures/observer-event-v1/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, folder), 'utf8');
const kinds = readdirSync(folder)
  .filter((name) => name !== 'journal-entry.json')
  .map((name) => name.replace(/\.json$/u, ''));
const event = (kind: string) => JSON.parse(read(kind + '.json'));
const entry = () => JSON.parse(read('journal-entry.json'));
const json = JSON.stringify;
const toyToken = ['sk', 'invented'.repeat(5)].join('-');

function refused(text: string, code: string, freeText = false): void {
  assert.throws(
    () => parseObserverEvent(text, { freeText }),
    (error) =>
      error instanceof ObserverEventRefusal &&
      error.code === code &&
      !error.message.includes(toyToken) &&
      error.cause === undefined,
    text.slice(0, 160),
  );
}
function accepted(text: string, freeText = false): void {
  assert.deepEqual(parseObserverEvent(text, { freeText }), JSON.parse(text));
}

test('every event kind has a valid version-1 example that reads back unchanged', () => {
  assert.equal(kinds.length, 11);
  for (const kind of kinds) {
    assert.equal(event(kind).kind, kind);
    accepted(read(kind + '.json'));
  }
});

test('claim 8: every kind refuses an unknown or invalid version beside its valid twin', () => {
  for (const kind of kinds) {
    const text = json(event(kind));
    accepted(text.replace('"schemaVersion":1', '"schemaVersion":10e-1'));
    for (const [token, code] of [
      ['2', 'unsupported_version'],
      ['1e9999', 'unsupported_version'],
      ['0', 'invalid_document'],
      ['-1', 'invalid_document'],
      ['1.5', 'invalid_document'],
      ['1.00000000000000001', 'invalid_document'],
      ['"1"', 'invalid_document'],
      ['null', 'invalid_document'],
    ] as const)
      refused(text.replace('"schemaVersion":1', '"schemaVersion":' + token), code);
    const missing = event(kind);
    delete missing.schemaVersion;
    refused(json(missing), 'invalid_document');
  }
  refused('{', 'invalid_json');
  refused('[]', 'invalid_document');
});

test('claim 8: unknown kinds and fields are refused at every level', () => {
  for (const kind of kinds) {
    for (const edit of [
      (value: any) => (value.kind = 'unknown_kind'),
      (value: any) => (value.extra = 1),
      (value: any) => (value.payload.extra = 1),
      (value: any) => (value.context.extra = 'toy'),
      (value: any) => (value.source.extra = 'toy'),
      (value: any) => delete value.context,
      (value: any) => delete value.observedAt,
      (value: any) => (value.stream = 'other'),
      (value: any) => (value.source.adapterVersion = 0),
      (value: any) => (value.eventId = 'A'.repeat(64)),
    ]) {
      const value = event(kind);
      edit(value);
      refused(json(value), 'invalid_document');
    }
  }
  // A payload of another kind never satisfies the declared kind.
  const value = event('cost');
  value.kind = 'merge';
  refused(json(value), 'invalid_document');
});

test('duplicate, escaped duplicate and prototype keys are refused', () => {
  const text = read('merge.json');
  refused(text.replace('"kind"', '"kind": "merge", "kind"'), 'invalid_document');
  refused(text.replace('"kind"', '"kin\\u0064": "merge", "kind"'), 'invalid_document');
  refused(text.replace('"kind"', '"__proto__": {}, "kind"'), 'invalid_document');
  refused(
    text.replace('"delivery": "TOY.1",', '"constructor": "toy", "delivery": "TOY.1",'),
    'invalid_document',
  );
});

test('T5: prompts, answers, paths and transcripts have no field to enter through', () => {
  for (const field of ['prompt', 'answer', 'text', 'message', 'path', 'transcriptPath', 'title']) {
    for (const kind of kinds) {
      const value = event(kind);
      value.payload[field] = 'toy text';
      refused(json(value), 'invalid_document');
    }
    const value = event('usage');
    value.context[field] = 'toy';
    refused(json(value), 'invalid_document');
  }
});

test('T5: identifiers hold no path, address, space or raw session identifier', () => {
  const twin = event('usage');
  accepted(json(twin));
  for (const [field, text] of [
    ['run', 'C:/toy/run'],
    ['run', 'C:toy'],
    ['run', '/home/toy'],
    ['run', '..'],
    ['run', '.hidden'],
    ['run', 'two words'],
    ['run', 'toy\\run'],
    ['run', 'toy@example.invalid'],
    ['run', 'x'.repeat(65)],
    ['delivery', 'https://example.invalid/toy'],
    ['session', ['01234567', '89ab', 'cdef', '0123', '456789abcdef'].join('-')],
    ['session', 'E'.repeat(64)],
    ['role', 'Toy-Role'],
    ['client', 'toy client'],
  ]) {
    const value = event('usage');
    value.context[field!] = text;
    refused(json(value), 'invalid_document');
  }
  for (const model of [
    'toy/model',
    'toy model',
    'toy@model',
    'C:private.txt',
    'toy:model',
    'x'.repeat(129),
  ]) {
    const value = event('usage');
    value.payload.model = model;
    refused(json(value), 'invalid_document');
    const entry = JSON.parse(read('journal-entry.json'));
    entry.event.payload.model = model;
    assert.throws(() => parseJournalEntry(json(entry)), { code: 'invalid_document' });
  }
  const value = event('usage');
  value.payload.model = 'toy.model-1[1m]';
  accepted(json(value));
  const entry = JSON.parse(read('journal-entry.json'));
  entry.event.payload.model = 'toy.model-1[1m]';
  assert.doesNotThrow(() => parseJournalEntry(json(entry)));
});

test('T5: free text is off by default and only a bounded single line where switched on', () => {
  for (const kind of ['intervention', 'amendment']) {
    const value = event(kind);
    value.payload.note = 'Toy note: the owner clarified the toy scope.';
    refused(json(value), 'free_text_refused');
    assert.throws(() => parseObserverEvent(json(value)), { code: 'free_text_refused' });
    accepted(json(value), true);
    for (const note of [
      '',
      'first line\nsecond line',
      'tab\tinside',
      'x'.repeat(257),
      'line\u2028separator',
    ]) {
      value.payload.note = note;
      refused(json(value), 'invalid_document', true);
    }
    value.payload.note = 'key ' + toyToken;
    refused(json(value), 'secret_value', true);
  }
  // No other kind has a free-text field, even with the switch on.
  const value = event('usage');
  value.payload.note = 'toy';
  refused(json(value), 'invalid_document', true);
});

test('fixed secret shapes are refused in every string, including keys and identifiers', () => {
  const value = event('merge');
  value.context.run = toyToken.slice(0, 30);
  refused(json(value), 'secret_value');
  refused(json({ ...event('merge'), [toyToken]: 1 }), 'secret_value');
  refused(
    read('merge.json').replace('"merge"', '"\\u0073k-' + 'invented'.repeat(4) + '"'),
    'secret_value',
  );
});

test('claim 13: missing values are null or a gap, never zero, and only a gap may lack a version', () => {
  const twin = event('usage');
  twin.payload.tokens = {
    input: 0,
    cachedInput: null,
    cacheWrite: null,
    output: null,
    reasoning: null,
  };
  accepted(json(twin));
  twin.payload.tokens.input = null;
  refused(json(twin), 'invalid_document');
  for (const kind of kinds.filter((name) => name !== 'gap')) {
    const value = event(kind);
    value.source.formatVersion = null;
    refused(json(value), 'invalid_document');
  }
  const gap = event('gap');
  gap.source.formatVersion = null;
  accepted(json(gap));
  for (const edit of [
    (value: any) => (value.payload.records = 0),
    (value: any) => (value.payload.reason = 'zero'),
    (value: any) => (value.payload.dimension = 'anything'),
  ]) {
    const value = event('gap');
    edit(value);
    refused(json(value), 'invalid_document');
  }
});

test('counts and amounts are exact nonnegative numbers', () => {
  for (const [path, token, expected] of [
    ['input', '1200', 'accept'],
    ['input', '-1', 'invalid_document'],
    ['input', '1.5', 'invalid_document'],
    ['input', '9007199254740992', 'invalid_document'],
    ['input', '"1200"', 'invalid_document'],
  ] as const) {
    const text = read('usage.json').replace('"input": 1200', `"input": ${token}`);
    if (expected === 'accept') accepted(text);
    else refused(text, expected);
  }
  for (const [token, expected] of [
    ['0', 'accept'],
    ['0.000001', 'accept'],
    ['-1e-9999', 'invalid_document'],
    ['9007199254740991.5', 'invalid_document'],
  ] as const) {
    const text = read('cost.json').replace('"amountUsd": 0.25', `"amountUsd": ${token}`);
    if (expected === 'accept') assert.doesNotThrow(() => parseObserverEvent(text));
    else refused(text, expected);
  }
  const value = event('intervention');
  value.payload.count = 0;
  refused(json(value), 'invalid_document');
});

test('timestamps are UTC and exist in the calendar', () => {
  for (const [time, expected] of [
    ['2026-01-02T03:04:05Z', 'accept'],
    ['2026-01-02T03:04:05.123456789Z', 'accept'],
    ['2028-02-29T00:00:00Z', 'accept'],
    ['2026-02-29T00:00:00Z', 'invalid_document'],
    ['2026-01-02T24:00:00Z', 'invalid_document'],
    ['2026-01-02T23:59:60Z', 'invalid_document'],
    ['2026-01-02T03:04:05+01:00', 'invalid_document'],
    ['2026-01-02T03:04:05', 'invalid_document'],
    ['2026-01-02T03:04:05.1234567890Z', 'invalid_document'],
    ['2026-01-02 03:04:05Z', 'invalid_document'],
  ] as const) {
    for (const field of ['occurredAt', 'observedAt']) {
      const value = event('spec_run');
      value[field] = time;
      if (expected === 'accept') accepted(json(value));
      else refused(json(value), expected);
    }
  }
  const value = event('spec_run');
  value.observedAt = null;
  refused(json(value), 'invalid_document');
});

test('kind rules: wait reasons, review outcomes and cut links are consistent', () => {
  const cases: [string, (value: any) => void, boolean][] = [
    [
      'time_span',
      (value) => ((value.payload.activity = 'work'), (value.payload.waitReason = null)),
      true,
    ],
    ['time_span', (value) => (value.payload.activity = 'work'), false],
    ['time_span', (value) => (value.payload.waitReason = null), false],
    ['review_outcome', (value) => (value.payload.verdict = null), false],
    ['review_outcome', (value) => (value.payload.findings = null), false],
    ['review_outcome', (value) => (value.payload.verdict = 'VERDICT: APPROVE'), false],
    [
      'review_outcome',
      (value) => Object.assign(value.payload, { operation: 'qa', verdict: null, findings: null }),
      true,
    ],
    ['review_outcome', (value) => (value.payload.operation = 'qa'), false],
    [
      'review_outcome',
      (value) => Object.assign(value.payload, { status: 'blocked', verdict: null, findings: null }),
      true,
    ],
    ['review_outcome', (value) => (value.payload.status = 'blocked'), false],
    [
      'delivery_cut',
      (value) => Object.assign(value.payload, { link: 'cut', cut: 'TOY-CUT' }),
      true,
    ],
    ['delivery_cut', (value) => (value.payload.link = 'cut'), false],
    ['delivery_cut', (value) => (value.payload.cut = 'TOY-CUT'), false],
    ['delivery_cut', (value) => delete value.payload.cut, false],
    ['verification_outcome', (value) => (value.payload.candidate = 'b'.repeat(64)), true],
    ['verification_outcome', (value) => (value.payload.candidate = 'b'.repeat(41)), false],
    ['merge', (value) => (value.payload.commit = 'C'.repeat(40)), false],
    ['amendment', (value) => (value.payload.class = 'avoidable'), true],
    ['amendment', (value) => (value.payload.class = 'zero'), false],
  ];
  for (const [kind, edit, valid] of cases) {
    const value = event(kind);
    edit(value);
    if (valid) accepted(json(value));
    else refused(json(value), 'invalid_document');
  }
});

test('a record larger than one bounded line is refused before parsing', () => {
  const value = event('merge');
  const padding = ' '.repeat(64 * 1024);
  refused(json(value) + padding, 'invalid_document');
});

test('options are a closed object', () => {
  const text = read('merge.json');
  for (const options of [null, { freeText: 'yes' }, { other: true }, []])
    assert.throws(() => parseObserverEvent(text, options as never), TypeError);
  assert.doesNotThrow(() => parseObserverEvent(text, {}));
});

test('claim 8: a journal entry refuses invalid content and unknown versions, outside and inside', () => {
  assert.deepEqual(parseJournalEntry(read('journal-entry.json')), entry());
  const first = entry();
  first.sequence = 0;
  first.previous = null;
  assert.deepEqual(parseJournalEntry(json(first)), first);
  const cases: [(value: any) => void, string][] = [
    [(value) => (value.schemaVersion = 2), 'unsupported_version'],
    [(value) => (value.schemaVersion = 0), 'invalid_document'],
    [(value) => (value.event.schemaVersion = 2), 'unsupported_version'],
    [(value) => delete value.event.schemaVersion, 'invalid_document'],
    [(value) => (value.event = 'toy'), 'invalid_document'],
    [(value) => (value.previous = null), 'invalid_document'],
    [(value) => ((value.sequence = 0), (value.previous = '0'.repeat(64))), 'invalid_document'],
    [(value) => (value.sequence = -1), 'invalid_document'],
    [(value) => (value.recordedAt = '2026-13-01T00:00:00Z'), 'invalid_document'],
    [(value) => (value.extra = true), 'invalid_document'],
    [(value) => (value.event.extra = true), 'invalid_document'],
    [(value) => (value.event.payload.tokens.input = null), 'accept'],
    [(value) => (value.event.payload.tokens.output = null), 'accept'],
  ];
  for (const [edit, code] of cases) {
    const value = entry();
    edit(value);
    if (code === 'accept') assert.doesNotThrow(() => parseJournalEntry(json(value)));
    else assert.throws(() => parseJournalEntry(json(value)), { code });
  }
  const noted = entry();
  noted.event = event('intervention');
  noted.event.payload.note = 'toy note';
  assert.throws(() => parseJournalEntry(json(noted)), { code: 'free_text_refused' });
  assert.equal(parseJournalEntry(json(noted), { freeText: true }).event.kind, 'intervention');
  // A bare event is not an entry, and an entry is not an event.
  assert.throws(() => parseJournalEntry(read('merge.json')), { code: 'invalid_document' });
  assert.throws(() => parseObserverEvent(read('journal-entry.json')), { code: 'invalid_document' });
});
