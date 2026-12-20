// The verify-result source against its recorded examples (Temrax's verify result format version 1
// and the earlier recorded format): claim 8 at the telemetry boundary and the closed reading of each.
import assert from 'node:assert/strict';
import { readObserverEvent, ObserverEventRefusal } from '@temrax/schema/observer-event';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource, verifyTimingSource } from '../src/index.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, recordOf, telemetry } from './support.ts';

const bound = { ...telemetry, context: { delivery: 'example-delivery-7' } };
const name = 'verify-result-recorded.json';
const read = (value: string | object) =>
  readTelemetryRecord(verifyResultSource, recordOf(value), bound);
const twin = (change: (record: Record<string, any>) => void) => {
  const record = fixtureObject(name);
  change(record);
  return record;
};
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const gap = (dimension: string, reason: string, formatVersion: string | null) => ({
  dimension,
  reason,
  records: 1,
  formatVersion,
});

test('the recorded example gives one verification outcome with a pseudonymous run', () => {
  const [event, ...rest] = eventsOf(read(fixtureText(name)));
  assert.deepEqual(rest, []);
  assert.equal(event!.kind, 'verification_outcome');
  assert.deepEqual(event!.source, {
    adapter: 'verify-result',
    adapterVersion: 3,
    clientVersion: null,
    formatVersion: 'recorded-1',
  });
  assert.deepEqual(event!.context, { ...bound.context, client: 'verify' });
  assert.equal(event!.occurredAt, null);
  assert.deepEqual(event!.payload, {
    run: sha256('verify-run\nexample-verify-run-1'),
    status: 'passed',
    complete: true,
    gateValid: null,
    candidate: '6'.repeat(40),
    mode: null,
    base: '8'.repeat(40),
    tree: '7'.repeat(40),
  });
});

test('verdicts map to statuses; an exit record without a plan is incomplete', () => {
  const outcome = (change: (record: Record<string, any>) => void) =>
    eventsOf(read(twin(change)))[0]!.payload as Record<string, unknown>;
  assert.equal(outcome((record) => (record.verdict = 'RED')).status, 'failed');
  const exit = outcome((record) => {
    record.verdict = 'UNKNOWN';
    record.base_count = null;
  });
  assert.deepEqual([exit.status, exit.complete], ['blocked', false]);
  assert.equal(outcome((record) => (record.base_count = 0)).complete, true);
  assert.equal(outcome((record) => (record.gate = true)).gateValid, true);
  assert.equal(
    outcome((record) => {
      record.candidate = record.tree = record.base_sha = 'a'.repeat(64);
    }).candidate,
    'a'.repeat(64),
  );
});

test('a record that carries a verifier plan, step list or working state is another format', () => {
  const containers = {
    scope: 'example-scope',
    selection: { unexpected: true },
    steps: [null],
    window: null,
    selected_tests: [],
    process: {},
  };
  for (const [key, value] of Object.entries(containers))
    assert.deepEqual(
      gapsOf(read({ ...fixtureObject(name), [key]: value })),
      [gap('source', 'unknown_format_version', null)],
      key,
    );
  assert.deepEqual(gapsOf(read({ ...fixtureObject(name), ...containers })), [
    gap('source', 'unknown_format_version', null),
  ]);
});

test('counts are judged by their exact source token, not by the rounded number', () => {
  const text = fixtureText(name);
  const withSeconds = (token: string) => text.replace('"seconds": 42', `"seconds": ${token}`);
  assert.ok(withSeconds('1').includes('"seconds": 1'), 'the fixture names seconds');
  for (const token of ['-1e-400', '0.99999999999999999', '1.5', '-1', '9007199254740992'])
    assert.deepEqual(gapsOf(read(withSeconds(token))), [
      gap('source', 'invalid_record', 'recorded-1'),
    ]);
  for (const token of ['42', '42.0', '4.2e1', '0', '-0', '9007199254740991'])
    assert.equal(eventsOf(read(withSeconds(token)))[0]!.kind, 'verification_outcome', token);
  const withBase = text.replace('"base_count": 3', '"base_count": 2.9999999999999999');
  assert.deepEqual(gapsOf(read(withBase)), [gap('source', 'invalid_record', 'recorded-1')]);
  const withVersion = text.replace('{', '{ "schemaVersion": 0.99999999999999999,');
  assert.deepEqual(gapsOf(read(withVersion)), [gap('source', 'invalid_record', null)]);
});

test('a record without a candidate is an attribution gap, not an outcome', () => {
  assert.deepEqual(gapsOf(read(twin((record) => (record.candidate = null)))), [
    gap('attribution', 'missing_source', 'recorded-1'),
  ]);
});

test('a missing candidate keeps the version 1 gap ID even without a delivery', () => {
  const text = JSON.stringify(twin((record) => (record.candidate = null)));
  const unbound = readTelemetryRecord(verifyResultSource, recordOf(text), {
    ...telemetry,
    context: {},
  });
  for (const lines of [read(text), unbound]) {
    assert.deepEqual(gapsOf(lines), [gap('attribution', 'missing_source', 'recorded-1')]);
    assert.equal(
      eventsOf(lines)[0]!.eventId,
      sha256(`verify-result\n${sha256(text)}\ngap\ncandidate`),
    );
  }
});

test('a recorded binding of another Git width loses only the incompatible added fact', () => {
  const [clean] = eventsOf(read(fixtureObject(name)));
  assert.ok(clean?.kind === 'verification_outcome' && clean.schemaVersion === 2);
  for (const [field, fact] of [
    ['base_sha', 'base'],
    ['tree', 'tree'],
  ] as const) {
    const text = JSON.stringify({ ...fixtureObject(name), [field]: 'a'.repeat(64) });
    const [event] = eventsOf(read(text));
    assert.equal(
      event!.eventId,
      sha256(`verify-result\n${sha256(text)}\nverification_outcome\noutcome`),
    );
    assert.deepEqual(event!.payload, { ...clean.payload, [fact]: null });
  }
});

test('claim 8: the valid twin is read; an invalid twin and an unknown version are gaps', () => {
  assert.equal(eventsOf(read(fixtureObject(name)))[0]!.kind, 'verification_outcome');
  const invalid = [
    twin((record) => (record.verdict = 'YELLOW')),
    twin((record) => (record.candidate = 'not-a-commit')),
    twin((record) => (record.run = '')),
    twin((record) => (record.run = 'line\nbreak')),
    twin((record) => (record.gate = 'yes')),
    twin((record) => (record.seconds = -1)),
    twin((record) => (record.main = 'false')),
    twin((record) => (record.base_count = '3')),
    twin((record) => (record.tree = 'example')),
    twin((record) => (record.base_sha = 7)),
  ];
  for (const record of invalid)
    assert.deepEqual(gapsOf(read(record)), [gap('source', 'invalid_record', 'recorded-1')]);
  // A record with an unknown or a missing field is not the recorded format: nothing is read from it.
  for (const record of [
    { ...fixtureObject(name), note: 'example' },
    twin((record) => delete record.tree),
  ])
    assert.deepEqual(gapsOf(read(record)), [gap('source', 'unknown_format_version', null)]);
  // A versioned record is read as that version of the verify result format, never as recorded.
  assert.deepEqual(gapsOf(read({ ...fixtureObject(name), schemaVersion: 1 })), [
    gap('source', 'invalid_record', '1'),
  ]);
  assert.deepEqual(gapsOf(read({ ...fixtureObject(name), schemaVersion: 3 })), [
    gap('source', 'unknown_format_version', '3'),
  ]);
});

test('a router result is not mistaken for a verify result', () => {
  assert.deepEqual(gapsOf(read(fixtureText('router-result-v1.json'))), [
    gap('source', 'invalid_record', '1'),
  ]);
});

const live = 'verify-result-v1.json';
const timing = (value: string | object) =>
  readTelemetryRecord(verifyTimingSource, recordOf(value), bound);

test('verification timing follows the run across copies, with one gap for a duration alone', () => {
  const result = fixtureObject(live);
  const edges = eventsOf(timing(result));
  const span = sha256('verify-run\n' + result.run);
  assert.deepEqual(
    edges.map((event) => [event.schemaVersion, event.kind, event.occurredAt, event.payload]),
    (['start', 'end'] as const).map((edge) => [
      2,
      'time_span',
      edge === 'start' ? result.timing.startedAt : result.timing.endedAt,
      { span, edge, phase: 'verification', activity: 'work', waitReason: null },
    ]),
  );
  assert.deepEqual(eventsOf(timing(fixtureText(live))), edges);
  const other = eventsOf(timing({ ...result, run: 'b'.repeat(64) }));
  assert.equal(new Set([...edges, ...other].map((event) => event.eventId)).size, 4);

  const legacy = timing(fixtureText(name));
  assert.equal(legacy.length, 1);
  assert.equal(eventsOf(legacy)[0]!.schemaVersion, 2);
  assert.deepEqual(gapsOf(legacy), [gap('time', 'missing_time', 'recorded-1')]);
});

test('an invalid or unbound result cannot supply verification seconds', () => {
  const result = fixtureObject(live);
  const unbound = readTelemetryRecord(verifyTimingSource, recordOf(result), {
    ...telemetry,
    context: {},
  });
  assert.deepEqual(gapsOf(unbound), [gap('attribution', 'missing_source', '1')]);
  result.timing.endedAt = '2026-12-04T09:00:00Z';
  assert.deepEqual(gapsOf(timing(result)), [gap('source', 'invalid_record', '1')]);
});

const liveTwin = (change: (record: Record<string, any>) => void) => {
  const record = fixtureObject(live);
  change(record);
  return record;
};

test('a verify result of format version 1 gives one outcome; only its read fields leave it', () => {
  const [event, ...rest] = eventsOf(read(fixtureText(live)));
  assert.deepEqual(rest, []);
  assert.equal(event!.kind, 'verification_outcome');
  assert.deepEqual(event!.source, {
    adapter: 'verify-result',
    adapterVersion: 3,
    clientVersion: null,
    formatVersion: '1',
  });
  // The run's end is the event's time, so a predicate can place it before or after a merge.
  assert.equal(event!.occurredAt, '2026-12-04T10:03:12.500Z');
  assert.deepEqual(event!.context, { ...bound.context, client: 'verify' });
  assert.deepEqual(event!.payload, {
    run: sha256('verify-run\n' + 'a'.repeat(64)),
    status: 'passed',
    complete: true,
    gateValid: true,
    candidate: '1'.repeat(40),
    mode: 'required',
    base: '3'.repeat(40),
    tree: '2'.repeat(40),
  });
  // Nothing of the plan digests, counts or start time reaches the event.
  const text = JSON.stringify(event);
  for (const digit of ['4', '5', '6']) assert.ok(!text.includes(digit.repeat(40)), digit);
});

test('verdicts, the gate and the binding of a version 1 result are read as written', () => {
  const outcome = (change: (record: Record<string, any>) => void) =>
    eventsOf(read(liveTwin(change)))[0]!.payload as Record<string, unknown>;
  const failed = outcome((record) => {
    record.verdict = 'failed';
    record.reason = 'red_evidence';
    record.gateValid = false;
    record.counts.passed = 4;
    record.counts.failed = 1;
  });
  assert.deepEqual([failed.status, failed.gateValid, failed.complete], ['failed', false, true]);
  const blocked = outcome((record) => {
    record.verdict = 'blocked';
    record.reason = 'unbound_plan';
    record.mode = 'required';
    record.gateValid = false;
    record.counts = {
      obligations: 0,
      fresh: 0,
      reused: 0,
      passed: 0,
      failed: 0,
      blocked: 0,
      cases: null,
    };
    record.plan = { basePlan: '4'.repeat(64), scaffold: null, approval: null, bound: false };
  });
  assert.deepEqual([blocked.status, blocked.complete], ['blocked', false]);
  const observing = outcome((record) => {
    record.mode = 'observing';
    record.gateValid = null;
  });
  assert.equal(observing.gateValid, null);
});

test('observing results keep the version 1 outcome, gate value and ID even with a boolean gate', () => {
  for (const gateValid of [null, true, false]) {
    const text = JSON.stringify({ ...fixtureObject(live), mode: 'observing', gateValid });
    const [event, ...rest] = eventsOf(read(text));
    assert.deepEqual(rest, []);
    assert.ok(event?.kind === 'verification_outcome' && event.schemaVersion === 2);
    assert.equal(
      event.eventId,
      sha256(`verify-result\n${sha256(text)}\nverification_outcome\noutcome`),
    );
    assert.equal(event.payload.mode, gateValid === null ? 'observing' : null);
    assert.equal(event.payload.gateValid, gateValid);
    assert.equal(event.payload.status, 'passed');
    assert.equal(event.payload.complete, true);
  }
});

test('claim 8 for version 1: foreign, partial and invalid files are gaps, never outcomes', () => {
  assert.equal(eventsOf(read(fixtureObject(live)))[0]!.kind, 'verification_outcome');
  const text = fixtureText(live);
  const invalid: (string | object)[] = [
    liveTwin((record) => (record.verdict = 'green')),
    liveTwin((record) => (record.reason = 'red_evidence')),
    liveTwin((record) => (record.candidate = 'not-a-commit')),
    liveTwin((record) => (record.kind = 'green-record')),
    liveTwin((record) => (record.note = 'example')),
    liveTwin((record) => delete record.plan),
    liveTwin((record) => (record.counts.cases = -1)),
    liveTwin((record) => (record.timing.endedAt = '2026-12-04T09:00:00Z')),
    // A record of another kind with the same version.
    { schemaVersion: 1, kind: 'green-record' },
  ];
  for (const record of invalid)
    assert.deepEqual(gapsOf(read(record)), [gap('source', 'invalid_record', '1')]);
  // Partial files: cut anywhere, the text is no JSON object, so not even its version is known.
  for (const partial of [text.slice(0, text.length - 2), text.slice(0, text.indexOf('"counts"'))])
    assert.deepEqual(gapsOf(read(partial)), [gap('source', 'invalid_record', null)]);
  assert.deepEqual(gapsOf(read(liveTwin((record) => (record.schemaVersion = 3)))), [
    gap('source', 'unknown_format_version', '3'),
  ]);
});

test('an unbound delivery cannot become an invented verification attribution', () => {
  const lines = readTelemetryRecord(verifyResultSource, recordOf(fixtureText(live)), {
    ...telemetry,
    context: {},
  });
  assert.deepEqual(gapsOf(lines), [gap('attribution', 'missing_source', '1')]);
});

test('version 2 preserves a blocked checkout and its timing without exporting the reason', () => {
  const blocked = liveTwin((record) => {
    record.schemaVersion = 2;
    record.reason = 'dirty_tree';
    record.verdict = 'blocked';
    record.mode = 'required';
    record.gateValid = false;
    record.plan = { ...record.plan, scaffold: null, approval: null, bound: false };
    record.counts = {
      obligations: 0,
      fresh: 0,
      reused: 0,
      passed: 0,
      failed: 0,
      blocked: 0,
      cases: null,
    };
  });
  assert.deepEqual(gapsOf(read({ ...blocked, reason: 'other' })), [
    gap('source', 'invalid_record', '2'),
  ]);
  assert.deepEqual(
    gapsOf(
      readTelemetryRecord(verifyResultSource, recordOf(blocked), { ...telemetry, context: {} }),
    ),
    [gap('attribution', 'missing_source', '2')],
  );
  const events = eventsOf(read(blocked));
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.ok(
    event.schemaVersion === 1 && event.kind === 'verification_outcome',
    JSON.stringify(event),
  );
  assert.equal(event.source.formatVersion, '2');
  assert.equal(event.context.delivery, bound.context.delivery);
  const [previous] = eventsOf(read(fixtureObject(live)));
  assert.ok(previous?.kind === 'verification_outcome' && previous.schemaVersion === 2);
  assert.throws(
    () =>
      readObserverEvent(
        JSON.stringify({ ...previous, source: { ...previous.source, formatVersion: '2' } }),
      ),
    (error) => error instanceof ObserverEventRefusal && error.code === 'invalid_document',
  );
  assert.equal(event.source.adapterVersion, 3);
  assert.equal(event.payload.candidate, blocked.candidate);
  assert.equal(event.occurredAt, blocked.timing.endedAt);
  assert.equal(event.payload.run, sha256('verify-run\n' + blocked.run));
  for (const data of [
    blocked,
    { ...blocked, base: 'b'.repeat(40) },
    { ...blocked, tree: 'c'.repeat(40) },
  ]) {
    const raw = JSON.stringify(data);
    const [observed] = eventsOf(read(raw));
    assert.equal(
      observed?.eventId,
      sha256('verify-result\n' + sha256(raw) + '\nverification_outcome\noutcome'),
    );
  }
  for (const entry of eventsOf(timing(blocked))) {
    assert.ok(entry.kind === 'time_span');
    assert.equal(entry.payload.span, event.payload.run);
    assert.equal(entry.context.delivery, bound.context.delivery);
  }
  assert.equal(event.payload.status, 'blocked');
  assert.equal(event.payload.complete, false);
  assert.equal(event.payload.gateValid, false);
  assert.ok(!JSON.stringify(events).includes('dirty_tree'));
  assert.deepEqual(
    eventsOf(timing(blocked)).map(
      (entry) => entry.kind === 'time_span' && [entry.payload.edge, entry.occurredAt],
    ),
    [
      ['start', blocked.timing.startedAt],
      ['end', blocked.timing.endedAt],
    ],
  );
});
