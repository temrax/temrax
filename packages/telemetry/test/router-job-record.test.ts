// The router-job-record source against its recorded examples: per probe call a usage event and cost
// events, or gaps, never a zero for a missing value (claim 13); a step for each probe outcome or billing
// switch; version 1 (pin-11's probe record, never schema'd) and a malformed record are gaps
// (claim 8); no free text of the record reaches an event (claim 20).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { jobRecordIdentity, readTelemetryRecord, routerJobRecordSource } from '../src/index.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, recordOf, telemetry } from './support.ts';

const V2 = 'router-job-record-v2.json';
const PIN_11 = 'router-job-record-v1-pin-11.json';
const read = (value: string | object) =>
  readTelemetryRecord(routerJobRecordSource, recordOf(value), telemetry);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// The event id the adapter gives an event of the job whose result has the given digest.
const idOf = (digest: string, kind: string, place: string) =>
  sha256(['router-job-record', digest, kind, place].join('\n'));

test('a probe keeps its version 1 usage and ID even when its effort is not a key', () => {
  for (const effort of ['high', 'High', 'x.high']) {
    const record = fixtureObject(V2);
    record.probes[0].effort = effort;
    const [event] = eventsOf(read(record));
    assert.ok(event?.kind === 'usage' && event.schemaVersion === 2, effort);
    assert.equal(event.eventId, idOf(record.result, 'usage', 'probe-0'));
    assert.equal(event.payload.effort, effort === 'high' ? 'high' : null);
    assert.deepEqual(event.payload.tokens, {
      input: 1000,
      cachedInput: null,
      cacheWrite: null,
      output: 200,
      reasoning: null,
    });
  }
});

test('the recorded version 2 record: usage and both amounts of the API call, a step for the remembered qualification, gaps for the call without usage', () => {
  const text = fixtureText(V2);
  const record = fixtureObject(V2);
  const events = eventsOf(read(text));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['usage', 'cost', 'cost', 'gap', 'gap', 'router_step', 'router_step', 'router_step'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'router-job-record',
      adapterVersion: 2,
      clientVersion: null,
      formatVersion: '2',
    });
    assert.deepEqual(event.context, { ...telemetry.context, client: 'router' });
    assert.equal(event.occurredAt, null);
  }
  const [usage, apiEquivalent, paid, usageGap, costGap] = events;
  assert.deepEqual(usage!.payload, {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    billing: 'api',
    effort: 'high',
    contextTokens: null,
    contextWindow: null,
    cacheWriteTiers: null,
    tokens: { input: 1000, cachedInput: null, cacheWrite: null, output: 200, reasoning: null },
  });
  assert.deepEqual(apiEquivalent!.payload, {
    basis: 'api_equivalent',
    amountUsd: record.probes[0].call.apiEquivalentCostUsd,
    priceCatalog: record.probes[0].call.priceCatalog,
  });
  assert.deepEqual(paid!.payload, {
    basis: 'amount_paid',
    amountUsd: record.probes[0].call.amountPaidUsd,
    priceCatalog: null,
  });
  assert.deepEqual(usageGap!.payload, { dimension: 'usage', reason: 'missing_usage', records: 1 });
  assert.deepEqual(costGap!.payload, { dimension: 'cost', reason: 'missing_cost', records: 1 });
  // The events are found under the job's result digest, at the probe's place in the record; the
  // remembered qualification (place 1) has only its step.
  const digest = record.result as string;
  assert.deepEqual(
    events.map((event) => event.eventId),
    [
      idOf(digest, 'usage', 'probe-0'),
      idOf(digest, 'cost', 'probe-0-api-equivalent'),
      idOf(digest, 'cost', 'probe-0-amount-paid'),
      idOf(digest, 'gap', 'probe-2-usage'),
      idOf(digest, 'gap', 'probe-2-cost'),
      ...[0, 1, 2].map((index) => idOf(digest, 'router_step', 'probe-' + index)),
    ],
  );
});

test('A1c-3 twin and A1c-6: the pin-11 probe record is an unknown version, a malformed record a gap, never an event or a zero', () => {
  assert.deepEqual(gapsOf(read(fixtureText(PIN_11))), [
    {
      dimension: 'source',
      reason: 'unknown_format_version',
      records: 1,
      formatVersion: '1',
    },
  ]);
  // Its twin: the same probe written in version 2 is read.
  assert.equal(eventsOf(read(fixtureText(V2))).length > 0, true);
  for (const broken of [
    { ...fixtureObject(V2), kind: 'probe-record' },
    { ...fixtureObject(V2), result: 'not-a-digest' },
    { ...fixtureObject(V2), extra: true },
    '{"schemaVersion":2,',
  ]) {
    const gaps = gapsOf(read(broken));
    assert.equal(gaps.length, 1, JSON.stringify(broken).slice(0, 60));
    assert.equal(gaps[0]!.dimension, 'source');
  }
});

test('A1c-2: a probe call without usage gives a usage gap and a cost gap; its twin with usage gives the usage event', () => {
  const record = fixtureObject(V2);
  const [call] = record.probes;
  const without = { ...record, probes: [{ ...call, call: { ...call.call, usage: null } }] };
  assert.deepEqual(
    eventsOf(read(without)).map((event) => [event.kind, event.payload]),
    [
      ['gap', { dimension: 'usage', reason: 'missing_usage', records: 1 }],
      [
        'cost',
        {
          basis: 'api_equivalent',
          amountUsd: call.call.apiEquivalentCostUsd,
          priceCatalog: call.call.priceCatalog,
        },
      ],
      ['cost', { basis: 'amount_paid', amountUsd: call.call.amountPaidUsd, priceCatalog: null }],
      [
        'router_step',
        {
          step: 'probe_outcome',
          position: 1,
          result: record.result,
          channel: call.channel,
          billing: 'api',
          passed: true,
          outcome: null,
          qualification: null,
        },
      ],
    ],
  );
  assert.equal(eventsOf(read({ ...record, probes: [call] }))[0]!.kind, 'usage');
});

test('A1c-3: a job that stopped at the gate keeps its probe call; a record without a result is identified by its own bytes', () => {
  const record = fixtureObject(V2);
  const stopped = { ...record, probes: [record.probes[2]] };
  assert.deepEqual(
    eventsOf(read(stopped)).map((event) => event.kind),
    ['gap', 'gap', 'router_step'],
  );
  const doctor = { ...record, result: null };
  const text = JSON.stringify(doctor);
  assert.equal(
    jobRecordIdentity({ ...doctor, result: null } as never, new TextEncoder().encode(text)),
    sha256(text),
  );
  assert.equal(eventsOf(read(text))[0]!.eventId, idOf(sha256(text), 'usage', 'probe-0'));
});

// Counter-test of the event mapping, written by hand from the rule: per probe that made a call,
// usage or a usage gap; the API equivalent when known; the amount paid when known, else one cost
// gap (`missing_price` without a catalogue, else `missing_cost`); a subscription's recorded 0 is
// unknown; one more step for every probe, with or without a call.
const ORACLE: readonly {
  readonly name: string;
  readonly probe: Record<string, unknown>;
  readonly expected: readonly string[];
}[] = [
  { name: 'no call', probe: { call: null }, expected: [] },
  {
    name: 'API call, everything known',
    probe: {
      billing: 'api',
      call: {
        usage: { inputTokens: 1, outputTokens: 1 },
        priceCatalog: 'c',
        apiEquivalentCostUsd: 1,
        amountPaidUsd: 1,
      },
    },
    expected: ['usage', 'cost:api_equivalent', 'cost:amount_paid'],
  },
  {
    name: 'API call, paid unknown',
    probe: {
      billing: 'api',
      call: {
        usage: { inputTokens: 1, outputTokens: 1 },
        priceCatalog: 'c',
        apiEquivalentCostUsd: 1,
        amountPaidUsd: null,
      },
    },
    expected: ['usage', 'cost:api_equivalent', 'gap:cost/missing_cost'],
  },
  {
    name: 'subscription call recorded with paid 0',
    probe: {
      billing: 'subscription',
      call: {
        usage: { inputTokens: 1, outputTokens: 1 },
        priceCatalog: 'c',
        apiEquivalentCostUsd: 1,
        amountPaidUsd: 0,
      },
    },
    expected: ['usage', 'cost:api_equivalent', 'gap:cost/missing_cost'],
  },
  {
    name: 'API call recorded with paid 0',
    probe: {
      billing: 'api',
      call: {
        usage: { inputTokens: 0, outputTokens: 0 },
        priceCatalog: 'c',
        apiEquivalentCostUsd: 0,
        amountPaidUsd: 0,
      },
    },
    expected: ['usage', 'cost:api_equivalent', 'cost:amount_paid'],
  },
  {
    name: 'unpriced model',
    probe: {
      billing: 'api',
      call: {
        usage: { inputTokens: 1, outputTokens: 1 },
        priceCatalog: null,
        apiEquivalentCostUsd: null,
        amountPaidUsd: null,
      },
    },
    expected: ['usage', 'gap:cost/missing_price'],
  },
  {
    name: 'no usage, nothing priced',
    probe: {
      billing: 'api',
      call: { usage: null, priceCatalog: 'c', apiEquivalentCostUsd: null, amountPaidUsd: null },
    },
    expected: ['gap:usage/missing_usage', 'gap:cost/missing_cost'],
  },
  {
    name: 'a failed probe with an outcome and a diagnostic: the call and its outcome',
    probe: {
      billing: 'api',
      passed: false,
      failed: ['completed'],
      outcome: 'credit_exhausted',
      diagnostic: {
        authentication: 'matched',
        run: 'failed',
        exit: 'nonzero',
        errorCode: 'billing_error',
        progress: 'none',
        usage: 'absent',
      },
      call: { usage: null, priceCatalog: 'c', apiEquivalentCostUsd: null, amountPaidUsd: null },
    },
    expected: ['gap:usage/missing_usage', 'gap:cost/missing_cost'],
  },
];

for (const row of ORACLE)
  test(`event mapping: ${row.name}`, () => {
    const record = fixtureObject(V2);
    const probe = { ...record.probes[0], ...row.probe };
    const events = eventsOf(read({ ...record, probes: [probe] }));
    assert.deepEqual(
      events.map((event) =>
        event.kind === 'usage'
          ? 'usage'
          : event.kind === 'cost'
            ? `cost:${event.payload.basis}`
            : event.kind === 'gap'
              ? `gap:${event.payload.dimension}/${event.payload.reason}`
              : event.kind,
      ),
      [...row.expected, 'router_step'],
    );
  });

test('claim 20: free text a record keeps (a probe exception, a key gap message) reaches no event', () => {
  const canaries = ['canary-exception-text-7f3a', 'canary-gap-message-91bd'];
  const record = fixtureObject(V2);
  const kept = {
    ...record,
    probes: [
      record.probes[0],
      { ...record.probes[1], gap: { reason: 'version_call_failed', message: canaries[1] } },
    ],
    probeExceptions: [
      { kind: 'probe_exception', adapter: 'claude-cli', billing: 'api', message: canaries[0] },
    ],
  };
  const lines = read(kept);
  assert.ok(lines.length > 0);
  for (const line of lines) for (const canary of canaries) assert.ok(!line.includes(canary));
});

test('two runs without a result that recorded the same probes keep distinct events: each record names its job', () => {
  const record = fixtureObject(V2);
  const first = { ...record, result: null, job: 'example-job-2' };
  const second = { ...first, job: 'example-job-3' };
  const ids = (value: object) => eventsOf(read(value)).map((event) => event.eventId);
  assert.equal(ids(first).length, ids(second).length);
  assert.ok(ids(first).every((id) => !ids(second).includes(id)));
  // Twin: the same record read again keeps its ids.
  assert.deepEqual(ids(first), ids({ ...first }));
});

test('probe results include remembered qualifications and billing steps carry no profile text', () => {
  const job = fixtureObject(V2);
  const from = { profile: 'first', billing: 'api' };
  const to = { profile: 'second', billing: 'subscription' };
  const switches = [
    { kind: 'model', reason: 'unavailable', from, to: { ...to, billing: 'api' } },
    { kind: 'billing', reason: 'credit_exhausted', from, to },
  ];
  const steps = eventsOf(read({ ...job, switches })).filter(
    (event) => event.kind === 'router_step',
  );
  assert.deepEqual(
    steps.map((step) => step.payload),
    [
      ...job.probes.map((probe: Record<string, unknown>, index: number) => ({
        step: 'probe_outcome',
        position: index + 1,
        result: job.result,
        channel: probe.channel,
        billing: probe.billing,
        passed: probe.passed,
        qualification: probe.qualification,
        outcome: probe.outcome,
      })),
      {
        step: 'billing_switch',
        position: 2,
        result: job.result,
        from: 'api',
        to: 'subscription',
        reason: 'credit_exhausted',
      },
    ],
  );
});
