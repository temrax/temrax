// The probe record `route` writes: the probe record of every job, with each probe that threw
// recorded after the probes, with its message.
import assert from 'node:assert/strict';
import test from 'node:test';
import { probeRecordText } from '../src/probe.ts';
import type { JobProbeEntry } from '../src/qualification.ts';
import { jobProbeRecordText } from '../src/route.ts';

const ENTRY: JobProbeEntry = {
  channel: 'codex-cli',
  billing: 'subscription',
  model: 'example-model',
  effort: 'xhigh',
  passed: false,
  failed: ['attempt'],
  trace: null,
  qualification: 'failed',
  gap: { reason: 'version_call_failed', message: 'UnconfirmedEnd: end-unconfirmed' },
};

test('the job probe record keeps the probe record and adds the probes that threw, in order', () => {
  const thrown = [
    {
      kind: 'probe_exception' as const,
      adapter: 'codex-cli',
      billing: 'subscription' as const,
      message: 'UnconfirmedEnd: end-unconfirmed',
    },
  ];
  const record = JSON.parse(jobProbeRecordText([ENTRY], 'strict', thrown)) as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(record), [
    'schemaVersion',
    'readConfinement',
    'probes',
    'probeExceptions',
  ]);
  const { probeExceptions, ...rest } = record;
  assert.deepEqual(rest, JSON.parse(probeRecordText([ENTRY], 'strict')));
  assert.deepEqual(probeExceptions, thrown);
  assert.deepEqual((record.probes as JobProbeEntry[])[0]!.gap, ENTRY.gap);
  assert.deepEqual(JSON.parse(jobProbeRecordText([], 'non-strict', [])), {
    schemaVersion: 1,
    readConfinement: 'non-strict',
    probes: [],
    probeExceptions: [],
  });
  assert.ok(jobProbeRecordText([], 'strict', []).endsWith('}\n'));
});
