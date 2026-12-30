import assert from 'node:assert/strict';
import test from 'node:test';
import document from '../price-catalog.json' with { type: 'json' };
import {
  bundledCatalog,
  checkCatalog,
  priceEntry,
  attemptCost,
  valueResponse,
} from '../src/index.ts';

test('the current work profile has standard and long-context prices', () => {
  const entry = priceEntry(bundledCatalog, 'gpt-6.3-astra');
  assert.equal(entry?.provider, 'openai');
  const charge = (input_tokens: number) =>
    attemptCost(
      {
        input_tokens,
        output_tokens: 1000,
        input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 0 },
      },
      entry,
      'subscription',
    );
  assert.equal(charge(272000).apiEquivalentUsd, 2.2084);
  assert.equal(charge(272001).apiEquivalentUsd, 4.396816);
  assert.equal(charge(272001).amountPaidUsd, null);
});

test('the catalog names every accepted level and exact version, with one response limit', () => {
  assert.equal(bundledCatalog.schemaVersion, 2);
  for (const [model, levels] of [
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-carbon', ['low', 'medium', 'high']],
    ['gemini-helium', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ] as const) {
    const entry = priceEntry(bundledCatalog, model);
    assert.equal(entry?.provider, 'google');
    assert.deepEqual(entry.thinkingLevels, levels);
    assert.deepEqual(entry.modelVersions, [model]);
    assert.ok(Object.isFrozen(entry.thinkingLevels) && Object.isFrozen(entry.modelVersions));
    assert.equal(entry.maxOutputTokens, 32768);
  }
});

test('gemini-helium carries standard, cached, cache-write, priority and flex rates', () => {
  const entry = priceEntry(bundledCatalog, 'gemini-helium');
  assert.equal(entry?.provider, 'google');
  assert.equal(entry.inputPerMillion, 1.5);
  assert.equal(entry.outputPerMillion, 7.5);
  assert.equal(entry.reasoningPerMillion, 7.5);
  assert.equal(entry.cachedInputPerMillion, 0.075);
  assert.equal(entry.cacheWritePerMillion, 1.875);
  assert.equal(entry.priorityMultiplier, 1.8);
  assert.equal(entry.flexMultiplier, 0.5);
  assert.equal(entry.source, 'https://aistudio.google.com/docs/pricing#gemini-helium');
  assert.equal(entry.retrievedAt, '2026-12-22');
  const charge = attemptCost(
    {
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      input_tokens_details: { cached_tokens: 200_000 },
    },
    entry,
    'api',
  );
  // 800k uncached at cache-write upper bound ($1.875 -> $1.50) + 200k cached ($0.075 -> $0.015) + 100k output ($7.50 -> $0.75) = $2.265.
  assert.equal(charge.apiEquivalentMethod, 'upper');
  assert.equal(charge.apiEquivalentUsd, 2.265);
  assert.equal(charge.amountPaidUsd, null);
});

test('gemini-4-hydrogen carries standard, cached, cache-write, priority and flex rates in short and long ranges', () => {
  const entry = priceEntry(bundledCatalog, 'gemini-4-hydrogen');
  assert.equal(entry?.provider, 'google');
  assert.equal(entry.inputPerMillion, 1.5);
  assert.equal(entry.outputPerMillion, 7.5);
  assert.equal(entry.reasoningPerMillion, 7.5);
  assert.equal(entry.cachedInputPerMillion, 0.075);
  assert.equal(entry.cacheWritePerMillion, 1.875);
  assert.equal(entry.priorityMultiplier, 1.8);
  assert.equal(entry.flexMultiplier, 0.5);
  assert.equal(entry.source, 'https://aistudio.google.com/docs/pricing#gemini-4-hydrogen');
  assert.equal(entry.retrievedAt, '2026-12-30');
  // Short (100k input: 80k uncached × 1.875 + 20k cached × 0.075 + 10k output × 7.5 = 226,500 micro-USD).
  const shortCharge = attemptCost(
    {
      input_tokens: 100_000,
      output_tokens: 10_000,
      input_tokens_details: { cached_tokens: 20_000 },
    },
    entry,
    'api',
  );
  assert.equal(shortCharge.apiEquivalentMethod, 'upper');
  assert.equal(shortCharge.apiEquivalentUsd, 0.2265);
  assert.equal(shortCharge.amountPaidUsd, null);
  // Long (500k input: unified 1M pricing without surcharge -> 400k × 1.875 + 100k × 0.075 + 50k × 7.5 = $1.1325).
  const longCharge = attemptCost(
    {
      input_tokens: 500_000,
      output_tokens: 50_000,
      input_tokens_details: { cached_tokens: 100_000 },
    },
    entry,
    'api',
  );
  assert.equal(longCharge.apiEquivalentMethod, 'upper');
  assert.equal(longCharge.apiEquivalentUsd, 1.1325);
  assert.equal(longCharge.amountPaidUsd, null);
  // Response valuation bounds uncached input between $1.50 and $1.875 in both short and long ranges.
  assert.deepEqual(
    valueResponse(bundledCatalog, {
      provider: 'google',
      model: 'gemini-4-hydrogen',
      tokens: {
        input: 100_000,
        cachedInput: 20_000,
        cacheWrite: null,
        output: 10_000,
        reasoning: null,
      },
    }),
    {
      status: 'valued',
      basis: 'response',
      method: 'interval',
      minNano: 196_500_000n,
      maxNano: 226_500_000n,
      tier: 'standard',
      catalogDate: '2026-12-30',
    },
  );
  assert.deepEqual(
    valueResponse(bundledCatalog, {
      provider: 'google',
      model: 'gemini-4-hydrogen',
      tokens: {
        input: 500_000,
        cachedInput: 100_000,
        cacheWrite: null,
        output: 50_000,
        reasoning: null,
      },
    }),
    {
      status: 'valued',
      basis: 'response',
      method: 'interval',
      minNano: 982_500_000n,
      maxNano: 1_132_500_000n,
      tier: 'standard',
      catalogDate: '2026-12-30',
    },
  );
});

test('a Google entry is closed and specific to catalog version 2', () => {
  const model = 'gemini-4-neon';
  const entry = document.models[model];
  const read = (changes: object, schemaVersion = 2) =>
    checkCatalog({ schemaVersion, models: { [model]: { ...entry, ...changes } } });
  assert.equal(read({}).schemaVersion, 2);
  assert.throws(() => read({}, 1), { code: 'invalid_document' });
  for (const change of [
    { modelVersions: [] },
    { modelVersions: ['*'] },
    { modelVersions: [model, model] },
    { thinkingLevels: ['HIGH'] },
    { thinkingLevels: [] },
    { thinkingLevels: ['low', 'low'] },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 32769 },
    { maxOutputTokens: 1.5 },
    { priorityMultiplier: 0 },
    { flexMultiplier: null },
    { cachedInputPerMillion: undefined },
    { cacheWritePerMillion: -1 },
    { promptThreshold: {} },
    { extra: true },
  ])
    assert.throws(() => read(change), { code: 'invalid_document' });
});
