// The verify-result source against its recorded example (the recorded format; live verify is a
// named gap of this phase): claim 8 at the telemetry boundary and the closed reading of the record.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '../src/index.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, recordOf, telemetry } from './support.ts';

const name = 'verify-result-recorded.json';
const read = (value: string | object) =>
  readTelemetryRecord(verifyResultSource, recordOf(value), telemetry);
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
    adapterVersion: 1,
    formatVersion: 'recorded-1',
  });
  assert.deepEqual(event!.context, { ...telemetry.context, client: 'verify' });
  assert.equal(event!.occurredAt, null);
  assert.deepEqual(event!.payload, {
    run: sha256('verify-run\nexample-verify-run-1'),
    status: 'passed',
    complete: true,
    gateValid: null,
    candidate: '6'.repeat(40),
  });
});

test('verdicts map to statuses; an exit record without a plan is incomplete', () => {
  const outcome = (change: (record: Record<string, any>) => void) =>
    eventsOf(read(twin(change)))[0]!.payload as Record<string, unknown>;
  assert.equal(outcome((record) => (record.verdict = 'RED')).status, 'failed');
  const exit = outcome((record) => {
    record.verdict = 'UNKNOWN';
    record.base_count = null;
    record.selection = null;
    record.steps = [];
    record.selected_tests = null;
  });
  assert.deepEqual([exit.status, exit.complete], ['blocked', false]);
  assert.equal(outcome((record) => (record.base_count = 0)).complete, true);
  assert.equal(outcome((record) => (record.gate = true)).gateValid, true);
  assert.equal(outcome((record) => (record.candidate = 'a'.repeat(64))).candidate, 'a'.repeat(64));
});

test('the opaque containers are never read: their content changes no output value', () => {
  const payload = (record: object) => eventsOf(read(record))[0]!.payload;
  const expected = payload(fixtureObject(name));
  const changed = twin((record) => {
    record.selection = { unexpected: true };
    record.steps = [null, 'example', { other: 1 }];
    record.window = {};
    record.selected_tests = [1];
    record.process = { unexpected: [] };
  });
  assert.deepEqual(payload(changed), expected);
  const emptied = twin((record) => {
    record.selection = null;
    record.window = null;
    record.selected_tests = null;
    record.process = null;
  });
  assert.deepEqual(payload(emptied), expected);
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

test('claim 8: the valid twin is read; an invalid twin and an unknown version are gaps', () => {
  assert.equal(eventsOf(read(fixtureObject(name)))[0]!.kind, 'verification_outcome');
  const invalid = [
    twin((record) => (record.verdict = 'YELLOW')),
    twin((record) => (record.candidate = 'not-a-commit')),
    twin((record) => (record.run = '')),
    twin((record) => (record.run = 'line\nbreak')),
    twin((record) => (record.gate = 'yes')),
    twin((record) => (record.seconds = -1)),
    twin((record) => (record.steps = null)),
    twin((record) => (record.steps = {})),
    twin((record) => (record.selection = [])),
    twin((record) => (record.window = 'example')),
    twin((record) => (record.selected_tests = {})),
    twin((record) => (record.main = 'false')),
    twin((record) => (record.process = [])),
  ];
  for (const record of invalid)
    assert.deepEqual(gapsOf(read(record)), [gap('source', 'invalid_record', 'recorded-1')]);
  // A record with an unknown or a missing field is not the recorded format: nothing is read from it.
  for (const record of [
    { ...fixtureObject(name), note: 'example' },
    twin((record) => delete record.window),
  ])
    assert.deepEqual(gapsOf(read(record)), [gap('source', 'unknown_format_version', null)]);
  // A versioned verify result is a later format this adapter version does not decode.
  assert.deepEqual(gapsOf(read({ ...fixtureObject(name), schemaVersion: 1 })), [
    gap('source', 'unknown_format_version', '1'),
  ]);
});

test('a router result is not mistaken for a verify result', () => {
  assert.deepEqual(gapsOf(read(fixtureText('router-result-v1.json'))), [
    gap('source', 'unknown_format_version', '1'),
  ]);
});
