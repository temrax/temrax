import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ANTHROPIC_CACHE_FIELDS,
  ENTRY_FIELDS,
  LONG_CONTEXT_FIELDS,
  OPENAI_CACHE_FIELDS,
  PROMPT_THRESHOLD_FIELDS,
} from '../src/catalog.ts';
import {
  CatalogRefusal,
  attemptCost,
  bundledCatalog,
  catalogSchema,
  parseCatalog,
  priceEntry,
  valueResponse,
  type Usage,
} from '../src/index.ts';

const catalogText = readFileSync(new URL('../price-catalog.json', import.meta.url), 'utf8');

// Invented catalog for hand calculation; the source host and model ids are made up.
const invented = parseCatalog(
  JSON.stringify({
    schemaVersion: 1,
    models: {
      'example-openai': {
        provider: 'openai',
        inputPerMillion: 10,
        outputPerMillion: 50,
        reasoningPerMillion: 50,
        containerSmallPerSession: 0,
        cachedInputPerMillion: 1,
        cacheWrite30mPerMillion: 12.5,
        cacheWrite12hPerMillion: 25,
        longContext: {
          thresholdInputTokens: 272000,
          inputPerMillion: 20,
          cachedInputPerMillion: 2,
          cacheWrite30mPerMillion: 25,
          cacheWrite12hPerMillion: 50,
          outputPerMillion: 75,
        },
        source: 'https://example.com/pricing',
        retrievedAt: '2026-01-02',
      },
      'example-anthropic': {
        provider: 'anthropic',
        inputPerMillion: 4,
        outputPerMillion: 20,
        reasoningPerMillion: 20,
        cachedInputPerMillion: 0.2,
        cacheWrite5mPerMillion: 5,
        cacheWrite1hPerMillion: 8,
        source: 'https://example.com/pricing',
        retrievedAt: '2026-01-03',
      },
      'example-threshold': {
        provider: 'anthropic',
        inputPerMillion: 0.1,
        outputPerMillion: 0.5,
        reasoningPerMillion: 0.5,
        cachedInputPerMillion: 0.01,
        cacheWrite5mPerMillion: 0.125,
        cacheWrite1hPerMillion: 0.2,
        promptThreshold: { inputTokens: 100000, inputPerMillion: 0.5, outputPerMillion: 2.5 },
        source: 'https://example.com/pricing',
        retrievedAt: '2026-01-03',
      },
      'example-plain': {
        provider: 'openai',
        inputPerMillion: 1,
        outputPerMillion: 2,
        reasoningPerMillion: 2,
        containerSmallPerSession: 0,
        source: 'https://example.com/pricing',
        retrievedAt: '2026-01-04',
      },
    },
  }),
);
const entry = (model: string) => priceEntry(invented, model);
const tokens = (
  input: number,
  output: number,
  cached: number,
  shortWrites: number,
  longWrites = 0,
): Usage => ({
  input_tokens: input,
  output_tokens: output,
  input_tokens_details: {
    cached_tokens: cached,
    cache_write_tokens: shortWrites + longWrites,
    cache_write_tokens_details: { ttl_30m_tokens: shortWrites, ttl_12h_tokens: longWrites },
  },
});

type Schema = {
  properties: Record<string, unknown>;
  required?: string[];
  $defs: Record<string, { properties: Record<string, unknown>; required: string[] }>;
};

test('REQ-PRICE-001: the bundled catalog is dated, schema-checked and gives a hand-calculated price', () => {
  // The catalog file is data next to the code: it is read and checked on its own.
  const parsed = parseCatalog(catalogText);
  assert.deepEqual(parsed, bundledCatalog);
  assert.ok(Object.keys(parsed.models).length > 0);
  for (const value of Object.values(parsed.models)) {
    assert.match(value.retrievedAt, /^\d{4}-\d{2}-\d{2}$/u);
    assert.match(value.source, /^https:\/\//u);
  }
  // gpt-6.1-sol: 50000 × 2 + 40000 × 0.1 + 10000 × 2.5 + 2000 × 10 = 149000 micro-USD.
  const sol = priceEntry(bundledCatalog, 'gpt-6.1-sol');
  assert.deepEqual(attemptCost(tokens(100000, 2000, 40000, 10000), sol, 'api'), {
    apiEquivalentUsd: 0.149,
    apiEquivalentMethod: 'exact',
    amountPaidUsd: 0.149,
    note: null,
  });
  // The structured refusal of a boundary check: invalid content, then an unknown version.
  const document = JSON.parse(catalogText);
  const refusal = (code: string) => (error: unknown) =>
    error instanceof CatalogRefusal && error.code === code;
  document.models['gpt-6.1-sol'].inputPerMillion = -2;
  assert.throws(() => parseCatalog(JSON.stringify(document)), refusal('invalid_document'));
  assert.throws(
    () => parseCatalog(JSON.stringify({ ...JSON.parse(catalogText), schemaVersion: 3 })),
    refusal('unsupported_version'),
  );
});

test('REQ-PRICE-001: Claude Opus 5.6 and Sonnet 5.6 are priced from the bundled catalog', () => {
  // 1000 tokens each of plain input, cache read, 5-minute write, 1-hour write and output.
  // Opus: 4000 + 200 + 5000 + 8000 + 20000; Sonnet: 2000 + 100 + 2500 + 4000 + 10000 micro-USD.
  const usage = tokens(4000, 1000, 1000, 1000, 1000);
  for (const [model, usd] of [
    ['claude-opus-5-6', 0.0372],
    ['claude-sonnet-5-6', 0.0186],
  ] as const) {
    const cost = attemptCost(usage, priceEntry(bundledCatalog, model), 'subscription');
    assert.equal(cost.apiEquivalentUsd, usd);
  }
});

test('REQ-PRICE-001: gpt-5.6-sol and gpt-6-luna match published short and long rates', () => {
  // Short at 272,000 input: 112k plain, 100k cached, 40k 30m write, 20k 12h write, 10k output.
  // Long at 300,000 input: 140k plain, 100k cached, 40k 30m write, 20k 12h write, 10k output.
  // gpt-5.6-sol short: 560k + 50k + 250k + 250k + 300k = 1,410,000 micro-USD ($1.41).
  // gpt-5.6-sol long:  1,400k + 100k + 500k + 500k + 450k = 2,950,000 micro-USD ($2.95).
  // gpt-6-luna short:  11.2k + 1k + 5k + 5k + 5k = 27,200 micro-USD ($0.0272).
  // gpt-6-luna long:   28k + 2k + 10k + 10k + 7.5k = 57,500 micro-USD ($0.0575).
  const shortUsage = tokens(272_000, 10_000, 100_000, 40_000, 20_000);
  const longUsage = tokens(300_000, 10_000, 100_000, 40_000, 20_000);
  for (const [model, shortUsd, longUsd, longMinNano, longMaxNano] of [
    ['gpt-5.6-sol', 1.41, 2.95, 2_700_000_000n, 3_450_000_000n],
    ['gpt-6-luna', 0.0272, 0.0575, 52_500_000n, 67_500_000n],
  ] as const) {
    const item = priceEntry(bundledCatalog, model);
    assert.equal(item?.provider, 'openai');
    assert.equal(item.source, 'https://developers.openai.com/api/docs/pricing');
    assert.equal(item.retrievedAt, '2026-12-30');
    assert.deepEqual(attemptCost(shortUsage, item, 'api'), {
      apiEquivalentUsd: shortUsd,
      apiEquivalentMethod: 'exact',
      amountPaidUsd: shortUsd,
      note: null,
    });
    assert.deepEqual(attemptCost(longUsage, item, 'api'), {
      apiEquivalentUsd: longUsd,
      apiEquivalentMethod: 'upper',
      amountPaidUsd: null,
      note: null,
    });
    assert.deepEqual(
      valueResponse(bundledCatalog, {
        provider: 'openai',
        model,
        tokens: {
          input: 300_000,
          cachedInput: 100_000,
          cacheWrite: 60_000,
          output: 10_000,
          reasoning: 0,
        },
      }),
      {
        status: 'valued',
        basis: 'response',
        method: 'interval',
        minNano: longMinNano,
        maxNano: longMaxNano,
        tier: 'long_context',
        catalogDate: '2026-12-30',
      },
    );
  }
  // Haiku 5.5 above 100,000 tokens still reports unknown instead of guessing cache rates.
  const haiku = priceEntry(bundledCatalog, 'claude-haiku-5-5');
  assert.equal(attemptCost(tokens(100_001, 100, 50_000, 0), haiku, 'api').note, 'PROMPT_THRESHOLD');
  assert.deepEqual(
    valueResponse(bundledCatalog, {
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      tokens: { input: 100_001, cachedInput: 50_000, cacheWrite: 0, output: 100, reasoning: 0 },
    }),
    { status: 'gap', reason: 'missing_rate' },
  );
});

test('REQ-PRICE-001: the JSON Schema states the fields the reader accepts', () => {
  const schema = catalogSchema as Schema;
  assert.deepEqual(Object.keys(schema.properties), ['schemaVersion', 'models']);
  const keys = (name: string) => Object.keys(schema.$defs[name]!.properties);
  assert.deepEqual(keys('openai').sort(), [...ENTRY_FIELDS.openai].sort());
  assert.deepEqual(keys('anthropic').sort(), [...ENTRY_FIELDS.anthropic].sort());
  assert.deepEqual(keys('google').sort(), [...ENTRY_FIELDS.google].sort());
  assert.deepEqual(keys('longContext'), [...LONG_CONTEXT_FIELDS]);
  assert.deepEqual(keys('promptThreshold'), [...PROMPT_THRESHOLD_FIELDS]);
  assert.deepEqual(schema.$defs.longContext!.required, [...LONG_CONTEXT_FIELDS]);
  for (const group of [OPENAI_CACHE_FIELDS, ANTHROPIC_CACHE_FIELDS])
    for (const name of group) assert.ok(!schema.$defs.openai!.required.includes(name));
});

test('REQ-PRICE-002: each cache tier and long context at hand-calculated rates', async (t) => {
  const exact = (usage: Usage, model: string, usd: number) => {
    for (const billing of ['api', 'subscription'] as const)
      assert.deepEqual(attemptCost(usage, entry(model), billing), {
        apiEquivalentUsd: usd,
        apiEquivalentMethod: 'exact',
        amountPaidUsd: billing === 'api' ? usd : null,
        note: null,
      });
  };
  await t.test('OpenAI: input, cache read, 30-minute and 12-hour write', () => {
    exact(tokens(1000, 0, 0, 0), 'example-openai', 0.01); // 1000 × 10
    exact(tokens(1000, 0, 1000, 0), 'example-openai', 0.001); // 1000 × 1
    exact(tokens(1000, 0, 0, 1000), 'example-openai', 0.0125); // 1000 × 12.5
    exact(tokens(1000, 0, 0, 0, 1000), 'example-openai', 0.025); // 1000 × 25
    exact(tokens(1000, 100, 0, 0), 'example-openai', 0.015); // 1000 × 10 + 100 × 50
  });
  await t.test('Anthropic: cache read, 5-minute and 1-hour write', () => {
    exact(tokens(1000, 0, 0, 0), 'example-anthropic', 0.004); // 1000 × 4
    exact(tokens(1000, 0, 1000, 0), 'example-anthropic', 0.0002); // 1000 × 0.2
    exact(tokens(1000, 0, 0, 1000), 'example-anthropic', 0.005); // 1000 × 5
    exact(tokens(1000, 0, 0, 0, 1000), 'example-anthropic', 0.008); // 1000 × 8
    // No long-context surcharge: 1000000 × 4 + 1000 × 20.
    exact(tokens(1000000, 1000, 0, 0), 'example-anthropic', 4.02);
  });
  await t.test('OpenAI long context: the top of the range at the long-context rates', () => {
    // 300000 × 10 = 3.0 at standard rates, 300000 × 20 = 6.0 at long-context rates.
    const usage = tokens(300000, 0, 0, 0);
    assert.deepEqual(attemptCost(usage, entry('example-openai'), 'subscription'), {
      apiEquivalentUsd: 6,
      apiEquivalentMethod: 'upper',
      amountPaidUsd: null,
      note: null,
    });
    // Under API billing the amount paid is unknown inside the range, never guessed.
    assert.equal(attemptCost(usage, entry('example-openai'), 'api').amountPaidUsd, null);
    // 272000 is the last token count at standard rates: 272000 × 10.
    assert.equal(
      attemptCost(tokens(272000, 0, 0, 0), entry('example-openai'), 'api').amountPaidUsd,
      2.72,
    );
  });
  await t.test('a per-request prompt threshold: priced up to it, unknown above it', () => {
    // 100000 × 0.1 + 100 × 0.5 = 10050 micro-USD.
    exact(tokens(100000, 100, 0, 0), 'example-threshold', 0.01005);
    assert.deepEqual(attemptCost(tokens(100001, 100, 0, 0), entry('example-threshold'), 'api'), {
      apiEquivalentUsd: null,
      apiEquivalentMethod: null,
      amountPaidUsd: null,
      note: 'PROMPT_THRESHOLD',
    });
  });
  await t.test('API-equivalent and amount paid are reported apart', () => {
    // Cache reads only: the other 600 tokens may be 12-hour writes, 600 × 25 + 400 × 1 = 15400 at
    // the top (review round 1: the shorter write rate gave 7900, below the API price).
    const usage: Usage = {
      input_tokens: 1000,
      output_tokens: 0,
      input_tokens_details: { cached_tokens: 400 },
    };
    assert.deepEqual(attemptCost(usage, entry('example-openai'), 'subscription'), {
      apiEquivalentUsd: 0.0154,
      apiEquivalentMethod: 'upper',
      amountPaidUsd: null,
      note: null,
    });
    // An entry without a cache group prices every input token at the input rate.
    assert.deepEqual(attemptCost(usage, entry('example-plain'), 'api'), {
      apiEquivalentUsd: 0.001,
      apiEquivalentMethod: 'no-cache',
      amountPaidUsd: null,
      note: null,
    });
  });
});

test('REQ-PRICE-002: writes of unknown tier are priced at the higher write rate', () => {
  const unsplit = (input: number, cached: number, writes: number): Usage => ({
    input_tokens: input,
    output_tokens: 0,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: writes },
  });
  const upper = (usd: number) => ({
    apiEquivalentUsd: usd,
    apiEquivalentMethod: 'upper',
    amountPaidUsd: null,
    note: null,
  });
  // OpenAI: 1000 writes without a split, 1000 × 25 = 25000 micro-USD, not 1000 × 12.5.
  assert.deepEqual(
    attemptCost(unsplit(1000, 0, 1000), entry('example-openai'), 'api'),
    upper(0.025),
  );
  // Anthropic: 1000 writes without a split, 1000 × 8 (1 hour) = 8000, not 1000 × 5 (5 minutes).
  assert.deepEqual(
    attemptCost(unsplit(1000, 0, 1000), entry('example-anthropic'), 'api'),
    upper(0.008),
  );
  // Long context, cache reads only: 100000 × 50 + 200000 × 2 + 1000 × 75 at the long-context
  // rates, with the 12-hour write rate for the unknown rest.
  const long: Usage = {
    input_tokens: 300000,
    output_tokens: 1000,
    input_tokens_details: { cached_tokens: 200000 },
  };
  assert.deepEqual(attemptCost(long, entry('example-openai'), 'subscription'), upper(5.475));
  // Long context with writes of known tier keeps their own long-context rate (review round 2):
  // 300000 × 25 for 30-minute writes, 300000 × 50 for 12-hour writes.
  assert.deepEqual(
    attemptCost(tokens(300000, 0, 0, 300000), entry('example-openai'), 'api'),
    upper(7.5),
  );
  assert.deepEqual(
    attemptCost(tokens(300000, 0, 0, 0, 300000), entry('example-openai'), 'api'),
    upper(15),
  );
  // The same writes without their split may be either tier: 300000 × 50.
  assert.deepEqual(
    attemptCost(unsplit(300000, 0, 300000), entry('example-openai'), 'api'),
    upper(15),
  );
  // Without any cache details: 1000 × 25 for the input at the top.
  const bare: Usage = { input_tokens: 1000, output_tokens: 0 };
  assert.deepEqual(attemptCost(bare, entry('example-openai'), 'api'), upper(0.025));
  // A split without its write count is inconsistent, not priced (review of the pull request).
  const splitOnly: Usage = {
    input_tokens: 1000,
    output_tokens: 0,
    input_tokens_details: {
      cached_tokens: 0,
      cache_write_tokens_details: { ttl_30m_tokens: 2000, ttl_12h_tokens: 0 },
    },
  };
  assert.equal(attemptCost(splitOnly, entry('example-openai'), 'api').note, 'USAGE_INCONSISTENT');
  // No writes at all stay exact without a split: 1000 × 1.
  assert.equal(
    attemptCost(unsplit(1000, 1000, 0), entry('example-openai'), 'api').amountPaidUsd,
    0.001,
  );
});

test('REQ-PRICE-003: inconsistent usage is unknown with or without a cache group', () => {
  const inconsistent = (usage: Usage, model: string) =>
    assert.deepEqual(attemptCost(usage, entry(model), 'api'), {
      apiEquivalentUsd: null,
      apiEquivalentMethod: null,
      amountPaidUsd: null,
      note: 'USAGE_INCONSISTENT',
    });
  for (const model of ['example-plain', 'example-openai', 'example-anthropic']) {
    inconsistent({ input_tokens: -1, output_tokens: 0 }, model);
    inconsistent({ input_tokens: 10, output_tokens: -1 }, model);
    inconsistent(
      { input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } },
      model,
    );
    inconsistent(
      { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 6 } },
      model,
    );
    inconsistent(
      { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: -1 } },
      model,
    );
  }
});

test('REQ-PRICE-003: a model without a catalog entry has unknown cost, never 0', () => {
  const usage = tokens(1000, 100, 0, 0);
  // With the rate: 1000 × 10 + 100 × 50 = 15000 micro-USD.
  assert.equal(
    attemptCost(usage, priceEntry(invented, 'example-openai'), 'api').apiEquivalentUsd,
    0.015,
  );
  for (const billing of ['api', 'subscription'] as const)
    assert.deepEqual(attemptCost(usage, priceEntry(invented, 'example-missing'), billing), {
      apiEquivalentUsd: null,
      apiEquivalentMethod: null,
      amountPaidUsd: null,
      note: 'MODEL_NOT_IN_CATALOG',
    });
  // Missing or inconsistent usage is unknown as well, on either billing.
  assert.deepEqual(attemptCost(null, entry('example-openai'), 'api'), {
    apiEquivalentUsd: null,
    apiEquivalentMethod: null,
    amountPaidUsd: null,
    note: 'USAGE_MISSING',
  });
  assert.deepEqual(
    attemptCost(
      { input_tokens: 10, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } },
      entry('example-openai'),
      'subscription',
    ),
    {
      apiEquivalentUsd: null,
      apiEquivalentMethod: null,
      amountPaidUsd: null,
      note: 'USAGE_INCONSISTENT',
    },
  );
  assert.throws(() => attemptCost(usage, entry('example-openai'), 'free' as 'api'), TypeError);
});

test('REQ-PRICE-002: a catalogued subscription attempt has a known API equivalent and an unknown amount paid (A3-1)', () => {
  // 1000 × 10 + 100 × 50 = 15000 micro-USD, the same API equivalent on either billing.
  const usage = tokens(1000, 100, 0, 0);
  assert.deepEqual(attemptCost(usage, entry('example-openai'), 'subscription'), {
    apiEquivalentUsd: 0.015,
    apiEquivalentMethod: 'exact',
    amountPaidUsd: null,
    note: null,
  });
  // Twin: the same attempt on API billing keeps its exact amount paid.
  assert.deepEqual(attemptCost(usage, entry('example-openai'), 'api'), {
    apiEquivalentUsd: 0.015,
    apiEquivalentMethod: 'exact',
    amountPaidUsd: 0.015,
    note: null,
  });
  // An entry without a cache group: the same pair on the flat rates, 1000 × 1 + 100 × 2 = 1200.
  for (const billing of ['api', 'subscription'] as const)
    assert.deepEqual(attemptCost(usage, entry('example-plain'), billing), {
      apiEquivalentUsd: 0.0012,
      apiEquivalentMethod: 'no-cache',
      amountPaidUsd: null,
      note: null,
    });
  // An unpriced model on a subscription: both amounts unknown, as on the API (A3-4).
  assert.deepEqual(attemptCost(usage, priceEntry(invented, 'example-missing'), 'subscription'), {
    apiEquivalentUsd: null,
    apiEquivalentMethod: null,
    amountPaidUsd: null,
    note: 'MODEL_NOT_IN_CATALOG',
  });
});

test('REQ-PRICE-001: gpt-6-sol, gpt-5.6-terra and gpt-5.6-luna match published short and long rates while orchestrator slugs stay unpriced', () => {
  // Short at 272,000 input: 112k plain, 100k cached, 40k 30m write, 20k 12h write, 10k output.
  // Long at 300,000 input: 140k plain, 100k cached, 40k 30m write, 20k 12h write, 10k output.
  // gpt-6-sol short:     224k + 20k + 100k + 100k + 100k = 544,000 micro-USD ($0.544).
  // gpt-6-sol long:      560k + 40k + 200k + 200k + 150k = 1,150,000 micro-USD ($1.15).
  // gpt-5.6-terra short: 224k + 20k + 100k + 100k + 120k = 564,000 micro-USD ($0.564).
  // gpt-5.6-terra long:  560k + 40k + 200k + 200k + 180k = 1,180,000 micro-USD ($1.18).
  // gpt-5.6-luna short:  22.4k + 2k + 10k + 10k + 12k = 56,400 micro-USD ($0.0564).
  // gpt-5.6-luna long:   56k + 4k + 20k + 20k + 18k = 118,000 micro-USD ($0.118).
  const shortUsage = tokens(272_000, 10_000, 100_000, 40_000, 20_000);
  const longUsage = tokens(300_000, 10_000, 100_000, 40_000, 20_000);
  for (const [model, shortUsd, longUsd, longMinNano, longMaxNano] of [
    ['gpt-6-sol', 0.544, 1.15, 1_050_000_000n, 1_350_000_000n],
    ['gpt-5.6-terra', 0.564, 1.18, 1_080_000_000n, 1_380_000_000n],
    ['gpt-5.6-luna', 0.0564, 0.118, 108_000_000n, 138_000_000n],
  ] as const) {
    const item = priceEntry(bundledCatalog, model);
    assert.equal(item?.provider, 'openai');
    assert.equal(item.source, 'https://developers.openai.com/api/docs/pricing');
    assert.equal(item.retrievedAt, '2026-12-30');
    assert.deepEqual(attemptCost(shortUsage, item, 'api'), {
      apiEquivalentUsd: shortUsd,
      apiEquivalentMethod: 'exact',
      amountPaidUsd: shortUsd,
      note: null,
    });
    assert.deepEqual(attemptCost(longUsage, item, 'api'), {
      apiEquivalentUsd: longUsd,
      apiEquivalentMethod: 'upper',
      amountPaidUsd: null,
      note: null,
    });
    assert.deepEqual(
      valueResponse(bundledCatalog, {
        provider: 'openai',
        model,
        tokens: {
          input: 300_000,
          cachedInput: 100_000,
          cacheWrite: 60_000,
          output: 10_000,
          reasoning: 0,
        },
      }),
      {
        status: 'valued',
        basis: 'response',
        method: 'interval',
        minNano: longMinNano,
        maxNano: longMaxNano,
        tier: 'long_context',
        catalogDate: '2026-12-30',
      },
    );
  }
  for (const orchestrator of ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']) {
    assert.equal(priceEntry(bundledCatalog, orchestrator), null);
    assert.deepEqual(
      valueResponse(bundledCatalog, {
        provider: 'google',
        model: orchestrator,
        tokens: { input: 1000, cachedInput: 0, cacheWrite: 0, output: 100, reasoning: 0 },
      }),
      { status: 'gap', reason: 'model_not_in_catalog' },
    );
  }
});
