import assert from 'node:assert/strict';
import test from 'node:test';
import { costEstimate, turnCost, type CostRates, type Estimate, type Usage } from '../src/index.ts';

// Invented rates in USD per million tokens, round for hand calculation.
const fullPrices: CostRates = {
  inputPerMillion: 10,
  outputPerMillion: 50,
  reasoningPerMillion: 50,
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
};
const oldPrices: CostRates = { inputPerMillion: 10, outputPerMillion: 50, reasoningPerMillion: 50 };

type Details = NonNullable<Usage['input_tokens_details']>;
const usage = (I: number, O: number, details?: Details, reasoning = 0): Usage => ({
  input_tokens: I,
  ...(details === undefined ? {} : { input_tokens_details: details }),
  output_tokens: O,
  output_tokens_details: { reasoning_tokens: reasoning },
});

function estimateOf(value: Usage, scope?: 'turn' | 'day'): Estimate {
  const { estimate, note } = costEstimate(value, fullPrices, scope ? { scope } : undefined);
  assert.equal(note, null);
  return estimate!;
}

test('cost estimate categories', async (t) => {
  const exact = (estimate: Estimate, usd: number) => {
    assert.equal(estimate.method, 'exact');
    assert.equal(estimate.exactUsd, usd);
    assert.equal(estimate.minUsd, usd);
    assert.equal(estimate.maxUsd, usd);
    assert.equal(estimate.longContext, 'excluded');
  };
  await t.test('(a) normal input only: 0.01', () => {
    exact(estimateOf(usage(1000, 0, { cached_tokens: 0, cache_write_tokens: 0 })), 0.01);
  });
  await t.test('(b) cache reads: 0.001, uncached equivalent 0.01', () => {
    const estimate = estimateOf(usage(1000, 0, { cached_tokens: 1000, cache_write_tokens: 0 }));
    exact(estimate, 0.001);
    assert.equal(estimate.uncachedEquivalentUsd, 0.01);
  });
  await t.test('(c) 30-minute writes without split: 0.0125', () => {
    exact(estimateOf(usage(1000, 0, { cached_tokens: 0, cache_write_tokens: 1000 })), 0.0125);
  });
  await t.test('(d) 12-hour writes: 0.025', () => {
    const details = {
      cached_tokens: 0,
      cache_write_tokens: 1000,
      cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 1000 },
    };
    exact(estimateOf(usage(1000, 0, details)), 0.025);
  });
  await t.test('(e) mixed: 0.089', () => {
    const details = {
      cached_tokens: 4000,
      cache_write_tokens: 3000,
      cache_write_tokens_details: { ttl_30m_tokens: 2000, ttl_12h_tokens: 1000 },
    };
    exact(estimateOf(usage(10000, 100, details)), 0.089);
  });
});

// Invented usage. Each expectation is computed by hand in micro-USD (tokens × rate per million).
test('cost estimate worked examples', async (t) => {
  await t.test('(a) complete usage with scope day: exact, a half micro-USD rounds up', () => {
    const details = {
      cached_tokens: 250001,
      cache_write_tokens: 100001,
      cache_write_tokens_details: { ttl_30m_tokens: 100001, ttl_12h_tokens: 0 },
    };
    // 50001 × 10 + 250001 × 1 + 100001 × 12.5 + 10001 × 50 = 2500073.5; uncached:
    // 400003 × 10 + 10001 × 50 = 4500080.
    assert.deepEqual(estimateOf(usage(400003, 10001, details), 'day'), {
      method: 'exact',
      uncachedEquivalentUsd: 4.50008,
      minUsd: 2.500074,
      maxUsd: 2.500074,
      exactUsd: 2.500074,
      longContext: 'not-assessed',
    });
  });
  await t.test('(b) cache reads only, scope day: interval 2.250071 to 2.625076', () => {
    // 150002 × 10 + 250001 × 1 + 10001 × 50 = 2250071; with the write rate for the rest:
    // 150002 × 12.5 + 250001 + 500050 = 2625076.
    const estimate = estimateOf(usage(400003, 10001, { cached_tokens: 250001 }), 'day');
    assert.equal(estimate.method, 'interval');
    assert.equal(estimate.minUsd, 2.250071);
    assert.equal(estimate.maxUsd, 2.625076);
    assert.equal(estimate.exactUsd, null);
    assert.ok(estimate.minUsd <= 2.500074 && 2.500074 <= estimate.maxUsd);
  });
  await t.test('(c) reasoning tokens: interval 0.83 to 0.98, uncached 2.45', () => {
    // 60000 × 10 + 180000 × 1 + 1000 × 50 = 830000; 60000 × 12.5 + 180000 + 50000 = 980000;
    // uncached 240000 × 10 + 700 × 50 + 300 × 50 = 2450000.
    assert.deepEqual(estimateOf(usage(240000, 1000, { cached_tokens: 180000 }, 300)), {
      method: 'interval',
      uncachedEquivalentUsd: 2.45,
      minUsd: 0.83,
      maxUsd: 0.98,
      exactUsd: null,
      longContext: 'excluded',
    });
  });
  await t.test('(d) no cache reads: the top lies above the uncached equivalent', () => {
    // 8000 × 10 + 11000 × 50 = 630000; 8000 × 12.5 + 550000 = 650000.
    const estimate = estimateOf(usage(8000, 11000, { cached_tokens: 0 }, 40));
    assert.equal(estimate.method, 'interval');
    assert.equal(estimate.minUsd, 0.63);
    assert.equal(estimate.maxUsd, 0.65);
    assert.equal(estimate.uncachedEquivalentUsd, 0.63);
    assert.ok(estimate.maxUsd > estimate.uncachedEquivalentUsd);
  });
  await t.test('(e) without input_tokens_details: interval-wide 0.558 to 0.65', () => {
    // 8000 × 1 + 550000 = 558000; 8000 × 12.5 + 550000 = 650000.
    const estimate = estimateOf(usage(8000, 11000, undefined, 40));
    assert.equal(estimate.method, 'interval-wide');
    assert.equal(estimate.minUsd, 0.558);
    assert.equal(estimate.maxUsd, 0.65);
    assert.equal(estimate.exactUsd, null);
  });
  await t.test('(f) upward rounds a fraction of a micro-USD up', () => {
    const value = usage(3, 0, { cached_tokens: 1, cache_write_tokens: 1 });
    // 1 × 10 + 1 × 1 + 1 × 12.5 = 23.5 micro-USD rounds to 24; 1 × 0.4 = 0.4 rounds to 0 or up to 1.
    assert.equal(costEstimate(value, fullPrices).estimate!.exactUsd, 0.000024);
    const small = usage(1, 0, { cached_tokens: 1, cache_write_tokens: 0 });
    const tenth = { ...fullPrices, cachedInputPerMillion: 0.4 };
    assert.equal(costEstimate(small, tenth).estimate!.exactUsd, 0);
    assert.equal(costEstimate(small, tenth, { upward: true }).estimate!.exactUsd, 0.000001);
  });
});

test('cost estimate long context', async (t) => {
  await t.test('(a) turn above the threshold: possible, 1.25 to 2.975', () => {
    const estimate = estimateOf(usage(300000, 1000, { cached_tokens: 200000 }));
    assert.equal(estimate.method, 'interval');
    assert.equal(estimate.longContext, 'possible');
    assert.equal(estimate.minUsd, 1.25);
    assert.equal(estimate.maxUsd, 2.975);
  });
  await t.test('(b) the same usage with scope day: not-assessed, 1.5', () => {
    const estimate = estimateOf(usage(300000, 1000, { cached_tokens: 200000 }), 'day');
    assert.equal(estimate.longContext, 'not-assessed');
    assert.equal(estimate.minUsd, 1.25);
    assert.equal(estimate.maxUsd, 1.5);
  });
  await t.test('(c) threshold: 272000 excluded, 272001 possible', () => {
    assert.equal(estimateOf(usage(272000, 0, { cached_tokens: 0 })).longContext, 'excluded');
    assert.equal(estimateOf(usage(272001, 0, { cached_tokens: 0 })).longContext, 'possible');
  });
  await t.test('(d) complete usage above the threshold: interval without exactUsd', () => {
    const estimate = estimateOf(
      usage(300000, 1000, { cached_tokens: 200000, cache_write_tokens: 0 }),
    );
    assert.equal(estimate.method, 'interval');
    assert.equal(estimate.exactUsd, null);
    assert.equal(estimate.minUsd, 1.25);
    // 100000 × 20 + 200000 × 2 + 1000 × 75 micro-USD at the long-context rates.
    assert.equal(estimate.maxUsd, 2.475);
  });
  await t.test(
    'supplementary: interval-wide above the threshold uses the long-context write',
    () => {
      const estimate = estimateOf(usage(300000, 1000));
      assert.equal(estimate.method, 'interval-wide');
      assert.equal(estimate.longContext, 'possible');
      assert.equal(estimate.minUsd, 0.35);
      assert.equal(estimate.maxUsd, 7.575);
    },
  );
});

test('cost estimate notes', async (t) => {
  const note = (value: Usage | null, prices: CostRates = fullPrices) => costEstimate(value, prices);
  await t.test('(a) usage null and usage without input_tokens: USAGE_MISSING', () => {
    assert.deepEqual(note(null), { estimate: null, note: 'USAGE_MISSING' });
    assert.deepEqual(note({ output_tokens: 5 }), { estimate: null, note: 'USAGE_MISSING' });
  });
  await t.test(
    '(b) rates without the cache group: CACHE_PRICES_MISSING, turnCost unchanged',
    () => {
      const value = usage(1000, 10, { cached_tokens: 500 });
      assert.deepEqual(note(value, oldPrices), { estimate: null, note: 'CACHE_PRICES_MISSING' });
      assert.equal(turnCost(value, oldPrices), 0.0105);
    },
  );
  await t.test('(c) C 2000 above I 1000: USAGE_INCONSISTENT', () => {
    assert.deepEqual(note(usage(1000, 0, { cached_tokens: 2000 })), {
      estimate: null,
      note: 'USAGE_INCONSISTENT',
    });
  });
  await t.test('(d) split 600 + 600 for W 1000: USAGE_INCONSISTENT', () => {
    const details = {
      cached_tokens: 0,
      cache_write_tokens: 1000,
      cache_write_tokens_details: { ttl_30m_tokens: 600, ttl_12h_tokens: 600 },
    };
    assert.equal(note(usage(1000, 0, details)).note, 'USAGE_INCONSISTENT');
  });
  await t.test('(e) W known while C unknown: USAGE_INCONSISTENT', () => {
    const details = {
      cache_write_tokens: 1000,
      cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 1000 },
    };
    assert.equal(note(usage(1000, 0, details)).note, 'USAGE_INCONSISTENT');
  });
  await t.test('supplementary: C + W above I, a negative value, order of the notes', () => {
    const over = { cached_tokens: 600, cache_write_tokens: 600 };
    assert.equal(note(usage(1000, 0, over)).note, 'USAGE_INCONSISTENT');
    assert.equal(note(usage(1000, -1, { cached_tokens: 0 })).note, 'USAGE_INCONSISTENT');
    assert.equal(
      note(usage(1000, 0, { cached_tokens: 2000 }), oldPrices).note,
      'CACHE_PRICES_MISSING',
    );
  });
  await t.test('an unknown scope is a programming error', () => {
    assert.throws(
      () => costEstimate(usage(1, 0), fullPrices, { scope: 'week' as 'day' }),
      TypeError,
    );
  });
});
