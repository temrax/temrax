import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readGoogleUsage,
  priceEntry,
  bundledCatalog,
  attemptCost,
  valueAttempt,
  valueResponse,
  sumValuations,
} from '../src/index.ts';

const complete = {
  promptTokenCount: 120,
  cachedContentTokenCount: 30,
  toolUsePromptTokenCount: 4,
  thoughtsTokenCount: 20,
  candidatesTokenCount: 6,
  totalTokenCount: 150,
};
const measured = {
  input_tokens: 124,
  output_tokens: 26,
  input_tokens_details: { cached_tokens: 30 },
};
const zero = { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } };
const entry = priceEntry(bundledCatalog, 'gemini-4-neon');
function omit(...names: string[]) {
  return Object.fromEntries(Object.entries(complete).filter(([k]) => !names.includes(k)));
}

test('a single missing counter keeps its own rate, including prompt and candidates', () => {
  for (const key of [
    'promptTokenCount',
    'toolUsePromptTokenCount',
    'thoughtsTokenCount',
    'candidatesTokenCount',
    'totalTokenCount',
  ]) {
    const result = readGoogleUsage(omit(key), 'all');
    assert.deepEqual(result.billable, measured, key);
    // 94 uncached at 3.75, 30 cached at 0.15, and 26 output at 15 = 747 micro-USD.
    assert.deepEqual(attemptCost(result.billable, entry, 'api'), {
      apiEquivalentMethod: 'upper',
      apiEquivalentUsd: 0.000747,
      amountPaidUsd: null,
      note: null,
    });
  }
  const empty = readGoogleUsage({ totalTokenCount: 0 }, 'all');
  assert.deepEqual(empty.measured, zero);
  assert.deepEqual(
    readGoogleUsage(
      { ...omit('candidatesTokenCount', 'thoughtsTokenCount'), totalTokenCount: 124 },
      'all',
    ).measured,
    { ...measured, output_tokens: 0 },
  );
});

test('no total cannot settle missing thoughts or tool prompts, and positive remainders cannot be split', () => {
  for (const value of [
    undefined,
    {},
    omit('thoughtsTokenCount', 'totalTokenCount'),
    omit('toolUsePromptTokenCount', 'totalTokenCount'),
    omit('candidatesTokenCount', 'thoughtsTokenCount'),
    {
      ...omit('cachedContentTokenCount'),
      cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }],
    },
  ]) {
    const usage = readGoogleUsage(value, 'all');
    assert.equal(usage.invalid, false);
    assert.equal(usage.billable, null);
  }
});

test('an omitted cache counter gives no discount when no cache hits are reported', () => {
  const fullPrice = { ...measured, input_tokens_details: { cached_tokens: 0 } };
  for (const details of [
    {},
    { cacheTokensDetails: [] },
    { cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 0 }] },
  ]) {
    const usage = { ...omit('cachedContentTokenCount'), ...details };
    const result = readGoogleUsage(usage, 'all');
    assert.equal(result.invalid, false);
    assert.deepEqual(result.measured, fullPrice);
    assert.deepEqual(result.billable, fullPrice);
    assert.deepEqual(readGoogleUsage(usage, 'input').billable, { ...fullPrice, output_tokens: 0 });
    assert.deepEqual(readGoogleUsage(usage, 'free').billable, zero);
    assert.equal(readGoogleUsage(usage, 'unknown').billable, null);
  }
  assert.equal(
    readGoogleUsage(omit('cachedContentTokenCount', 'thoughtsTokenCount', 'totalTokenCount'), 'all')
      .billable,
    null,
  );
});

test('a safety stop needs only prompt and cache for the charge, and a free response keeps its measurements', () => {
  const usage = readGoogleUsage({ promptTokenCount: 120, cachedContentTokenCount: 30 }, 'input');
  assert.deepEqual(usage.billable, { ...measured, input_tokens: 120, output_tokens: 0 });
  assert.equal(attemptCost(usage.billable, entry, 'api').apiEquivalentUsd, 0.000342);
  assert.deepEqual(readGoogleUsage(complete, 'input').measured, measured);
  const free = readGoogleUsage(complete, 'free');
  assert.deepEqual(free.measured, measured);
  assert.deepEqual(free.billable, zero);
  assert.equal(attemptCost(free.billable, entry, 'api').amountPaidUsd, 0);
  assert.equal(readGoogleUsage(complete, 'unknown').billable, null);
  assert.equal(
    attemptCost(
      { ...zero, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } },
      entry,
      'api',
    ).amountPaidUsd,
    0,
  );
});

test('only nonnegative integers and coherent totals can serve as token evidence', () => {
  const details = { modality: 'TEXT', tokenCount: 120 };
  for (const change of [
    { cachedContentTokenCount: 121 },
    { cachedContentTokenCount: null },
    { cachedContentTokenCount: -2 },
    { totalTokenCount: 149 },
    { totalTokenCount: 151 },
    { promptTokenCount: null },
    { thoughtsTokenCount: '20' },
    { candidatesTokenCount: -1 },
    { toolUsePromptTokenCount: 0.1 },
    { extra: { nested: [{ other: '42' }] } },
    { extra: { count: 0 } },
    { cacheTokensDetails: null },
    { promptTokensDetails: [null] },
    { candidatesTokensDetails: [{ ...details, other: 1 }] },
    { promptTokensDetails: [{ ...details, tokenCount: null }] },
  ]) {
    const result = readGoogleUsage({ ...complete, ...change }, 'all');
    assert.equal(result.invalid, true, JSON.stringify(change));
    assert.equal(result.measured, null);
  }
  assert.deepEqual(
    readGoogleUsage(
      {
        ...complete,
        other: { label: 'TEXT' },
        promptTokensDetails: [details],
        cacheTokensDetails: [{ ...details, tokenCount: 0 }],
      },
      'all',
    ).measured,
    measured,
  );
});

test('the observer keeps a subtotal as a lower bound, even beside an upper-only attempt', () => {
  const usage = {
    model: 'gemini-4-neon',
    provider: 'google',
    tokens: { input: 124, cachedInput: 30, cacheWrite: null, output: 26, reasoning: null },
  };
  const priced = valueResponse(bundledCatalog, usage);
  assert.ok(priced.status === 'valued' && priced.basis === 'response');
  assert.deepEqual([priced.minNano, priced.maxNano], [676500n, 747000n]);
  const partial = valueAttempt(bundledCatalog, {
    usage,
    recordedUsd: 0.000747,
    costCoverage: 'partial',
  });
  const whole = valueAttempt(bundledCatalog, {
    usage,
    recordedUsd: 0.000747,
    costCoverage: 'whole',
  });
  assert.ok(whole.status === 'valued' && whole.method === 'upper');
  assert.equal(whole.maxNano, 747000n);
  const total = sumValuations([whole, partial]);
  assert.deepEqual(
    [total.method, total.maxNano, total.minNano, total.gaps.missing_usage],
    // Remove at most 94 possible writes × 0.75 micro-USD and one rounding step.
    ['lower', null, 675500n, 1],
  );
  const small = valueAttempt(bundledCatalog, {
    usage,
    recordedUsd: 0.000001,
    costCoverage: 'partial',
  });
  assert.ok(small.status === 'valued' && small.method === 'lower' && small.minNano === 0n);
  assert.deepEqual(
    valueAttempt(bundledCatalog, { usage, recordedUsd: 0.01, costCoverage: 'partial' }),
    { status: 'gap', reason: 'invalid_amount' },
  );
  const free = valueAttempt(bundledCatalog, { usage, recordedUsd: 0, costCoverage: 'whole' });
  assert.ok(free.status === 'valued' && free.maxNano === 0n);
});
