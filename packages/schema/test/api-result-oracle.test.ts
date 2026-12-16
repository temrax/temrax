import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseResult, ResultRefusal } from '@temrax/schema';
import review from './fixtures/v1/review.json' with { type: 'json' };

const attempt = {
  ...review.attempts[0]!,
  channel: 'gemini-api',
  usage: { inputTokens: 3, cachedInputTokens: 1, outputTokens: 1 },
  billableUsage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
  costCoverage: 'whole',
  apiEquivalentCostUsd: null,
};
const record = (attempts: readonly object[]) =>
  JSON.stringify({ ...review, schemaVersion: 3, attempts });

function refused(text: string) {
  assert.throws(
    () => parseResult(text),
    (error) => error instanceof ResultRefusal && error.code === 'invalid_document',
  );
}

test('every possible charge is a subset of the individual observed tokens', () => {
  // Enumerate receipts token by token without deriving bounds from the result fields.
  const tokens = ['cached', 'fresh', 'fresh', 'output'];
  const receipts = new Set<string>();
  for (let mask = 0; mask < 2 ** tokens.length; mask++) {
    const charged = tokens.filter((_, bit) => mask & (1 << bit));
    receipts.add(
      JSON.stringify({
        inputTokens: charged.filter((token) => token !== 'output').length,
        cachedInputTokens: charged.filter((token) => token === 'cached').length,
        outputTokens: charged.filter((token) => token === 'output').length,
      }),
    );
  }
  assert.equal(receipts.size, 12);
  for (const inputTokens of [0, 1, 2, 3, 4])
    for (const cachedInputTokens of [0, 1, 2])
      for (const outputTokens of [0, 1, 2]) {
        const billableUsage = { inputTokens, cachedInputTokens, outputTokens };
        const text = record([{ ...attempt, billableUsage }]);
        if (receipts.has(JSON.stringify(billableUsage)))
          assert.deepEqual(parseResult(text), JSON.parse(text));
        else refused(text);
      }
});

test('one unavailable API attempt may precede a result, a billing refusal may not', () => {
  const unavailable = { ...attempt, outcome: 'unavailable' };
  const valid = record([unavailable, attempt]);
  assert.deepEqual(parseResult(valid), JSON.parse(valid));
  for (const outcome of ['credit_exhausted', 'spending_limit', 'interrupted', 'completed'])
    refused(record([{ ...attempt, outcome }, attempt]));
  refused(record([unavailable, unavailable, attempt]));
  refused(record([unavailable, { ...attempt, sentViewSha256: 'f'.repeat(64) }]));
});

test('only the permitted Google billing and fallback chains can end in a review verdict', () => {
  const api = { ...attempt, outcome: 'completed' };
  const down = { ...api, outcome: 'unavailable' };
  const empty = { ...api, outcome: 'credit_exhausted' };
  const sub = { ...api, channel: 'agy-cli', amountPaidUsd: null, billableUsage: api.usage };
  const plan = (items: unknown[]) =>
    JSON.stringify({ ...review, schemaVersion: 3, route: 'subscription-only', attempts: items });
  for (const valid of [
    plan([sub]),
    record([empty, sub]),
    record([{ ...empty, outcome: 'spending_limit' }, sub]),
    record([down, empty, sub]),
  ])
    assert.deepEqual(parseResult(valid), JSON.parse(valid));
  for (const chain of [
    [sub],
    [empty, api],
    [down, sub],
    [empty, sub, api],
    [empty, empty, sub],
    [down, down, api],
  ])
    refused(record(chain));
  for (const change of [
    { model: 'other' },
    { effort: 'different' },
    { amountPaidUsd: 0 },
    { costCoverage: 'partial' },
    { usage: null },
    { billableUsage: api.billableUsage },
  ])
    refused(record([empty, { ...sub, ...change }]));
  for (const chain of [[api], [empty, sub], [sub, sub]]) refused(plan(chain));
});
