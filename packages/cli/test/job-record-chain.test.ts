// The job record's chain (A2-18): a model fallback is kept as its own kind, apart from a billing
// switch, with each side's profile and billing; a job without a step keeps an empty chain. Each
// attempt keeps its profile, channel and billing. Closed values only.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Switch } from '@temrax/router';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { jobRecord, jobRecordText } from '../src/job-record.ts';

const recordOf = (
  switches: readonly Switch[] | undefined,
  attempts?: Parameters<typeof jobRecord>[0]['attempts'],
) =>
  parseRouterJobRecord(
    jobRecordText(
      jobRecord({
        job: 'example-job-1',
        result: 'c'.repeat(64),
        readConfinement: 'strict',
        probes: [],
        probeExceptions: [],
        deny: { leftOut: [], missing: [] },
        attempts,
        switches,
      }),
    ),
  );

test('A2-18: a model fallback is its own kind in the chain, apart from a billing switch; its twin without a step is empty', () => {
  const record = recordOf(
    [
      {
        kind: 'billing',
        reason: 'unavailable',
        from: { profile: 'example-primary', billing: 'api' },
        to: { profile: 'example-primary', billing: 'subscription' },
      },
      {
        kind: 'model',
        reason: 'unavailable',
        from: { profile: 'example-primary', billing: 'subscription' },
        to: { profile: 'example-fallback', billing: 'api' },
      },
    ],
    [
      { profile: 'example-primary', channel: 'claude-cli', billing: 'api' },
      { profile: 'example-primary', channel: 'claude-cli', billing: 'subscription' },
      { profile: 'example-fallback', channel: 'claude-cli', billing: 'api' },
    ],
  );
  assert.deepEqual(
    record.switches?.map((step) => [
      step.kind,
      step.from.profile,
      step.to.profile,
      step.to.billing,
    ]),
    [
      ['billing', 'example-primary', 'example-primary', 'subscription'],
      ['model', 'example-primary', 'example-fallback', 'api'],
    ],
  );
  assert.deepEqual(
    record.attempts?.map((attempt) => attempt.billing),
    ['api', 'subscription', 'api'],
  );
  const twin = recordOf([], []);
  assert.deepEqual(twin.switches, []);
  assert.deepEqual(twin.attempts, []);
});

test('a run without a job (doctor) records neither attempts nor a chain', () => {
  const record = recordOf(undefined);
  assert.equal(record.attempts, undefined);
  assert.equal(record.switches, undefined);
});

test('a chain with a reason no switch can have is left out rather than written wrong', () => {
  const record = recordOf([
    {
      kind: 'billing',
      reason: 'invalid_response',
      from: { profile: 'example-primary', billing: 'api' },
      to: { profile: 'example-primary', billing: 'subscription' },
    },
  ]);
  assert.equal(record.switches, undefined);
});
