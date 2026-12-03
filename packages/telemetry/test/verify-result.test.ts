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
  });
  assert.deepEqual([exit.status, exit.complete], ['blocked', false]);
  assert.equal(outcome((record) => (record.base_count = 0)).complete, true);
  assert.equal(outcome((record) => (record.gate = true)).gateValid, true);
  assert.equal(outcome((record) => (record.candidate = 'a'.repeat(64))).candidate, 'a'.repeat(64));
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
