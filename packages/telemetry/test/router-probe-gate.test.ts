// The probe-gate source against the recorded router result: result version 1 records no probe cost,
// so every probe gate the result shows is a cost gap (claim 13), and claim 8 at its boundary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  readTelemetryRecord,
  routerProbeGateSource,
  TelemetryRecordRefusal,
} from '../src/index.ts';
import { probeGates } from '../src/router-probe-gate.ts';
import { eventsOf, fixtureObject, fixtureText, gapsOf, recordOf, telemetry } from './support.ts';

const name = 'router-result-v1.json';
const read = (value: string | object) =>
  readTelemetryRecord(routerProbeGateSource, recordOf(value), telemetry);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// The recorded example's attempts: the Agents API, then the Codex CLI.
function withChannels(...channels: string[]) {
  const result = fixtureObject(name);
  const template = result.attempts.at(-1);
  result.attempts = channels.map((channel, index) => ({
    ...template,
    channel,
    outcome: index === channels.length - 1 ? 'completed' : 'unavailable',
  }));
  return result;
}

test('the recorded example shows one probe gate (its Codex CLI attempt): one cost gap, never zero', () => {
  const text = fixtureText(name);
  const events = eventsOf(read(text));
  assert.equal(events.length, 1);
  const [gap] = events;
  assert.equal(gap!.kind, 'gap');
  assert.deepEqual(gap!.source, {
    adapter: 'router-probe-gate',
    adapterVersion: 1,
    formatVersion: '1',
  });
  assert.deepEqual(gap!.payload, { dimension: 'cost', reason: 'missing_cost', records: 1 });
  assert.deepEqual(gap!.context, { ...telemetry.context, client: 'router' });
  assert.equal(gap!.occurredAt, null);
  assert.equal(
    gap!.eventId,
    sha256(['router-probe-gate', sha256(text), 'gap', 'probe-gate'].join('\n')),
  );
});

test('one gate per command-line channel, one more for a failed probe, none for the Agents API alone', () => {
  assert.deepEqual(read(withChannels('openai-agents-api')), []);
  assert.equal(probeGates(withChannels('openai-agents-api') as never), 0);
  assert.equal(probeGates(withChannels('codex-cli', 'codex-cli') as never), 1);
  assert.equal(probeGates(withChannels('claude-cli', 'codex-cli') as never), 2);
  const blocked = fixtureObject(name);
  blocked.status = 'blocked';
  blocked.cause = 'probe_failed';
  blocked.attempts = [];
  delete blocked.verdictLine;
  delete blocked.findings;
  assert.deepEqual(
    gapsOf(read(blocked)).map((entry) => entry.records),
    [1],
  );
  const other = { ...blocked, cause: 'view_refused' };
  assert.deepEqual(read(other), []);
  const both = withChannels('openai-agents-api', 'claude-cli');
  both.attempts.at(-1).outcome = 'unavailable';
  both.status = 'blocked';
  both.cause = 'probe_failed';
  delete both.verdictLine;
  delete both.findings;
  assert.deepEqual(
    gapsOf(read(both)).map((entry) => entry.records),
    [2],
  );
});

test('claim 8: an invalid twin and an unknown version are gaps of the reader, never a probe count', () => {
  const invalid = fixtureObject(name);
  invalid.attempts[1].channel = 'shell';
  assert.deepEqual(gapsOf(read(invalid)), [
    { dimension: 'source', reason: 'invalid_record', records: 1, formatVersion: '1' },
  ]);
  const newer = { ...fixtureObject(name), schemaVersion: 2 };
  assert.deepEqual(gapsOf(read(newer)), [
    { dimension: 'source', reason: 'unknown_format_version', records: 1, formatVersion: '2' },
  ]);
  const legacy = { job: 'example-job', status: 'DONE', attempts: [{ channel: 'codex-cli' }] };
  assert.deepEqual(gapsOf(read(legacy)), [
    { dimension: 'source', reason: 'unknown_format_version', records: 1, formatVersion: null },
  ]);
  assert.throws(
    () => routerProbeGateSource.decode(recordOf(fixtureText(name)), '2', telemetry),
    TelemetryRecordRefusal,
  );
});
