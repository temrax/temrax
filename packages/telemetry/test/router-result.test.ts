// The router-result source against its recorded example: claim 8 at the telemetry boundary and
// claim 13 (an unknown version, a model without usage or an unknown amount paid is a gap, never
// zero).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  readTelemetryRecord,
  routerResultSource,
  TelemetryRecordRefusal,
  verifyResultSource,
} from '../src/index.ts';
import {
  eventsOf,
  fixtureObject,
  fixtureText,
  gapsOf,
  kindsOf,
  recordOf,
  telemetry,
} from './support.ts';

const name = 'router-result-v1.json';
const read = (value: string | object) =>
  readTelemetryRecord(routerResultSource, recordOf(value), telemetry);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const unassigned = { record: null, binding: null, round: null, profile: null, roleState: null };
const gap = (dimension: string, reason: string, formatVersion: string | null = '1') => ({
  dimension,
  reason,
  records: 1,
  formatVersion,
});

test('an attempt keeps its version 1 usage and ID even when its effort is not a key', () => {
  for (const effort of ['high', 'High', 'x.high']) {
    const record = fixtureObject(name);
    record.attempts[1].effort = effort;
    const text = JSON.stringify(record);
    const event = eventsOf(read(text))[3];
    assert.ok(event?.kind === 'usage' && event.schemaVersion === 2, effort);
    assert.equal(event.eventId, sha256(`router-result\n${sha256(text)}\nusage\nattempt-1`));
    assert.equal(event.payload.effort, effort === 'high' ? 'high' : null);
    assert.deepEqual(event.payload.tokens, {
      input: 4000,
      cachedInput: null,
      cacheWrite: null,
      output: 300,
      reasoning: null,
    });
  }
});

test('the recorded example gives its outcome, a usage gap for the attempt without usage, and the usage, API equivalent and amount-paid gap of the completed attempt', () => {
  const text = fixtureText(name);
  const events = eventsOf(read(text));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['review_outcome', 'gap', 'gap', 'usage', 'cost', 'gap'],
  );
  for (const event of events) {
    assert.deepEqual(event.source, {
      adapter: 'router-result',
      adapterVersion: 3,
      clientVersion: null,
      formatVersion: '1',
    });
    assert.deepEqual(event.context, { ...telemetry.context, client: 'router' });
    assert.equal(event.occurredAt, null);
    assert.equal(event.stream, 'operational');
  }
  const [outcome, usageGap, costGap, usage, cost, paidGap] = events.map((event) => event.payload);
  assert.deepEqual(outcome, {
    operation: 'review',
    status: 'finished',
    verdict: 'request_changes',
    findings: { blocker: 0, major: 2, minor: 1 },
    result: sha256(text),
    ...unassigned,
  });
  assert.deepEqual(usageGap, { dimension: 'usage', reason: 'missing_usage', records: 1 });
  assert.deepEqual(costGap, { dimension: 'cost', reason: 'missing_cost', records: 1 });
  assert.deepEqual(usage, {
    provider: 'openai',
    model: 'example-model-a',
    billing: 'subscription',
    effort: 'high',
    contextTokens: null,
    contextWindow: null,
    cacheWriteTiers: null,
    tokens: { input: 4000, cachedInput: null, cacheWrite: null, output: 300, reasoning: null },
  });
  assert.deepEqual(cost, {
    basis: 'api_equivalent',
    amountUsd: 0.0123,
    priceCatalog: 'example-catalog-1',
  });
  // The Codex CLI attempt's recorded paid 0 is unknown: a gap, not a charge of nothing.
  assert.deepEqual(paidGap, { dimension: 'cost', reason: 'missing_cost', records: 1 });
});

test('claim 8: the valid twin is read, an invalid twin and an unknown version are gaps', () => {
  const valid = fixtureObject(name);
  assert.equal(kindsOf(read(valid))[0], 'review_outcome');

  const unknownField = { ...fixtureObject(name), note: 'example' };
  const inconsistent = fixtureObject(name);
  inconsistent.attempts[1].sentViewSha256 = '9'.repeat(64);
  const finishedOnRefusal = fixtureObject(name);
  finishedOnRefusal.attempts[1].outcome = 'model_refused';
  const badVerdict = { ...fixtureObject(name), verdictLine: 'VERDICT: MAYBE' };
  for (const twin of [unknownField, inconsistent, finishedOnRefusal, badVerdict])
    assert.deepEqual(gapsOf(read(twin)), [gap('source', 'invalid_record')]);

  for (const version of [2, 17])
    assert.deepEqual(gapsOf(read({ ...fixtureObject(name), schemaVersion: version })), [
      gap('source', 'unknown_format_version', String(version)),
    ]);
  for (const version of [0, -1, 1.5, '1', null, true])
    assert.deepEqual(gapsOf(read({ ...fixtureObject(name), schemaVersion: version })), [
      gap('source', 'invalid_record', null),
    ]);
  // The version token is read by its value, as the result reader reads it.
  assert.equal(
    kindsOf(read(fixtureText(name).replace('"schemaVersion": 1', '"schemaVersion": 1.0')))[0],
    'review_outcome',
  );
});

test('claim 13: an unknown version and a model without usage are gaps, never a zero count or cost', () => {
  for (const lines of [
    read({ ...fixtureObject(name), schemaVersion: 2 }),
    read({ job: 'example-job', status: 'DONE', attempts: [{ tokens: { input_tokens: 0 } }] }),
  ]) {
    assert.deepEqual(kindsOf(lines), ['gap']);
    assert.equal(gapsOf(lines)[0]!.reason, 'unknown_format_version');
  }
  const withoutUsage = fixtureObject(name);
  withoutUsage.attempts[1].usage = null;
  withoutUsage.attempts[1].apiEquivalentCostUsd = null;
  const events = eventsOf(read(withoutUsage));
  assert.ok(!events.some((event) => event.kind === 'usage' || event.kind === 'cost'));
  assert.deepEqual(
    gapsOf(read(withoutUsage)).map((entry) => `${entry.dimension}/${entry.reason}`),
    ['usage/missing_usage', 'cost/missing_cost', 'usage/missing_usage', 'cost/missing_cost'],
  );
});

test('a result without a version (another router format) is an unknown-version gap', () => {
  const legacy = {
    job: 'example-job',
    status: 'DONE',
    route: 'api-first',
    verdict: 'APPROVE',
    attempts: [{ channel: 'api', tokens: { input_tokens: 10, output_tokens: 2 } }],
  };
  assert.deepEqual(gapsOf(read(legacy)), [gap('source', 'unknown_format_version', null)]);
});

test('records that are not one UTF-8 JSON object are invalid-record gaps', () => {
  const text = fixtureText(name);
  const records = [
    new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]),
    new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]),
    new TextEncoder().encode(
      text.replace('"job": "example-job-1",', '"job": "example-job-1", "job": "example-job-2",'),
    ),
    new TextEncoder().encode(text.replace('"findings": {', '"findings": { "minor": 4,')),
    new TextEncoder().encode('[1]'),
    new TextEncoder().encode('{"schemaVersion": 1'),
    new TextEncoder().encode(`{"__proto__": {}, ${text.slice(1)}`),
    // A valid result padded past the 1 MiB bound.
    new TextEncoder().encode(text + ' '.repeat(1024 * 1024)),
  ];
  for (const bytes of records)
    assert.deepEqual(gapsOf(readTelemetryRecord(routerResultSource, { bytes }, telemetry)), [
      gap('source', 'invalid_record', null),
    ]);
  const bound = new TextEncoder().encode(text + ' '.repeat(1024 * 1024 - text.length));
  assert.equal(bound.byteLength, 1024 * 1024);
  assert.equal(
    kindsOf(readTelemetryRecord(routerResultSource, { bytes: bound }, telemetry))[0],
    'review_outcome',
  );
});

test('each adapter decodes only the format versions it lists, even when called directly', () => {
  assert.throws(
    () => routerResultSource.decode(recordOf(fixtureText(name)), '2', telemetry),
    TelemetryRecordRefusal,
  );
  assert.throws(
    () =>
      verifyResultSource.decode(
        recordOf(fixtureText('verify-result-recorded.json')),
        '1',
        telemetry,
      ),
    TelemetryRecordRefusal,
  );
});

test('blocked, qa and role results give an outcome without verdict or findings', () => {
  const refused = {
    schemaVersion: 1,
    job: 'example-job-2',
    operation: 'review',
    route: 'api-first',
    status: 'blocked',
    binding: null,
    attempts: [],
    cause: 'view_unbound',
  };
  const events = eventsOf(read(refused));
  assert.deepEqual(
    events.map((event) => event.payload),
    [
      {
        operation: 'review',
        status: 'blocked',
        verdict: null,
        findings: null,
        result: sha256(JSON.stringify(refused)),
        ...unassigned,
      },
    ],
  );
  const qa = fixtureObject(name);
  delete qa.verdictLine;
  delete qa.findings;
  qa.operation = 'qa';
  qa.reportState = 'finished';
  const [outcome] = eventsOf(read(qa));
  assert.deepEqual(
    { ...outcome!.payload, result: undefined },
    {
      operation: 'qa',
      status: 'finished',
      verdict: null,
      findings: null,
      result: undefined,
      ...unassigned,
    },
  );
  const approve = { ...fixtureObject(name), verdictLine: 'VERDICT: APPROVE' };
  assert.equal((eventsOf(read(approve))[0]!.payload as { verdict: string }).verdict, 'approve');
});

test('billing is taken only where the channel or route fixes it', () => {
  const billing = (route: string, channel: string) => {
    const result = fixtureObject(name);
    result.route = route;
    result.attempts[1].channel = channel;
    const usage = eventsOf(read(result)).find((event) => event.kind === 'usage')!;
    const { provider, billing: value } = usage.payload as { provider: string; billing: string };
    return `${provider}/${value}`;
  };
  assert.equal(billing('api-first', 'openai-agents-api'), 'openai/api');
  assert.equal(billing('api-first', 'codex-cli'), 'openai/subscription');
  assert.equal(billing('api-first', 'claude-cli'), 'anthropic/null');
  assert.equal(billing('subscription-only', 'claude-cli'), 'anthropic/subscription');
});

test('each known amount is its own cost; no amount and no catalog is a missing price', () => {
  const paid = fixtureObject(name);
  paid.attempts[1].amountPaidUsd = 0.01;
  const costs = eventsOf(read(paid))
    .filter((event) => event.kind === 'cost')
    .map((event) => event.payload);
  assert.deepEqual(costs, [
    { basis: 'api_equivalent', amountUsd: 0.0123, priceCatalog: 'example-catalog-1' },
    { basis: 'amount_paid', amountUsd: 0.01, priceCatalog: null },
  ]);
  const unpriced = fixtureObject(name);
  unpriced.attempts[1].apiEquivalentCostUsd = null;
  unpriced.attempts[1].priceCatalog = null;
  assert.deepEqual(gapsOf(read(unpriced)).at(-1), gap('cost', 'missing_price'));
});

test('a model name or catalog the event schema refuses turns only its own line into a gap', () => {
  const result = fixtureObject(name);
  result.attempts[1].model = 'example/model';
  result.attempts[1].priceCatalog = 'example catalog';
  const lines = read(result);
  assert.deepEqual(kindsOf(lines), ['review_outcome', 'gap', 'gap', 'gap', 'gap', 'gap']);
  assert.deepEqual(gapsOf(lines).slice(2), [
    gap('source', 'invalid_record'),
    gap('source', 'invalid_record'),
    gap('cost', 'missing_cost'),
  ]);
});

test('the same record keeps its event ids; another record gets others', () => {
  const first = eventsOf(read(fixtureText(name))).map((event) => event.eventId);
  assert.deepEqual(
    eventsOf(read(fixtureText(name))).map((event) => event.eventId),
    first,
  );
  assert.equal(new Set(first).size, first.length);
  const other = eventsOf(read({ ...fixtureObject(name), job: 'example-job-9' })).map(
    (event) => event.eventId,
  );
  assert.ok(other.every((id) => !first.includes(id)));
});

// The completed attempt of the recorded example on the given channel, route and amounts.
function completed(
  channel: string,
  route: string,
  apiEquivalent: number | null,
  paid: number | null,
) {
  const result = fixtureObject(name);
  result.route = route;
  result.attempts = [result.attempts[1]];
  result.attempts[0].channel = channel;
  result.attempts[0].apiEquivalentCostUsd = apiEquivalent;
  result.attempts[0].amountPaidUsd = paid;
  return result;
}
const costLines = (result: object) =>
  eventsOf(read(result))
    .filter((event) => event.kind === 'cost' || event.kind === 'gap')
    .map((event) => ({ kind: event.kind, ...event.payload }));
const apiEquivalent = (amountUsd: number) => ({
  kind: 'cost',
  basis: 'api_equivalent',
  amountUsd,
  priceCatalog: 'example-catalog-1',
});
const paidGap = { kind: 'gap', dimension: 'cost', reason: 'missing_cost', records: 1 };

test('A3-2: an unknown amount paid beside a known API equivalent is a gap; both known are two costs', () => {
  assert.deepEqual(costLines(completed('codex-cli', 'api-first', 0.0123, null)), [
    apiEquivalent(0.0123),
    paidGap,
  ]);
  // The gap stands at the attempt's cost place, which the observer reads to find the attempt's
  // events; its id differs from the attempt's costs.
  const result = completed('codex-cli', 'api-first', 0.0123, null);
  const events = eventsOf(read(result));
  const digest = sha256(JSON.stringify(result));
  assert.equal(
    events.find((event) => event.kind === 'gap')!.eventId,
    sha256(['router-result', digest, 'gap', 'attempt-0-cost'].join('\n')),
  );
  const ids = events.map((event) => event.eventId);
  assert.equal(new Set(ids).size, ids.length);
  // Twin: an API attempt with both amounts gives two costs and no gap.
  assert.deepEqual(costLines(completed('openai-agents-api', 'api-first', 0.0123, 0.0123)), [
    apiEquivalent(0.0123),
    { kind: 'cost', basis: 'amount_paid', amountUsd: 0.0123, priceCatalog: null },
  ]);
  // Under API billing a range without an exact charge is an unknown amount paid as well.
  assert.deepEqual(costLines(completed('openai-agents-api', 'api-first', 0.0123, null)), [
    apiEquivalent(0.0123),
    paidGap,
  ]);
});

test('A3-3: a recorded paid 0 is unknown wherever the billing is not api; under api billing it stays 0', () => {
  // The recorded example: a Codex CLI attempt (subscription) with paid 0 is read as unknown.
  const recorded = eventsOf(read(fixtureText(name)));
  assert.ok(
    !recorded.some((event) => event.kind === 'cost' && event.payload.basis === 'amount_paid'),
  );
  // Every subscription attempt: the Codex CLI on either route, the Claude CLI of a
  // subscription-only request.
  for (const [channel, route] of [
    ['codex-cli', 'api-first'],
    ['codex-cli', 'subscription-only'],
    ['claude-cli', 'subscription-only'],
  ] as const)
    assert.deepEqual(costLines(completed(channel, route, 0.0123, 0)), [
      apiEquivalent(0.0123),
      paidGap,
    ]);
  // A Claude CLI attempt of an api-first request has unknown billing: its paid 0 is unknown too.
  assert.deepEqual(costLines(completed('claude-cli', 'api-first', 0.0123, 0)), [
    apiEquivalent(0.0123),
    paidGap,
  ]);
  // Twin: a known charge on that attempt is kept.
  assert.deepEqual(costLines(completed('claude-cli', 'api-first', 0.0123, 0.0123)), [
    apiEquivalent(0.0123),
    { kind: 'cost', basis: 'amount_paid', amountUsd: 0.0123, priceCatalog: null },
  ]);
  // Twin: an API attempt with zero usage, priced 0.00, keeps both amounts at 0.
  const zero = completed('openai-agents-api', 'api-first', 0, 0);
  zero.attempts[0].usage = { inputTokens: 0, outputTokens: 0 };
  assert.deepEqual(costLines(zero), [
    apiEquivalent(0),
    { kind: 'cost', basis: 'amount_paid', amountUsd: 0, priceCatalog: null },
  ]);
});

test('A3-4: a model without a price has neither amount and one gap, on either billing', () => {
  for (const channel of ['codex-cli', 'openai-agents-api']) {
    const unpriced = completed(channel, 'api-first', null, null);
    unpriced.attempts[0].priceCatalog = null;
    assert.deepEqual(costLines(unpriced), [{ ...paidGap, reason: 'missing_price' }]);
  }
});
