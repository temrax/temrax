import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readTelemetryRecord } from '@temrax/telemetry';
import { eventsOf, fixtureObject, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { resultSources } from '../src/observe-sources.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

for (const coverage of ['whole', 'partial']) {
  test(`a version 3 result without a job record binds one API attempt with ${coverage} cost`, () => {
    const previous = fixtureObject('router-result-v1.json');
    const attempt = {
      ...previous.attempts[1],
      channel: 'gemini-api',
      usage: { inputTokens: 40, outputTokens: 18, cachedInputTokens: 6 },
      billableUsage: { inputTokens: 23, outputTokens: 16, cachedInputTokens: 3 },
      costCoverage: coverage,
      amountPaidUsd: null,
    };
    const text = JSON.stringify({ ...previous, schemaVersion: 3, attempts: [attempt] });
    const record = recordOf(text);
    const digest = sha(text);
    const router = resultSources[0]!({
      routerResults: [],
      verifyResults: [],
      covered: new Map(),
      workTimes: () => null,
    });
    const reading = router.inspect(record, digest);
    assert.equal(reading.candidate, previous.binding.candidate);
    assert.equal(reading.review?.attempts, 1);
    assert.deepEqual(
      reading.sources.map((s) => s.adapter),
      ['router-result', 'router-probe-gate'],
    );
    const events = eventsOf(
      reading.sources.flatMap((source) => readTelemetryRecord(source, record, telemetry)),
    );
    assert.deepEqual(
      events.map((e) => e.kind),
      ['review_outcome', 'usage', 'cost', 'gap'],
    );
    assert.ok(
      events.every((e) => e.source.formatVersion === '3' && e.source.adapter === 'router-result'),
    );
    const [, usage, cost, gap] = events;
    assert.ok(usage?.kind === 'usage' && cost?.kind === 'cost' && gap?.kind === 'gap');
    assert.equal(usage.payload.provider, 'google');
    assert.equal(usage.payload.billing, 'api');
    assert.deepEqual(usage.payload.tokens, {
      input: 40,
      cachedInput: 6,
      output: 18,
      reasoning: null,
      cacheWrite: null,
    });
    assert.equal(cost.payload.basis, 'api_equivalent');
    assert.equal(cost.payload.amountUsd, attempt.apiEquivalentCostUsd);
    const suffix = coverage === 'whole' ? 'cost' : 'partial-cost';
    assert.equal(
      gap.eventId,
      sha(['router-result', digest, 'gap', 'attempt-0-' + suffix].join('\n')),
    );
    assert.equal(gap.payload.reason, 'missing_cost');
  });
}
