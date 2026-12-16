import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  analyze,
  buildReport,
  measurementLine,
  renderReport,
  mergedWithRouterApprovalPredicate,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { readTelemetryRecord } from '@temrax/telemetry';
import { journal } from '../../observer/test/support/events.ts';
import { eventsOf, fixtureObject, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { resultSources } from '../src/observe-sources.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

for (const coverage of ['whole', 'partial']) {
  test(`a version 3 result without a job record binds one API attempt with ${coverage} cost`, () => {
    const previous = fixtureObject('router-result-v1.json');
    const attempt = {
      ...previous.attempts[1],
      channel: 'gemini-api',
      model: 'gemini-4-neon',
      usage: { inputTokens: 40, outputTokens: 18, cachedInputTokens: 6 },
      billableUsage: { inputTokens: 23, outputTokens: 16, cachedInputTokens: 3 },
      costCoverage: coverage,
      apiEquivalentCostUsd: 0.000316,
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
    const journalLines = journal(events);
    const analysis = analyze({
      journalLines,
      attribution: { attributed: [] },
      deliveries: [{ delivery: 'example-delivery-7', merges: [] }],
      predicate: mergedWithRouterApprovalPredicate,
      catalog: bundledCatalog,
      expectedSources: ['router-result'],
    });
    const report = buildReport({
      analysis,
      journalLines,
      stream: 'operational',
      otherStreamEntries: 0,
      observedAt: telemetry.observedAt,
      run: null,
    });
    const figure = report.deliveries[0]!.cost;
    assert.equal(figure.valued, 1);
    const line = measurementLine(report, 'example-delivery-7')!;
    if (coverage === 'partial') {
      assert.ok(line.includes('cost unknown (partial, none, valued 1, gaps missing_usage 1)'));
      assert.deepEqual(
        [figure.state, figure.method, figure.minUsd, figure.maxUsd, figure.gaps.missing_usage],
        // 316 micro-USD less 34 possible write premiums and one rounding step.
        ['partial', 'lower', '0.000289500', null, 1],
      );
      assert.match(renderReport(report), /≥ 0\.0002895 USD/u);
    } else {
      assert.ok(line.includes('cost ≤ 0.01 USD (known, upper, valued 1, gaps none)'));
      assert.deepEqual(
        [figure.state, figure.method, figure.maxUsd],
        ['known', 'upper', '0.000316000'],
      );
    }
  });
}

test('the observer counts one plan probe and preserves both billings on a switch', () => {
  const previous = fixtureObject('router-result-v1.json');
  const zero = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const usage = { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 };
  const api = {
    ...previous.attempts[1],
    channel: 'gemini-api',
    model: 'gemini-4-neon',
    outcome: 'credit_exhausted',
    usage: null,
    billableUsage: zero,
    costCoverage: 'whole',
    apiEquivalentCostUsd: 0,
    amountPaidUsd: 0,
  };
  const plan = {
    ...api,
    channel: 'agy-cli',
    outcome: 'completed',
    usage,
    billableUsage: usage,
    apiEquivalentCostUsd: 0.000309,
    amountPaidUsd: null,
  };
  for (const route of ['api-first', 'subscription-only']) {
    const attempts = route === 'api-first' ? [api, plan] : [plan];
    const text = JSON.stringify({ ...previous, schemaVersion: 3, route, attempts });
    const record = recordOf(text);
    const router = resultSources[0]!({
      routerResults: [],
      verifyResults: [],
      covered: new Map(),
      workTimes: () => null,
    });
    const reading = router.inspect(record, sha(text));
    const events = eventsOf(
      reading.sources.flatMap((source) => readTelemetryRecord(source, record, telemetry)),
    );
    assert.equal(events.filter((e) => e.source.adapter === 'router-probe-gate').length, 1);
    assert.equal(events.filter((e) => e.kind === 'review_outcome').length, 1);
    const tokens = events.filter((e) => e.kind === 'usage');
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0]!.payload.provider, 'google');
    assert.equal(tokens[0]!.payload.billing, 'subscription');
    assert.equal(tokens[0]!.payload.tokens.cachedInput, 60);
    assert.equal(
      events.filter((e) => e.kind === 'cost' && e.payload.amountUsd === 0.000309).length,
      1,
    );
  }
});
