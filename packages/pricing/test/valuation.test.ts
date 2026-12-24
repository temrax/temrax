import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attemptCost,
  checkCatalog,
  formatUsd,
  priceEntry,
  sumValuations,
  toNano,
  valueAttempt,
  valueResponse,
  type TokenCounts,
  type Valuation,
} from '../src/index.ts';

// Invented models and rates in USD per million tokens, chosen round for hand calculation. The
// thresholds are small so that a few thousand tokens reach a higher tier.
const source = 'https://example.invalid/prices';
const catalog = checkCatalog({
  schemaVersion: 1,
  models: {
    'invented-open': {
      provider: 'openai',
      inputPerMillion: 2,
      outputPerMillion: 10,
      reasoningPerMillion: 10,
      containerSmallPerSession: 0.03,
      cachedInputPerMillion: 0.2,
      cacheWrite30mPerMillion: 2.5,
      cacheWrite12hPerMillion: 5,
      longContext: {
        thresholdInputTokens: 1000,
        inputPerMillion: 4,
        cachedInputPerMillion: 0.4,
        cacheWrite30mPerMillion: 5,
        cacheWrite12hPerMillion: 10,
        outputPerMillion: 15,
      },
      source,
      retrievedAt: '2026-01-02',
    },
    'invented-claude': {
      provider: 'anthropic',
      inputPerMillion: 3,
      outputPerMillion: 15,
      reasoningPerMillion: 15,
      cachedInputPerMillion: 0.3,
      cacheWrite5mPerMillion: 3.75,
      cacheWrite1hPerMillion: 6,
      source,
      retrievedAt: '2026-01-03',
    },
    'invented-small': {
      provider: 'anthropic',
      inputPerMillion: 1,
      outputPerMillion: 4,
      reasoningPerMillion: 4,
      cachedInputPerMillion: 0.1,
      cacheWrite5mPerMillion: 1.25,
      cacheWrite1hPerMillion: 2,
      promptThreshold: { inputTokens: 1000, inputPerMillion: 2, outputPerMillion: 8 },
      source,
      retrievedAt: '2026-01-04',
    },
    'invented-plain': {
      provider: 'openai',
      inputPerMillion: 1,
      outputPerMillion: 2,
      reasoningPerMillion: 2,
      containerSmallPerSession: 0,
      source,
      retrievedAt: '2026-01-05',
    },
    'invented-thinker': {
      provider: 'openai',
      inputPerMillion: 1,
      outputPerMillion: 4,
      reasoningPerMillion: 8,
      containerSmallPerSession: 0,
      source,
      retrievedAt: '2026-01-06',
    },
    'invented-tiny': {
      provider: 'openai',
      inputPerMillion: 0.0005,
      outputPerMillion: 0.0005,
      reasoningPerMillion: 0.0015,
      containerSmallPerSession: 0,
      source,
      retrievedAt: '2026-01-07',
    },
    'invented-both': {
      provider: 'openai',
      inputPerMillion: 2,
      outputPerMillion: 10,
      reasoningPerMillion: 10,
      containerSmallPerSession: 0,
      cachedInputPerMillion: 0.2,
      cacheWrite30mPerMillion: 2.5,
      cacheWrite12hPerMillion: 5,
      longContext: {
        thresholdInputTokens: 1000,
        inputPerMillion: 4,
        cachedInputPerMillion: 0.4,
        cacheWrite30mPerMillion: 5,
        cacheWrite12hPerMillion: 10,
        outputPerMillion: 15,
      },
      promptThreshold: { inputTokens: 2000, inputPerMillion: 6, outputPerMillion: 20 },
      source,
      retrievedAt: '2026-01-08',
    },
    'invented-thinker-long': {
      provider: 'openai',
      inputPerMillion: 1,
      outputPerMillion: 4,
      reasoningPerMillion: 8,
      containerSmallPerSession: 0,
      cachedInputPerMillion: 0.1,
      cacheWrite30mPerMillion: 1.25,
      cacheWrite12hPerMillion: 2.5,
      longContext: {
        thresholdInputTokens: 1000,
        inputPerMillion: 2,
        cachedInputPerMillion: 0.2,
        cacheWrite30mPerMillion: 2.5,
        cacheWrite12hPerMillion: 5,
        outputPerMillion: 6,
      },
      source,
      retrievedAt: '2026-01-10',
    },
  },
});

const tokens = (counts: Partial<TokenCounts>): TokenCounts => ({
  input: null,
  cachedInput: null,
  cacheWrite: null,
  output: null,
  reasoning: null,
  ...counts,
});
const open = (counts: Partial<TokenCounts>) => ({
  provider: 'openai',
  model: 'invented-open',
  billing: null,
  tokens: tokens(counts),
});
const of = (model: string, provider: string, counts: Partial<TokenCounts>) => ({
  provider,
  model,
  tokens: tokens(counts),
});

function valued(valuation: Valuation) {
  assert.equal(
    valuation.status,
    'valued',
    JSON.stringify(valuation, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)),
  );
  return valuation as Exclude<Valuation, { status: 'gap' }>;
}
function response(valuation: Valuation) {
  const result = valued(valuation);
  assert.equal(result.basis, 'response');
  return result as Extract<Valuation, { basis: 'response' }>;
}
function attempt(valuation: Valuation) {
  const result = valued(valuation);
  assert.equal(result.basis, 'attempt');
  return result as Extract<Valuation, { basis: 'attempt' }>;
}
const gapOf = (valuation: Valuation) => {
  assert.equal(valuation.status, 'gap');
  return (valuation as Extract<Valuation, { status: 'gap' }>).reason;
};

// By hand, rates in USD per million: tokens × rate is micro-USD; × 1,000 is nano-USD.
test('a response with every part known is exact at the standard rates', () => {
  // 600 plain × 2 + 300 cached × 0.2 + 150 output × 10 + 50 reasoning × 10
  // = 1,200 + 60 + 1,500 + 500 = 3,260 micro-USD
  const result = response(
    valueResponse(
      catalog,
      open({ input: 900, cachedInput: 300, cacheWrite: 0, output: 200, reasoning: 50 }),
    ),
  );
  assert.deepEqual(result, {
    status: 'valued',
    basis: 'response',
    method: 'exact',
    minNano: 3_260_000n,
    maxNano: 3_260_000n,
    tier: 'standard',
    catalogDate: '2026-01-02',
  });
});

test('cache writes without their tier give an interval over both write rates', () => {
  // 500 plain × 2 + 300 cached × 0.2 + 100 writes × 2.5 (or × 5) + 150 × 10 + 50 × 10
  // = 1,000 + 60 + 250 (500) + 2,000 = 3,310 to 3,560 micro-USD
  const result = response(
    valueResponse(
      catalog,
      open({ input: 900, cachedInput: 300, cacheWrite: 100, output: 200, reasoning: 50 }),
    ),
  );
  assert.equal(result.method, 'interval');
  assert.equal(result.minNano, 3_310_000n);
  assert.equal(result.maxNano, 3_560_000n);
});

test('a prompt above the long-context threshold takes the long-context rates for the whole response', () => {
  // 1,000 plain × 4 + 500 cached × 0.4 + 100 output × 15 = 4,000 + 200 + 1,500 = 5,700 micro-USD
  const above = response(
    valueResponse(
      catalog,
      open({ input: 1500, cachedInput: 500, cacheWrite: 0, output: 100, reasoning: 0 }),
    ),
  );
  assert.deepEqual(
    [above.method, above.minNano, above.maxNano, above.tier],
    ['exact', 5_700_000n, 5_700_000n, 'long_context'],
  );
  // At the threshold itself: 500 × 2 + 500 × 0.2 + 100 × 10 = 1,000 + 100 + 1,000 = 2,100.
  const at = response(
    valueResponse(
      catalog,
      open({ input: 1000, cachedInput: 500, cacheWrite: 0, output: 100, reasoning: 0 }),
    ),
  );
  assert.deepEqual([at.minNano, at.tier], [2_100_000n, 'standard']);
});

test('an Anthropic response maps 5-minute and 1-hour writes onto the write interval', () => {
  // 2,000 plain × 3 + 6,000 cached × 0.3 + 2,000 writes × 3.75 (or × 6) + 1,000 output × 15
  // = 6,000 + 1,800 + 7,500 (12,000) + 15,000 = 30,300 to 34,800 micro-USD
  const result = response(
    valueResponse(
      catalog,
      of('invented-claude', 'anthropic', {
        input: 10_000,
        cachedInput: 6_000,
        cacheWrite: 2_000,
        output: 1_000,
      }),
    ),
  );
  assert.deepEqual(
    [result.method, result.minNano, result.maxNano, result.tier, result.catalogDate],
    ['interval', 30_300_000n, 34_800_000n, 'standard', '2026-01-03'],
  );
});

test('cache writes whose lifetime the source names are exact, a split that does not add up is a gap', () => {
  const writes = (fiveMinutes: number, oneHour: number) =>
    valueResponse(catalog, {
      ...of('invented-claude', 'anthropic', {
        input: 10_000,
        cachedInput: 6_000,
        cacheWrite: 2_000,
        output: 1_000,
      }),
      cacheWriteTiers: { fiveMinutes, oneHour },
    });
  // 6,000 + 1,800 + 500 × 3.75 + 1,500 × 6 + 15,000 = 33,675 micro-USD
  const result = response(writes(500, 1_500));
  assert.deepEqual(
    [result.method, result.minNano, result.maxNano],
    ['exact', 33_675_000n, 33_675_000n],
  );
  // All of them for one hour is the upper end of the interval that stands without the split.
  assert.equal(response(writes(0, 2_000)).maxNano, 34_800_000n);
  assert.deepEqual(writes(500, 1_499), { status: 'gap', reason: 'invalid_usage' });
  // Another provider's rates know no such lifetimes, so its interval stays.
  const other = open({ input: 900, cachedInput: 300, cacheWrite: 100, output: 200, reasoning: 50 });
  const split = { cacheWriteTiers: { fiveMinutes: 100, oneHour: 0 } };
  assert.deepEqual(valueResponse(catalog, { ...other, ...split }), valueResponse(catalog, other));
});

test('a prompt above the prompt threshold takes its rates and needs rates for every part it holds', () => {
  // 1,200 input × 2 + 100 output × 8 = 2,400 + 800 = 3,200 micro-USD
  const result = response(
    valueResponse(
      catalog,
      of('invented-small', 'anthropic', {
        input: 1200,
        cachedInput: 0,
        cacheWrite: 0,
        output: 100,
      }),
    ),
  );
  assert.deepEqual(
    [result.method, result.minNano, result.tier],
    ['exact', 3_200_000n, 'prompt_threshold'],
  );
  // The catalog states no cache rates above the threshold: cache reads there are a gap, not zero.
  for (const counts of [
    { input: 1200, cachedInput: 100, cacheWrite: 0, output: 100 },
    { input: 1200, cachedInput: 0, cacheWrite: 100, output: 100 },
    { input: 1200, output: 100 },
  ])
    assert.equal(
      gapOf(valueResponse(catalog, of('invented-small', 'anthropic', counts))),
      'missing_rate',
    );
  // Below it the standard rates hold: 700 × 1 + 200 × 0.1 + 100 × 1.25 (or × 2) + 100 × 4.
  const below = response(
    valueResponse(
      catalog,
      of('invented-small', 'anthropic', {
        input: 1000,
        cachedInput: 200,
        cacheWrite: 100,
        output: 100,
      }),
    ),
  );
  assert.deepEqual(
    [below.minNano, below.maxNano, below.tier],
    [1_245_000n, 1_320_000n, 'standard'],
  );
});

test('two tiers reached at once are a gap', () => {
  const both = (input: number) =>
    valueResponse(
      catalog,
      of('invented-both', 'openai', {
        input,
        cachedInput: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0,
      }),
    );
  assert.equal(gapOf(both(2500)), 'missing_rate');
  assert.equal(response(both(1500)).tier, 'long_context');
});

test('a higher tier prices reasoning only where the entry prices reasoning like output', () => {
  const long = (reasoning: number | null) =>
    valueResponse(
      catalog,
      of('invented-thinker-long', 'openai', {
        input: 1500,
        cachedInput: 0,
        cacheWrite: 0,
        output: 100,
        reasoning,
      }),
    );
  // The catalog states no long-context reasoning rate for an entry whose reasoning rate differs.
  assert.equal(gapOf(long(10)), 'missing_rate');
  assert.equal(gapOf(long(null)), 'missing_rate');
  // Without reasoning tokens: 1,500 × 2 + 100 × 6 = 3,600 micro-USD.
  assert.deepEqual(
    [response(long(0)).minNano, response(long(0)).tier],
    [3_600_000n, 'long_context'],
  );
});

test('a tier threshold that is no count leaves the tier unknown', () => {
  // Built by hand past the catalog reader, which would refuse it: the valuation checks it again.
  const entry = catalog.models['invented-open']!;
  const broken = {
    schemaVersion: 1 as const,
    models: {
      'invented-open': {
        ...entry,
        longContext: {
          ...(entry as { longContext: object }).longContext,
          thresholdInputTokens: 1.5,
        },
      },
    },
  } as unknown as typeof catalog;
  const usage = open({ input: 10, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: 0 });
  assert.equal(gapOf(valueResponse(broken, usage)), 'missing_rate');
  assert.equal(gapOf(valueAttempt(broken, { usage, recordedUsd: null })), 'missing_rate');
  assert.equal(gapOf(valueAttempt(broken, { usage, recordedUsd: 0.000001 })), 'missing_rate');
});

test('rates are compared only after they are read as valid numbers', () => {
  // Built by hand past the catalog reader: equal output and reasoning rates of the wrong type must
  // not let a higher tier price reasoning at its output rate.
  const entry = catalog.models['invented-open']!;
  const broken = {
    schemaVersion: 1 as const,
    models: {
      'invented-open': { ...entry, outputPerMillion: '10', reasoningPerMillion: '10' },
    },
  } as unknown as typeof catalog;
  const long = open({ input: 1500, cachedInput: 0, cacheWrite: 0, output: 100, reasoning: 10 });
  assert.equal(gapOf(valueResponse(broken, long)), 'missing_rate');
  // The same usage with the valid catalog: 1,500 × 4 + 90 × 15 + 10 × 15 = 7,500 micro-USD.
  assert.equal(response(valueResponse(catalog, long)).minNano, 7_500_000n);
  const standard = open({ input: 100, cachedInput: 0, cacheWrite: 0, output: 10, reasoning: 0 });
  assert.equal(gapOf(valueResponse(broken, standard)), 'missing_rate');
});

test('unreported parts widen the interval to every rate their tokens may take', () => {
  // Writes unreported: the 600 tokens that are not cache reads may be plain (2) or writes (2.5, 5):
  // 300 × 0.2 + 600 × 2 (or × 5) + 200 × 10 = 60 + 1,200 (3,000) + 2,000 = 3,260 to 5,060.
  const noWrites = response(
    valueResponse(catalog, open({ input: 900, cachedInput: 300, output: 200, reasoning: 50 })),
  );
  assert.deepEqual([noWrites.minNano, noWrites.maxNano], [3_260_000n, 5_060_000n]);
  // Reads unreported: the 800 tokens that are not writes may be plain (2) or reads (0.2):
  // 100 × 2.5 (or × 5) + 800 × 0.2 (or × 2) + 2,000 = 250 + 160 + 2,000 = 2,410 to 4,100.
  const noReads = response(
    valueResponse(catalog, open({ input: 900, cacheWrite: 100, output: 200, reasoning: 50 })),
  );
  assert.deepEqual([noReads.minNano, noReads.maxNano], [2_410_000n, 4_100_000n]);
  // Neither: 900 × 0.2 (or × 5) + 2,000 = 180 + 2,000 = 2,180 to 6,500.
  const neither = response(valueResponse(catalog, open({ input: 900, output: 200 })));
  assert.deepEqual(
    [neither.method, neither.minNano, neither.maxNano],
    ['interval', 2_180_000n, 6_500_000n],
  );
});

test('reasoning priced apart from output: known exactly, unreported as an interval', () => {
  // 100 × 1 + 30 output × 4 + 20 reasoning × 8 = 100 + 120 + 160 = 380 micro-USD
  const known = response(
    valueResponse(
      catalog,
      of('invented-thinker', 'openai', {
        input: 100,
        cachedInput: 0,
        cacheWrite: 0,
        output: 50,
        reasoning: 20,
      }),
    ),
  );
  assert.deepEqual([known.method, known.minNano], ['exact', 380_000n]);
  // 100 × 1 + 50 × 4 (or × 8) = 300 to 500 micro-USD
  const open50 = response(
    valueResponse(
      catalog,
      of('invented-thinker', 'openai', { input: 100, cachedInput: 0, cacheWrite: 0, output: 50 }),
    ),
  );
  assert.deepEqual(
    [open50.method, open50.minNano, open50.maxNano],
    ['interval', 300_000n, 500_000n],
  );
});

test('an entry without cache rates prices a response only when no token may be cached or written', () => {
  // 100 × 1 + 10 × 2 = 120 micro-USD
  assert.equal(
    response(
      valueResponse(
        catalog,
        of('invented-plain', 'openai', { input: 100, cachedInput: 0, cacheWrite: 0, output: 10 }),
      ),
    ).minNano,
    120_000n,
  );
  for (const counts of [
    { input: 100, cachedInput: 10, cacheWrite: 0, output: 10 },
    { input: 100, cachedInput: 0, cacheWrite: 10, output: 10 },
    { input: 100, output: 10 },
  ])
    assert.equal(
      gapOf(valueResponse(catalog, of('invented-plain', 'openai', counts))),
      'missing_rate',
    );
});

test('rounding happens once per valuation: half up when exact, outward for an interval', () => {
  // 0.0005 USD per million is 0.5 nano-USD per token.
  const exact = (input: number) =>
    response(
      valueResponse(
        catalog,
        of('invented-tiny', 'openai', {
          input,
          cachedInput: 0,
          cacheWrite: 0,
          output: 0,
          reasoning: 0,
        }),
      ),
    );
  assert.equal(exact(1).minNano, 1n);
  assert.equal(exact(2).minNano, 1n);
  assert.equal(exact(3).minNano, 2n);
  // One output token of unreported kind costs 0.5 or 1.5 nano-USD.
  const interval = response(
    valueResponse(
      catalog,
      of('invented-tiny', 'openai', { input: 0, cachedInput: 0, cacheWrite: 0, output: 1 }),
    ),
  );
  assert.deepEqual([interval.method, interval.minNano, interval.maxNano], ['interval', 0n, 2n]);
});

test('an unknown model, a foreign provider and missing usage are gaps, never zero', () => {
  assert.equal(
    gapOf(valueResponse(catalog, { ...open({ input: 1, output: 1 }), model: 'invented-none' })),
    'model_not_in_catalog',
  );
  assert.equal(
    gapOf(valueResponse(catalog, { ...open({ input: 1, output: 1 }), model: '__proto__' })),
    'model_not_in_catalog',
  );
  assert.equal(
    gapOf(valueResponse(catalog, { ...open({ input: 1, output: 1 }), provider: 'anthropic' })),
    'provider_mismatch',
  );
  assert.equal(gapOf(valueResponse(catalog, open({ output: 10 }))), 'missing_usage');
  assert.equal(gapOf(valueResponse(catalog, open({ input: 10 }))), 'missing_usage');
  assert.equal(gapOf(valueResponse(catalog, open({}))), 'missing_usage');
});

test('every read value is judged by its exact type, never coerced', () => {
  const base = { input: 900, cachedInput: 300, cacheWrite: 0, output: 200, reasoning: 50 };
  for (const [name, value] of [
    ['input', '900'],
    ['input', 900.5],
    ['input', -1],
    ['cachedInput', -1],
    ['cacheWrite', -1],
    ['reasoning', -1],
    ['input', Number.MAX_SAFE_INTEGER + 1],
    ['input', Number.NaN],
    ['cachedInput', true],
    ['cacheWrite', [0]],
    ['output', { valueOf: () => 200 }],
    ['reasoning', undefined],
  ] as const)
    assert.equal(
      gapOf(
        valueResponse(catalog, {
          provider: 'openai',
          model: 'invented-open',
          tokens: { ...base, [name]: value },
        }),
      ),
      'invalid_usage',
      `${name}: ${typeof value}`,
    );
  const counts = tokens(base);
  for (const usage of [
    null,
    'usage',
    [],
    { provider: ['openai'], model: 'invented-open', tokens: counts },
    { provider: 'openai', model: { toString: () => 'invented-open' }, tokens: counts },
    { provider: 'openai', model: 'invented-open', tokens: { ...counts, extra: 0 } },
    { provider: 'openai', model: 'invented-open', tokens: { input: 900, output: 200 } },
    { provider: 'openai', model: 'invented-open', tokens: [900, 300, 0, 200, 50] },
  ])
    assert.equal(gapOf(valueResponse(catalog, usage)), 'invalid_usage', JSON.stringify(usage));
  // Parts beyond their totals.
  for (const parts of [
    { input: 10, cachedInput: 11, output: 1 },
    { input: 10, cacheWrite: 11, output: 1 },
    { input: 10, cachedInput: 6, cacheWrite: 5, output: 1 },
    { input: 10, output: 1, reasoning: 2 },
  ])
    assert.equal(
      gapOf(valueResponse(catalog, open(parts))),
      'invalid_usage',
      JSON.stringify(parts),
    );
});

test('a rate that is not exact at nano precision is no rate', () => {
  assert.equal(toNano(2.5), 2_500_000_000n);
  assert.equal(toNano(0.1), 100_000_000n);
  assert.equal(toNano(0.000000001), 1n);
  assert.equal(toNano(0), 0n);
  // The largest value below the bound keeps all fifteen digits.
  assert.equal(toNano(999_999.999999999), 999_999_999_999_999n);
  for (const value of [
    0.0000000001,
    0.1234567891,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '2.5',
    null,
    // At and above one million a double no longer holds nine decimals: 100,000,000.1 would read
    // back as 100,000,000.099999994.
    1_000_000,
    100_000_000.1,
  ])
    assert.equal(toNano(value), null, String(value));
  const fine = checkCatalog({
    schemaVersion: 1,
    models: {
      'invented-fine': {
        provider: 'openai',
        inputPerMillion: 0.0000000001,
        outputPerMillion: 1,
        reasoningPerMillion: 1,
        containerSmallPerSession: 0,
        source,
        retrievedAt: '2026-01-09',
      },
    },
  });
  const usage = of('invented-fine', 'openai', {
    input: 10,
    cachedInput: 0,
    cacheWrite: 0,
    output: 1,
    reasoning: 0,
  });
  assert.equal(gapOf(valueResponse(fine, usage)), 'missing_rate');
  // No input token: the imprecise rate is not needed.
  assert.equal(
    response(valueResponse(fine, { ...usage, tokens: { ...usage.tokens, input: 0 } })).minNano,
    1_000n,
  );
});

test('an attempt takes the recorded amount as an upper bound and names a possible long-context overstatement', () => {
  // The bounds of these usages, by hand: 13,500 micro-USD above the threshold, 6,000 at it (see
  // the next case). A recorded 0.005 USD is rounded to whole micro-USD, so the real amount is at
  // most 5,000.5 micro-USD.
  const summed = (input: number) => ({
    usage: open({ input, output: 100 }),
    recordedUsd: 0.005,
  });
  assert.deepEqual(valueAttempt(catalog, summed(1200)), {
    status: 'valued',
    basis: 'attempt',
    method: 'upper',
    maxNano: 5_000_500n,
    source: 'recorded',
    longContext: 'possible',
  });
  assert.equal(attempt(valueAttempt(catalog, summed(1000))).longContext, 'excluded');
  const usage = open({ input: 1200, output: 100 });
  assert.equal(attempt(valueAttempt(catalog, { usage, recordedUsd: 0 })).maxNano, 500n);
  // Never above the usage's own bound.
  assert.equal(attempt(valueAttempt(catalog, { usage, recordedUsd: 0.0135 })).maxNano, 13_500_000n);
});

test('a recorded amount narrows nothing where the router prices reasoning below its rate', () => {
  // The router prices output, reasoning included, at the output rate (4) of invented-thinker-long,
  // whose reasoning rate is 8: 100 plain × 1 + 100 output × 4 = 500 micro-USD recorded, while the
  // response really costs 100 × 1 + 100 reasoning × 8 = 900 micro-USD.
  const entry = priceEntry(catalog, 'invented-thinker-long')!;
  const recorded = attemptCost(
    {
      input_tokens: 100,
      output_tokens: 100,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 100 },
    },
    entry,
    'api',
  ).apiEquivalentUsd;
  assert.equal(recorded, 0.0005);
  const real = response(
    valueResponse(
      catalog,
      of('invented-thinker-long', 'openai', {
        input: 100,
        cachedInput: 0,
        cacheWrite: 0,
        output: 100,
        reasoning: 100,
      }),
    ),
  );
  assert.equal(real.maxNano, 900_000n);
  // The result keeps only the totals; the usage's bound stands: 100 × 2.5 (the highest input rate,
  // a 12-hour write) + 100 × 8 = 1,050 micro-USD.
  const summed = of('invented-thinker-long', 'openai', { input: 100, output: 100 });
  assert.deepEqual(valueAttempt(catalog, { usage: summed, recordedUsd: recorded }), {
    status: 'valued',
    basis: 'attempt',
    method: 'upper',
    maxNano: 1_050_000n,
    source: 'usage',
    longContext: 'excluded',
  });
});

test('an attempt bound never falls below the per-response valuation of its responses', () => {
  // Drawn responses of one attempt, summed as the router records them, with the amount the
  // router's own `attemptCost` records for the sum: the attempt's bound must hold the sum of the
  // responses' upper bounds, whichever entry, tier and kinds they had.
  let seed = 20_260_101;
  const draw = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  const models: readonly [string, string][] = [
    ['invented-open', 'openai'],
    ['invented-claude', 'anthropic'],
    ['invented-thinker-long', 'openai'],
    ['invented-small', 'anthropic'],
  ];
  let compared = 0;
  for (let round = 0; round < 600; round++) {
    const [model, provider] = models[draw(models.length)]!;
    const responses = Array.from({ length: 1 + draw(4) }, () => {
      const input = draw(1400);
      const cachedInput = draw(input + 1);
      const cacheWrite = draw(input - cachedInput + 1);
      const output = draw(300);
      return { input, cachedInput, cacheWrite, output, reasoning: draw(output + 1) };
    });
    const valuations = responses.map((counts) =>
      valueResponse(catalog, of(model, provider, counts)),
    );
    if (valuations.some((valuation) => valuation.status === 'gap')) continue;
    const real = valuations.reduce(
      (sum, valuation) => sum + (valuation as Extract<Valuation, { basis: 'response' }>).maxNano,
      0n,
    );
    const total = (name: keyof TokenCounts) =>
      responses.reduce((sum, counts) => sum + counts[name]!, 0);
    const recordedUsd = attemptCost(
      {
        input_tokens: total('input'),
        output_tokens: total('output'),
        input_tokens_details: {
          cached_tokens: total('cachedInput'),
          cache_write_tokens: total('cacheWrite'),
        },
        output_tokens_details: { reasoning_tokens: total('reasoning') },
      },
      priceEntry(catalog, model)!,
      'api',
    ).apiEquivalentUsd;
    const bound = valueAttempt(catalog, {
      usage: of(model, provider, { input: total('input'), output: total('output') }),
      recordedUsd,
    });
    if (bound.status === 'gap') continue;
    compared += 1;
    assert.ok(
      bound.maxNano !== null && bound.maxNano >= real,
      `${model}: ${bound.maxNano} < ${real}`,
    );
  }
  assert.ok(compared > 300, `only ${compared} comparisons`);
});

test('a recorded amount rounded down to zero still bounds the real amount', () => {
  // One cached input token costs 0.2 micro-USD; a router rounding to whole micro-USD records 0.
  const cached = open({ input: 1, cachedInput: 1, cacheWrite: 0, output: 0, reasoning: 0 });
  assert.equal(response(valueResponse(catalog, cached)).maxNano, 200n);
  // The bound is the recorded 0 plus half a micro-USD, capped by the usage's own bound of 200.
  assert.equal(attempt(valueAttempt(catalog, { usage: cached, recordedUsd: 0 })).maxNano, 200n);
  const plain = open({ input: 1, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 });
  // One plain input token costs 2 micro-USD; recorded 0.000002 USD.
  assert.equal(
    attempt(valueAttempt(catalog, { usage: plain, recordedUsd: 0.000002 })).maxNano,
    2_000n,
  );
});

test('a recorded amount needs a readable usage and stays within its bound', () => {
  const usage = open({ input: 1200, output: 100 });
  // A recorded amount never replaces the checks a usage needs: no usage, an unknown model, a
  // foreign provider and missing counts stay gaps whatever the result recorded.
  assert.equal(gapOf(valueAttempt(catalog, { usage: null, recordedUsd: 0 })), 'missing_usage');
  assert.equal(gapOf(valueAttempt(catalog, { usage: null, recordedUsd: 0.5 })), 'missing_usage');
  assert.equal(
    gapOf(
      valueAttempt(catalog, { usage: { ...usage, model: 'invented-none' }, recordedUsd: 0.001 }),
    ),
    'model_not_in_catalog',
  );
  assert.equal(
    gapOf(
      valueAttempt(catalog, { usage: { ...usage, provider: 'anthropic' }, recordedUsd: 0.001 }),
    ),
    'provider_mismatch',
  );
  assert.equal(
    gapOf(valueAttempt(catalog, { usage: open({ output: 1 }), recordedUsd: 0.001 })),
    'missing_usage',
  );
  // The router may round its own bound up by less than one micro-USD; more than that above the
  // usage's bound of 13,500 micro-USD the record contradicts its usage.
  assert.equal(
    attempt(valueAttempt(catalog, { usage, recordedUsd: 0.013501 })).maxNano,
    13_500_000n,
  );
  assert.equal(gapOf(valueAttempt(catalog, { usage, recordedUsd: 0.013502 })), 'invalid_amount');
  for (const recordedUsd of [-0.1, Number.NaN, '0.005', 0.1234567891, true, {}, undefined])
    assert.equal(
      gapOf(valueAttempt(catalog, { usage, recordedUsd })),
      'invalid_amount',
      String(recordedUsd),
    );
});

test('an attempt whose sum passed two tiers is a gap, recorded or not', () => {
  const usage = of('invented-both', 'openai', {
    input: 2500,
    cachedInput: 0,
    cacheWrite: 0,
    output: 10,
    reasoning: 0,
  });
  assert.equal(gapOf(valueAttempt(catalog, { usage, recordedUsd: null })), 'missing_rate');
  assert.equal(gapOf(valueAttempt(catalog, { usage, recordedUsd: 0.001 })), 'missing_rate');
  // One tier passed: 1,500 × 4 + 10 × 15 = 6,150 micro-USD.
  assert.equal(
    attempt(
      valueAttempt(catalog, {
        usage: { ...usage, tokens: { ...usage.tokens, input: 1500 } },
        recordedUsd: null,
      }),
    ).maxNano,
    6_150_000n,
  );
});

test('an attempt without a recorded amount is bounded by every rate and tier its tokens may take', () => {
  // Summed input 1,200 passed the threshold: every input token at the highest of the standard and
  // long-context rates (10, the long 12-hour write), every output token at 15:
  // 1,200 × 10 + 100 × 15 = 12,000 + 1,500 = 13,500 micro-USD.
  assert.deepEqual(
    valueAttempt(catalog, { usage: open({ input: 1200, output: 100 }), recordedUsd: null }),
    {
      status: 'valued',
      basis: 'attempt',
      method: 'upper',
      maxNano: 13_500_000n,
      source: 'usage',
      longContext: 'possible',
    },
  );
  // Below it the standard rates only: 800 × 5 + 100 × 10 = 5,000 micro-USD.
  const below = attempt(
    valueAttempt(catalog, { usage: open({ input: 800, output: 100 }), recordedUsd: null }),
  );
  assert.deepEqual([below.maxNano, below.longContext], [5_000_000n, 'excluded']);
  // Known parts narrow the bound: 300 cached × 0.4 + 900 plain × 4 + 100 × 15 = 120 + 3,600 + 1,500.
  const parts = attempt(
    valueAttempt(catalog, {
      usage: open({ input: 1200, cachedInput: 300, cacheWrite: 0, output: 100, reasoning: 0 }),
      recordedUsd: null,
    }),
  );
  assert.equal(parts.maxNano, 5_220_000n);
  // The bound rounds up: one input token at 0.0005 per million is 0.5 nano-USD.
  const tiny = of('invented-tiny', 'openai', {
    input: 1,
    cachedInput: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  });
  assert.equal(attempt(valueAttempt(catalog, { usage: tiny, recordedUsd: null })).maxNano, 1n);
  assert.equal(gapOf(valueAttempt(catalog, { usage: null, recordedUsd: null })), 'missing_usage');
  assert.equal(
    gapOf(valueAttempt(catalog, { usage: open({ output: 1 }), recordedUsd: null })),
    'missing_usage',
  );
  // Above the prompt threshold the cache rates are unknown and the summed input may hold reads.
  assert.equal(
    gapOf(
      valueAttempt(catalog, {
        usage: of('invented-small', 'anthropic', { input: 1200, output: 1 }),
        recordedUsd: null,
      }),
    ),
    'missing_rate',
  );
});

test('a sum keeps gaps beside the amount and never counts them as zero', () => {
  const exact = valueResponse(
    catalog,
    open({ input: 900, cachedInput: 300, cacheWrite: 0, output: 200, reasoning: 50 }),
  );
  const interval = valueResponse(
    catalog,
    open({ input: 900, cachedInput: 300, cacheWrite: 100, output: 200, reasoning: 50 }),
  );
  const missing = valueResponse(catalog, open({ output: 1 }));
  const unknown = valueResponse(catalog, {
    ...open({ input: 1, output: 1 }),
    model: 'invented-none',
  });
  const total = sumValuations([exact, interval, missing, unknown]);
  assert.deepEqual(total, {
    valued: 2,
    gaps: {
      model_not_in_catalog: 1,
      provider_mismatch: 0,
      missing_usage: 1,
      invalid_usage: 0,
      missing_rate: 0,
      invalid_amount: 0,
    },
    method: 'interval',
    minNano: 6_570_000n,
    maxNano: 6_820_000n,
    longContextPossible: 0,
  });
  const withAttempt = sumValuations([
    exact,
    valueAttempt(catalog, { usage: open({ input: 1200, output: 100 }), recordedUsd: 0.005 }),
  ]);
  assert.deepEqual(
    [withAttempt.method, withAttempt.minNano, withAttempt.maxNano, withAttempt.longContextPossible],
    ['upper', null, 8_260_500n, 1],
  );
  assert.deepEqual(
    [sumValuations([exact, exact]).method, sumValuations([exact, exact]).minNano],
    ['exact', 6_520_000n],
  );
  const nothing = sumValuations([missing]);
  assert.deepEqual(
    [nothing.valued, nothing.method, nothing.minNano, nothing.maxNano],
    [0, null, null, null],
  );
  assert.deepEqual([sumValuations([]).maxNano, sumValuations([]).method], [null, null]);
});

test('a sum reads each valuation by its exact shape and refuses any other', () => {
  const exact = valueResponse(
    catalog,
    open({ input: 900, cachedInput: 300, cacheWrite: 0, output: 200, reasoning: 50 }),
  ) as Extract<Valuation, { basis: 'response' }>;
  const upper = valueAttempt(catalog, {
    usage: open({ input: 1200, output: 100 }),
    recordedUsd: 0.005,
  }) as Extract<Valuation, { basis: 'attempt' }>;
  for (const broken of [
    { ...exact, maxNano: '5' },
    { ...exact, minNano: -1n, maxNano: -1n },
    { ...exact, minNano: 2n, maxNano: 1n, method: 'interval' },
    { ...exact, maxNano: exact.maxNano + 1n },
    { ...exact, method: 'upper' },
    { ...exact, basis: 'turn' },
    { ...exact, status: 'priced' },
    { ...upper, maxNano: 5 },
    { ...upper, longContext: 'not-assessed' },
    { ...upper, source: 'guess' },
    { status: 'gap', reason: 'unknown_reason' },
    { status: 'gap', reason: 'toString' },
    { status: 'gap' },
    null,
    'gap',
  ])
    assert.throws(
      () => sumValuations([exact, broken as unknown as Valuation]),
      TypeError,
      JSON.stringify(broken, (_, value) => (typeof value === 'bigint' ? `${value}n` : value)),
    );
  assert.throws(() => sumValuations('[]' as unknown as Valuation[]), TypeError);
});

test('a catalog entry of another shape states no rate', () => {
  // Built by hand past the catalog reader, which would refuse each of them.
  const entry = catalog.models['invented-open']!;
  const usage = open({ input: 10, cachedInput: 0, cacheWrite: 0, output: 1, reasoning: 0 });
  for (const changed of [
    { longContext: null },
    { longContext: 'long' },
    { promptThreshold: null },
    { retrievedAt: 20260102 },
    { provider: 'other' },
  ]) {
    const broken = {
      schemaVersion: 1 as const,
      models: { 'invented-open': { ...entry, ...changed } },
    } as unknown as typeof catalog;
    assert.equal(gapOf(valueResponse(broken, usage)), 'missing_rate', JSON.stringify(changed));
    assert.equal(
      gapOf(valueAttempt(broken, { usage, recordedUsd: null })),
      'missing_rate',
      JSON.stringify(changed),
    );
  }
  // An Anthropic entry never carries long-context rates.
  const claude = catalog.models['invented-claude']!;
  const anthropic = {
    schemaVersion: 1 as const,
    models: {
      'invented-claude': { ...claude, longContext: (entry as { longContext: object }).longContext },
    },
  } as unknown as typeof catalog;
  assert.equal(
    gapOf(
      valueResponse(
        anthropic,
        of('invented-claude', 'anthropic', { input: 1, cachedInput: 0, cacheWrite: 0, output: 1 }),
      ),
    ),
    'missing_rate',
  );
});

test('amounts are written as USD with nine decimal places', () => {
  assert.equal(formatUsd(834_730_000n), '0.834730000');
  assert.equal(formatUsd(0n), '0.000000000');
  assert.equal(formatUsd(12_345_678_901n), '12.345678901');
  assert.throws(() => formatUsd(-1n), TypeError);
});
