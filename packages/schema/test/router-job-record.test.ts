// The router job record's schema reader (REQ-CORE-002, -003, -004; claim 8): a valid record and its
// invalid twins, the unknown version 1 (the probe record written before the record had a schema),
// the rules the schema cannot state, and the fields reserved for a job's attempts and switches.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRouterJobRecord, RouterJobRecordRefusal } from '../src/router-job-record.ts';

const CALL = {
  usage: { inputTokens: 1000, outputTokens: 200 },
  priceCatalog: 'example-catalog',
  apiEquivalentCostUsd: 0.008,
  amountPaidUsd: null,
};
const PROBE = {
  channel: 'claude-cli',
  billing: 'api',
  provider: 'anthropic',
  profile: 'example-primary',
  model: 'example-model',
  effort: 'high',
  passed: true,
  failed: [],
  trace: null,
  outcome: null,
  diagnostic: null,
  call: CALL,
};
const RECORD = {
  schemaVersion: 2,
  kind: 'router-job-record',
  job: 'example-job-1',
  result: 'e'.repeat(64),
  readConfinement: 'strict',
  probes: [PROBE],
  probeExceptions: [],
  deny: { leftOut: [], missing: [] },
};

const text = (value: unknown) => `${JSON.stringify(value)}\n`;
const refusal = (value: unknown) => {
  try {
    parseRouterJobRecord(typeof value === 'string' ? value : text(value));
  } catch (error) {
    assert.ok(error instanceof RouterJobRecordRefusal);
    return error.code;
  }
  return null;
};

test('a valid record is read exactly; one without a result (doctor) is read too', () => {
  assert.deepEqual(parseRouterJobRecord(text(RECORD)), RECORD);
  assert.equal(parseRouterJobRecord(text({ ...RECORD, result: null })).result, null);
  // The deny lists name one role per path: two credential files repeat a role.
  const repeated = { leftOut: ['key-file', 'credential', 'credential'], missing: [] };
  assert.deepEqual(parseRouterJobRecord(text({ ...RECORD, deny: repeated })).deny, repeated);
});

test('the reserved attempts and switch chain are read when present, in the form the verdict keeps', () => {
  const full = {
    ...RECORD,
    attempts: [{ profile: 'example-primary', channel: 'claude-cli', billing: 'subscription' }],
    switches: [
      {
        kind: 'billing',
        reason: 'credit_exhausted',
        from: { profile: 'example-primary', billing: 'api' },
        to: { profile: 'example-primary', billing: 'subscription' },
      },
    ],
  };
  assert.deepEqual(parseRouterJobRecord(text(full)), full);
  assert.equal(
    refusal({ ...full, switches: [{ ...full.switches[0], reason: 'invalid_response' }] }),
    'invalid_document',
  );
});

test('version 1, the probe record written before the record had a schema, is an unknown version; its twin in version 2 is read', () => {
  const pin11 = {
    schemaVersion: 1,
    readConfinement: 'strict',
    probes: [
      {
        channel: 'claude-cli',
        billing: 'api',
        model: 'example-model',
        effort: 'high',
        passed: false,
        failed: ['completed', 'answer'],
        trace: null,
        qualification: null,
      },
    ],
    probeExceptions: [],
    deny: { leftOut: ['key-file'], missing: [] },
  };
  assert.equal(refusal(pin11), 'unsupported_version');
  assert.equal(refusal({ ...RECORD, schemaVersion: 4 }), 'unsupported_version');
  assert.equal(refusal(RECORD), null);
});

test('each invalid twin is refused: a field the schema does not know, a wrong kind or value, an open text', () => {
  const twins: readonly unknown[] = [
    { ...RECORD, kind: 'probe-record' },
    { ...RECORD, job: 'an example job' },
    { ...RECORD, result: 'E'.repeat(64) },
    { ...RECORD, readConfinement: 'loose' },
    { ...RECORD, extra: 1 },
    { ...RECORD, probes: [{ ...PROBE, provider: 'Not An Id' }] },
    { ...RECORD, probes: [{ ...PROBE, outcome: 'credit balance is too low' }] },
    {
      ...RECORD,
      probes: [{ ...PROBE, call: { ...CALL, usage: { inputTokens: -1, outputTokens: 0 } } }],
    },
    { ...RECORD, probes: [{ ...PROBE, call: { ...CALL, apiEquivalentCostUsd: -1 } }] },
    { ...RECORD, probes: [{ ...PROBE, call: { ...CALL, note: 'free text' } }] },
    { ...RECORD, probes: [{ ...PROBE, diagnostic: { authentication: 'matched' } }] },
    { ...RECORD, deny: { leftOut: ['the key file'], missing: [] } },
    // A model text with a space: no model id, as free text or a path would be.
    { ...RECORD, probes: [{ ...PROBE, model: ['example', 'model'].join(' ') }] },
  ];
  for (const twin of twins) assert.equal(refusal(twin), 'invalid_document', JSON.stringify(twin));
  assert.equal(refusal('{"schemaVersion":2,'), 'invalid_json');
});

test('the rules the schema cannot state: a pass has no failed check and no class, a call names its model, a remembered pass made no call', () => {
  const rows: readonly (readonly [string, Record<string, unknown>])[] = [
    ['a pass with a failed check', { failed: ['answer'] }],
    ['a failure without a failed check', { passed: false }],
    ['a pass with a class', { outcome: 'completed' }],
    ['a check twice', { passed: false, failed: ['answer', 'answer'] }],
    ['a call without a model', { model: null }],
    ['a call without a provider', { provider: null }],
    ['a remembered pass with a call', { qualification: 'remembered' }],
    ['a qualification time that is no time', { qualifiedAt: '2030-02-30T00:00:00Z' }],
  ];
  for (const [name, change] of rows)
    assert.equal(
      refusal({ ...RECORD, probes: [{ ...PROBE, ...change }] }),
      'invalid_document',
      name,
    );
  // Their twins are read.
  assert.equal(
    refusal({
      ...RECORD,
      probes: [
        {
          ...PROBE,
          call: null,
          qualification: 'remembered',
          qualifiedAt: '2030-01-02T03:04:05.000Z',
        },
      ],
    }),
    null,
  );
  assert.equal(
    refusal({
      ...RECORD,
      probes: [{ ...PROBE, passed: false, failed: ['answer'], outcome: 'completed' }],
    }),
    null,
  );
});

test('the timed review validates its inner record exactly and keeps the probe projection', () => {
  const record = { ...RECORD, attempts: [] };
  const timing = {
    startedAt: '2030-01-02T00:00:03.000Z',
    endedAt: '2030-01-02T00:00:43.000Z',
    slot: null,
  };
  const job = { schemaVersion: 3, kind: RECORD.kind, record, timing };
  assert.deepEqual(parseRouterJobRecord(text(job)), record);
  for (const bad of [
    { ...job, timing: { ...timing, endedAt: '2030-02-30T00:00:43.000Z' } },
    { ...job, timing: { ...timing, endedAt: '2030-01-02T00:00:02.999Z' } },
    {
      ...job,
      timing: { ...timing, slot: { startedAt: timing.startedAt, endedAt: timing.endedAt } },
    },
    { ...job, timing: { ...timing, title: null } },
    { ...job, record: { ...record, result: null } },
    text(job).replace('"schemaVersion":2', '"schemaVersion":2.00000000000000001'),
    text(job).replace('"schemaVersion":3', '"schemaVersion":3,"schemaVersion":3'),
  ])
    assert.equal(refusal(bad), 'invalid_document');
});
