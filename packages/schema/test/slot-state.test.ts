import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSlotState, SlotStateRefusal } from '@temrax/schema/slot-state';
import schema from '@temrax/schema/slot-state-v1.schema.json' with { type: 'json' };

// Invented identities. Values in the form of a session identifier are assembled at run time.
const uuid = (digit: string) => [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join('-');
const windowsHolder = { pid: 4242, created: '133800000000000001' };
const posixHolder = { pid: 1717, created: uuid('b') + ':123456' };
const acquisition = (digit: string) => digit.repeat(32);
const json = JSON.stringify;

function loadHold(digit: string, slots: number[], extra: Record<string, unknown> = {}) {
  return {
    acquisition: acquisition(digit),
    holder: windowsHolder,
    label: 'toy-review',
    slots,
    acquiredAt: '2026-12-03T10:00:00Z',
    deadline: '2026-12-03T11:00:00Z',
    job: { generation: 1, token: uuid('c') },
    leases: [
      { resource: 'toy-db', provider: 'postgres-docker', adapterVersion: 1, lease: 'toy-db.1' },
    ],
    cancel: null,
    ...extra,
  };
}
function windowHold(extra: Record<string, unknown> = {}) {
  const { slots: _slots, ...hold } = loadHold('d', [1], extra);
  return hold;
}
function contender(digit: string, arrival: number, extra: Record<string, unknown> = {}) {
  return {
    acquisition: acquisition(digit),
    holder: posixHolder,
    label: 'toy-verify',
    request: 'load',
    lanes: 1,
    arrival,
    arrivedAt: '2026-12-03T10:05:00.123Z',
    deadline: '2026-12-03T14:05:00.123Z',
    ...extra,
  };
}
function record(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    revision: 7,
    load: [
      loadHold('a', [1]),
      loadHold('e', [2, 3], {
        job: null,
        leases: [
          { resource: 'toy-db', provider: 'postgres-docker', adapterVersion: 1, lease: null },
        ],
        cancel: { requestedAt: '2026-12-03T10:30:00Z', reason: 'runtime_limit' },
      }),
    ],
    window: null,
    waiting: [
      contender('1', 5),
      contender('2', 6, { request: 'exclusive', lanes: undefined, holder: windowsHolder }),
    ],
    reaped: [
      {
        acquisition: acquisition('9'),
        entry: 'load',
        holder: posixHolder,
        reapedAt: '2026-12-03T09:59:00Z',
        reason: 'holder_ended',
      },
    ],
    ...extra,
  };
}
function refused(text: string, code: string): void {
  assert.throws(
    () => parseSlotState(text),
    (error) => error instanceof SlotStateRefusal && error.code === code,
    text.slice(0, 200),
  );
}
const empty = { schemaVersion: 1, revision: 0, load: [], window: null, waiting: [], reaped: [] };

test('claim 8: a full record, an empty one and a held window read as written', () => {
  for (const value of [
    record(),
    empty,
    record({ load: [], window: windowHold(), waiting: [contender('1', 7)] }),
  ])
    assert.deepEqual(parseSlotState(json(value)), JSON.parse(json(value)));
  assert.equal(schema.properties.schemaVersion.const, 1);
});

test('claim 8: the version is read exactly; unknown is refused, never read as empty', () => {
  const text = json(empty);
  refused(text.replace('"schemaVersion":1', '"schemaVersion":2'), 'unsupported_version');
  refused(text.replace('"schemaVersion":1', '"schemaVersion":1e9999'), 'unsupported_version');
  for (const token of ['0', '-1', '1.5', '1.00000000000000001', '"1"', 'null', 'true'])
    refused(text.replace('"schemaVersion":1', '"schemaVersion":' + token), 'invalid_document');
  refused(text.replace('"schemaVersion":1,', ''), 'invalid_document');
  assert.equal(
    parseSlotState(text.replace('"schemaVersion":1', '"schemaVersion":10e-1')).schemaVersion,
    1,
  );
  for (const text of ['', '{', 'null', '[]', '{}', '"state"'])
    assert.throws(() => parseSlotState(text), SlotStateRefusal, json(text));
  refused('{', 'invalid_json');
  refused('', 'invalid_json');
});

test('claim 8: every part of the document is required and closed', () => {
  for (const key of ['revision', 'load', 'window', 'waiting', 'reaped']) {
    const value: Record<string, unknown> = record();
    delete value[key];
    refused(json(value), 'invalid_document');
  }
  refused(json(record({ extra: 1 })), 'invalid_document');
  refused(json(record({ window: undefined })), 'invalid_document');
  refused(json(record({ load: null })), 'invalid_document');
  refused(json(record({ revision: -1 })), 'invalid_document');
  refused(json(record({ revision: 1.5 })), 'invalid_document');
  refused(json(record({ revision: 2 ** 53 })), 'invalid_document');
  refused('{"schemaVersion":1,"schemaVersion":1}', 'invalid_document');
  refused('{"schemaVersion":1,"__proto__":{}}', 'invalid_document');
  refused(json(empty).replace('"revision"', '"revisio\\u006e":0,"revision"'), 'invalid_document');
});

test('claim 8: a hold accepts its fields and refuses an invalid twin of each', () => {
  const twins: [string, unknown][] = [
    ['acquisition', 'A'.repeat(32)],
    ['acquisition', 'a'.repeat(31)],
    ['acquisition', uuid('a')],
    ['holder', { pid: 0, created: windowsHolder.created }],
    ['holder', { pid: 2 ** 32, created: windowsHolder.created }],
    ['holder', { pid: 1, created: '123' }],
    ['holder', { pid: 1, created: '033800000000000001' }],
    ['holder', { pid: 1, created: uuid('b') }],
    ['holder', { pid: 1, created: uuid('B') + ':1' }],
    ['holder', { pid: 1 }],
    ['holder', { ...windowsHolder, host: 'toy' }],
    ['label', 'Toy'],
    ['label', 'toy review'],
    ['label', ''],
    ['slots', []],
    ['slots', [0]],
    ['slots', [257]],
    ['slots', [1.5]],
    ['acquiredAt', '2026-12-03 10:00:00Z'],
    ['acquiredAt', '2026-12-03T10:00:00+01:00'],
    ['deadline', '2026-12-03T10:00:00.1234567890Z'],
    ['job', { generation: 0, token: uuid('c') }],
    ['job', { generation: 1, token: 'toy' }],
    ['job', { generation: 1 }],
    ['job', { generation: 1, token: uuid('c'), slot: 'C:/toy' }],
    ['leases', [{ resource: 'toy-db', provider: 'compose', adapterVersion: 1, lease: null }]],
    ['leases', [{ resource: 'toy-db', provider: 'none', adapterVersion: 0, lease: null }]],
    ['leases', [{ resource: 'toy-db', provider: 'none', adapterVersion: 1, lease: '../x' }]],
    ['leases', [{ resource: 'toy-db', provider: 'none', adapterVersion: 1, lease: '-x' }]],
    ['leases', [{ resource: 'toy-db', provider: 'none', adapterVersion: 1 }]],
    ['leases', [{ resource: 'Toy', provider: 'none', adapterVersion: 1, lease: null }]],
    ['cancel', { requestedAt: '2026-12-03T10:30:00Z', reason: 'killed' }],
    ['cancel', { requestedAt: '2026-12-03T10:30:00Z' }],
    ['cancel', {}],
    ['command', 'toy'],
  ];
  for (const [field, value] of twins)
    refused(json(record({ load: [loadHold('a', [1], { [field]: value })] })), 'invalid_document');
  for (const field of ['holder', 'label', 'acquiredAt', 'deadline', 'job', 'leases', 'cancel']) {
    const hold: Record<string, unknown> = loadHold('a', [1]);
    delete hold[field];
    refused(json(record({ load: [hold] })), 'invalid_document');
  }
  refused(json(record({ load: [], window: { ...windowHold(), slots: [1] } })), 'invalid_document');
  assert.doesNotThrow(() =>
    parseSlotState(json(record({ load: [loadHold('a', [1], { job: null })] }))),
  );
});

test('claim 8: a contender accepts load or exclusive requests and refuses an invalid twin', () => {
  const twins: Record<string, unknown>[] = [
    { request: 'window' },
    { request: 'exclusive' },
    { lanes: undefined },
    { lanes: 0 },
    { arrival: -1 },
    { arrivedAt: '2026-02-30T10:00:00Z' },
    { deadline: undefined },
    { extra: 1 },
  ];
  for (const twin of twins)
    refused(json(record({ waiting: [contender('1', 5, twin)] })), 'invalid_document');
  refused(
    json(record({ waiting: [contender('1', 5, { request: 'exclusive', lanes: 2 })] })),
    'invalid_document',
  );
  assert.doesNotThrow(() =>
    parseSlotState(
      json(record({ waiting: [contender('1', 5, { request: 'exclusive', lanes: undefined })] })),
    ),
  );
});

test('claim 8: a reaped entry accepts its kinds and refuses an invalid twin', () => {
  const entry = record().reaped[0]!;
  for (const kind of ['load', 'window', 'waiting'])
    assert.doesNotThrow(() =>
      parseSlotState(json(record({ reaped: [{ ...entry, entry: kind }] }))),
    );
  for (const twin of [
    { entry: 'slot' },
    { reason: 'killed' },
    { reason: undefined },
    { reapedAt: '2026-12-03T24:00:00Z' },
    { holder: undefined },
    { extra: 1 },
  ])
    refused(json(record({ reaped: [{ ...entry, ...twin }] })), 'invalid_document');
});

test('the record keeps its invariants: unique identities, exclusion and arrival order', () => {
  // Acquisitions are unique across holds, the window, contenders and reaped entries.
  refused(json(record({ load: [loadHold('a', [1]), loadHold('a', [2])] })), 'invalid_document');
  refused(json(record({ waiting: [contender('a', 5)] })), 'invalid_document');
  refused(
    json(record({ reaped: [{ ...record().reaped[0]!, acquisition: acquisition('a') }] })),
    'invalid_document',
  );
  // Load slot numbers are unique across holds and inside one.
  refused(json(record({ load: [loadHold('a', [1, 2]), loadHold('e', [2])] })), 'invalid_document');
  refused(json(record({ load: [loadHold('a', [3, 3])] })), 'invalid_document');
  // A held window excludes every load hold.
  refused(json(record({ window: windowHold() })), 'invalid_document');
  assert.doesNotThrow(() => parseSlotState(json(record({ load: [], window: windowHold() }))));
  // Arrival order is strict and never ahead of the revision.
  refused(json(record({ waiting: [contender('1', 6), contender('2', 5)] })), 'invalid_document');
  refused(json(record({ waiting: [contender('1', 5), contender('2', 5)] })), 'invalid_document');
  refused(json(record({ waiting: [contender('1', 8)] })), 'invalid_document');
  assert.doesNotThrow(() => parseSlotState(json(record({ waiting: [contender('1', 7)] }))));
  // A lease names each resource once per hold.
  const lease = { resource: 'toy-db', provider: 'none', adapterVersion: 1, lease: null };
  refused(
    json(record({ load: [loadHold('a', [1], { leases: [lease, lease] })] })),
    'invalid_document',
  );
});

test('claim 8: secret shapes and oversized records are refused before the structure', () => {
  const toyToken = ['sk', 'invented'.repeat(5)].join('-');
  refused(json(record({ load: [loadHold('a', [1], { label: toyToken })] })), 'secret_value');
  refused(json({ ...empty, note: toyToken }), 'secret_value');
  refused(json({ ...empty, revision: 0, pad: 'x'.repeat(1024 * 1024) }), 'invalid_document');
});
