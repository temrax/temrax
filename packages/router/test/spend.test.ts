// The job budget inside an API attempt: the OpenAI adapter starts a model response only when what
// it has spent, each finished response priced from the usage it reported, plus the worst case of
// the next response stays within what the job may still spend; dispatch hands every API attempt
// what is left of the budget. Expected values are worked out by hand from the invented rates
// below, not from the implementation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bundledCatalog, parseCatalog, readGoogleUsage } from '@temrax/pricing';
import type { PriceEntry } from '@temrax/pricing';
import {
  claudeCliProvider,
  MAX_OUTPUT_TOKENS,
  ProviderRegistry,
  routerLimits,
  responsesApiProvider,
  runJob,
  Secret,
} from '../src/index.ts';
import type { AttemptReport, AttemptRequest, SpendLimit } from '../src/index.ts';
import { googleSpendUsd, responseBoundUsd, responseUsd, spendLimit } from '../src/spend.ts';
import { report } from '../src/types.ts';
import {
  call,
  counted,
  eventStream,
  json,
  message,
  reasoning,
  response,
  transport,
} from './support/openai.ts';
import {
  ANTHROPIC_KEY,
  claudeStatus,
  claudeStream,
  EXECUTABLE,
  launcher,
  lines,
  OPENAI_KEY,
  ran,
  SESSION,
  WORKDIR,
} from './support/fixtures.ts';
import {
  anthropicPrimary,
  answer,
  context,
  ended,
  job,
  LIMITS,
  openaiFallback,
  openaiPrimary,
  scripted,
  USAGE,
} from './support/jobs.ts';
import { releaseFor } from './support/view.ts';

const release = releaseFor(WORKDIR);
const PROMPT = 'Review the change.';

// Invented rates in US dollars per million tokens. Up to 200,000 input tokens: input 2, cached
// input 0.1, 30-minute cache write 2.5, 12-hour cache write 5, output 10, reasoning 10. Above:
// 4, 0.2, 5, 10 and output 15.
const catalog = parseCatalog(
  JSON.stringify({
    schemaVersion: 1,
    models: {
      'example-gpt-large': {
        provider: 'openai',
        inputPerMillion: 2,
        cachedInputPerMillion: 0.1,
        cacheWrite30mPerMillion: 2.5,
        cacheWrite12hPerMillion: 5,
        outputPerMillion: 10,
        reasoningPerMillion: 10,
        containerSmallPerSession: 0.03,
        longContext: {
          thresholdInputTokens: 200_000,
          inputPerMillion: 4,
          cachedInputPerMillion: 0.2,
          cacheWrite30mPerMillion: 5,
          cacheWrite12hPerMillion: 10,
          outputPerMillion: 15,
        },
        source: 'https://prices.example.com/models',
        retrievedAt: '2026-12-03',
      },
    },
  }),
);
const ENTRY: PriceEntry = catalog.models['example-gpt-large']!;
const limit = (remainingUsd: number) => spendLimit(ENTRY, remainingUsd);
// Within one micro-dollar, the unit every reported cost is rounded up to.
const near = (actual: number | null | undefined, expected: number, message?: string) =>
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= 1e-6,
    `${message ?? 'amount'}: ${String(actual)} is not ${expected}`,
  );

// A usage whose cache writes are all of the 30-minute tier.
const used = (input: number, cached: number, written: number, output: number, thought = 0) => ({
  input_tokens: input,
  output_tokens: output,
  input_tokens_details: {
    cached_tokens: cached,
    cache_write_tokens: written,
    cache_write_tokens_details: { ttl_30m_tokens: written, ttl_12h_tokens: 0 },
  },
  output_tokens_details: { reasoning_tokens: thought },
});

const openaiRequest = (spend: SpendLimit | undefined): AttemptRequest => ({
  operation: 'review',
  model: 'example-gpt-large',
  effort: 'high',
  prompt: PROMPT,
  credential: new Secret(OPENAI_KEY),
  release,
  spend,
});

// A response that calls a read function, and the final answer, each with the given usage.
const asking = (id: string, usage: unknown) => () =>
  json(
    response('example-gpt-large', [reasoning, call(id, 'read_file', '{"path":"src/example.ts"}')], {
      usage,
    }),
  );
const answering = (usage: unknown) => () =>
  json(response('example-gpt-large', [reasoning, message('VERDICT: APPROVE')], { usage }));

// One attempt: the provider counts the next input as `counts` say and answers the response
// requests in order.
async function attempt(
  counts: readonly number[],
  answers: readonly (() => Response)[],
  spend: SpendLimit | undefined,
) {
  const countQueue = [...counts];
  const answerQueue = [...answers];
  const t = transport(
    () => {
      const next = answerQueue.shift();
      if (!next) throw new Error('unexpected response request');
      return next();
    },
    () => {
      const next = countQueue.shift();
      if (next === undefined) throw new Error('unexpected input count');
      return counted(next);
    },
  );
  const result: AttemptReport = await responsesApiProvider({ transport: t.handler }).attempt(
    openaiRequest(spend),
  );
  const kinds = t.requests.map((item) => (item.url.endsWith('/input_tokens') ? 'count' : 'create'));
  return { result, kinds, requests: t.requests };
}

test('a review reserves all possible writes and the output cap and accounts for an unexpected tier', () => {
  for (const [model, bound] of [
    ['gemini-4-neon', 0.49527],
    ['gemini-4-carbon', 0.66036],
  ] as const) {
    const entry = bundledCatalog.models[model];
    assert.equal(entry?.provider, 'google');
    const limit = spendLimit(entry, 5);
    assert.equal(responseBoundUsd(limit, 1000, entry.maxOutputTokens), bound);
    const tier = readGoogleUsage({ serviceTier: 'priority' }, 'all').tier;
    assert.equal(googleSpendUsd(entry, tier, 1, bound), 1.8);
    const priorityBound = model === 'gemini-4-neon' ? 0.891486 : 1.188648;
    for (const unexpected of [tier, 'unknown'] as const) {
      for (const charge of [null, 0.01, 0.4]) {
        assert.ok(
          Math.abs(googleSpendUsd(entry, unexpected, charge, bound) - priorityBound) < 1e-12,
        );
      }
      assert.equal(googleSpendUsd(entry, unexpected, 1, bound), 1.8);
    }
    assert.equal(googleSpendUsd(entry, 'flex', 0.01, bound), bound);
    assert.equal(googleSpendUsd(entry, 'standard', null, bound), bound);
    assert.equal(googleSpendUsd(entry, 'standard', 0.01, bound), 0.01);
    assert.equal(
      responseUsd(limit, {
        input_tokens: 1000,
        output_tokens: 0,
        input_tokens_details: { cached_tokens: 1000 },
      }),
      model === 'gemini-4-neon' ? 0.00015 : 0.0002,
    );
  }
});

test('spend limit: the highest input-side and output-side rate of an entry, and the rates of a reported usage', () => {
  const entries = parseCatalog(
    JSON.stringify({
      schemaVersion: 1,
      models: {
        'example-gpt-tiered': {
          provider: 'openai',
          inputPerMillion: 2,
          cachedInputPerMillion: 0.1,
          cacheWrite30mPerMillion: 2.5,
          cacheWrite12hPerMillion: 5,
          outputPerMillion: 10,
          reasoningPerMillion: 12,
          containerSmallPerSession: 0.03,
          longContext: {
            thresholdInputTokens: 200_000,
            inputPerMillion: 4,
            cachedInputPerMillion: 0.2,
            cacheWrite30mPerMillion: 6,
            cacheWrite12hPerMillion: 7,
            outputPerMillion: 15,
          },
          source: 'https://prices.example.com/models',
          retrievedAt: '2026-11-30',
        },
        'example-gpt-threshold-high': {
          provider: 'openai',
          inputPerMillion: 2,
          cachedInputPerMillion: 0.1,
          cacheWrite30mPerMillion: 2.5,
          cacheWrite12hPerMillion: 5,
          outputPerMillion: 10,
          reasoningPerMillion: 10,
          containerSmallPerSession: 0.03,
          promptThreshold: { inputTokens: 100_000, inputPerMillion: 9, outputPerMillion: 20 },
          longContext: {
            thresholdInputTokens: 200_000,
            inputPerMillion: 4,
            cachedInputPerMillion: 0.2,
            cacheWrite30mPerMillion: 6,
            cacheWrite12hPerMillion: 7,
            outputPerMillion: 15,
          },
          source: 'https://prices.example.com/models',
          retrievedAt: '2026-11-30',
        },
        'example-claude-tiered': {
          provider: 'anthropic',
          inputPerMillion: 3,
          cachedInputPerMillion: 0.3,
          cacheWrite5mPerMillion: 3.75,
          cacheWrite1hPerMillion: 6,
          outputPerMillion: 15,
          reasoningPerMillion: 15,
          promptThreshold: { inputTokens: 200_000, inputPerMillion: 6.5, outputPerMillion: 22.5 },
          source: 'https://prices.example.com/models',
          retrievedAt: '2026-11-30',
        },
      },
    }),
  );
  // Below the threshold: input 2, cached 0.1, 30-minute write 2.5, 12-hour write 5 (the request
  // leaves the retention to the provider); output 10, reasoning 12. At or above it: 4, 0.2, 6, 7;
  // output 15. A reported
  // usage is priced at the entry's own rates, with every output token at least at the reasoning
  // rate 12 below the threshold and at 15 above it.
  assert.deepEqual(spendLimit(entries.models['example-gpt-tiered']!, 1.5), {
    remainingUsd: 1.5,
    inputPerMillion: 5,
    outputPerMillion: 12,
    above: { thresholdTokens: 200_000, inputPerMillion: 7, outputPerMillion: 15 },
    usage: {
      inputPerMillion: 2,
      outputPerMillion: 12,
      reasoningPerMillion: 12,
      cachedInputPerMillion: 0.1,
      cacheWrite30mPerMillion: 2.5,
      cacheWrite12hPerMillion: 5,
      longContext: {
        thresholdInputTokens: 200_000,
        inputPerMillion: 4,
        cachedInputPerMillion: 0.2,
        cacheWrite30mPerMillion: 6,
        cacheWrite12hPerMillion: 7,
        outputPerMillion: 15,
      },
    },
  });
  // An ordinary or prompt-threshold rate above the long-context rates stays in the upper tier. A
  // prompt threshold has no cache-aware usage rates: a reported usage is priced at the bound's.
  assert.deepEqual(spendLimit(entries.models['example-gpt-threshold-high']!, 1), {
    remainingUsd: 1,
    inputPerMillion: 9,
    outputPerMillion: 20,
    above: { thresholdTokens: 200_000, inputPerMillion: 9, outputPerMillion: 20 },
  });
  assert.deepEqual(spendLimit(entries.models['example-claude-tiered']!, 0.5), {
    remainingUsd: 0.5,
    inputPerMillion: 6.5,
    outputPerMillion: 22.5,
  });
});

test('response cost: cached input, cache writes and plain input priced apart; reasoning is output', () => {
  const spend = limit(10);
  // 500 plain x 2 + 8,000 cached x 0.1 + 1,500 written x 2.5 + 2,000 output (1,500 of it
  // reasoning) x 10 = 1,000 + 800 + 3,750 + 20,000 = 25,550 micro-dollars.
  near(responseUsd(spend, used(10_000, 8_000, 1_500, 2_000, 1_500)), 0.02555, 'cached');
  // Twin without cache: 10,000 x 2 + 2,000 x 10 = 40,000.
  near(responseUsd(spend, used(10_000, 0, 0, 2_000, 1_500)), 0.04, 'uncached');
  // A write without its tier split may be a 12-hour write (5): 500 x 2 + 800 + 1,500 x 5 +
  // 20,000 = 29,300.
  near(
    responseUsd(spend, {
      input_tokens: 10_000,
      output_tokens: 2_000,
      input_tokens_details: { cached_tokens: 8_000, cache_write_tokens: 1_500 },
    }),
    0.0293,
    'write without split',
  );
  // No write count: the 2,000 tokens beyond the cache reads may be 12-hour writes (5):
  // 2,000 x 5 + 800 + 20,000 = 30,800.
  near(
    responseUsd(spend, {
      input_tokens: 10_000,
      output_tokens: 2_000,
      input_tokens_details: { cached_tokens: 8_000 },
    }),
    0.0308,
    'no write count',
  );
  // No cached count: every input token at the highest rate it may have (5): 50,000 + 20,000.
  near(responseUsd(spend, { input_tokens: 10_000, output_tokens: 2_000 }), 0.07, 'no details');
  // A missing count or more reasoning than output says nothing: null, never zero.
  assert.equal(responseUsd(spend, { input_tokens: 10_000 }), null);
  assert.equal(responseUsd(spend, { output_tokens: 2_000 }), null);
  assert.equal(responseUsd(spend, used(10_000, 8_000, 1_500, 2_000, 2_001)), null);
});

test('response cost: a request above the long-context threshold is priced whole at the long-context rates', () => {
  const spend = limit(10);
  // 250,000 input: 10,000 plain x 4 + 200,000 cached x 0.2 + 40,000 written x 5 + 3,000 output
  // x 15 = 40,000 + 40,000 + 200,000 + 45,000 = 325,000 micro-dollars.
  near(responseUsd(spend, used(250_000, 200_000, 40_000, 3_000)), 0.325, 'long');
  // Twin at exactly the threshold, which is not above it: 10,000 x 2 + 150,000 x 0.1 + 40,000 x
  // 2.5 + 3,000 x 10 = 20,000 + 15,000 + 100,000 + 30,000 = 165,000.
  near(responseUsd(spend, used(200_000, 150_000, 40_000, 3_000)), 0.165, 'at the threshold');
  // The worst case of a response: counted input at the highest input-side rate of its tier (the
  // 12-hour write: 5, above the threshold 10) and the output limit at the highest output-side
  // rate. 199,999 x 5 + 32,000 x 10 = 1,319,995; 250,000 x 10 + 32,000 x 15 = 2,980,000.
  assert.equal(MAX_OUTPUT_TOKENS, 128_000);
  near(responseBoundUsd(spend, 199_999, 32_000), 1.319995, 'worst below');
  near(responseBoundUsd(spend, 250_000, 32_000), 2.98, 'worst above');
  // A response that writes its whole input with 12-hour retention and uses its whole output
  // costs exactly its worst case in either tier: 10,000 x 5 + 320,000 = 370,000, and
  // 250,000 x 10 + 32,000 x 15 = 2,980,000. With the 30-minute rate as the input side (2.5 and 5)
  // the worst cases would be 0.345 and 1.73, below these costs.
  const twelveHours = (input: number) => ({
    input_tokens: input,
    output_tokens: 32_000,
    input_tokens_details: {
      cached_tokens: 0,
      cache_write_tokens: input,
      cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: input },
    },
  });
  near(responseUsd(spend, twelveHours(10_000)), 0.37, '12-hour writes below');
  near(responseBoundUsd(spend, 10_000, 32_000), 0.37, 'worst of 10,000');
  near(responseUsd(spend, twelveHours(250_000)), 2.98, '12-hour writes above');
});

// Two responses: the first calls a read function (500 counted, 500 written, 100 output), the second
// answers (800 counted: 500 cached, 300 written; 200 output). Costs 0.00225 and 0.0028; worst cases
// 500 x 5 + 32,000 x 10 = 0.3225 and 800 x 5 + 320,000 = 0.324. Before the second response the
// bound is 0.00225 + 0.324 = 0.32625.
test('openai-agents-api: a run inside the budget completes; its twin stops before the response that would pass it', async () => {
  const run = (remainingUsd: number) =>
    attempt(
      [500, 800],
      [asking('call-1', used(500, 0, 500, 100, 60)), answering(used(800, 500, 300, 200, 50))],
      limit(remainingUsd),
    );
  const inside = await run(0.3263);
  assert.equal(inside.result.outcome, 'completed');
  assert.deepEqual(inside.kinds, ['count', 'create', 'count', 'create']);
  near(inside.result.spentUsd, 0.00505, 'spent');
  assert.deepEqual(inside.result.usage, used(1_300, 500, 800, 300, 110));
  const stopped = await run(0.3262);
  assert.equal(stopped.result.outcome, 'limit_exceeded');
  assert.equal(stopped.result.budgetReached, true);
  assert.equal(stopped.result.detail, 'the budget allows no further model response');
  assert.deepEqual(stopped.kinds, ['count', 'create', 'count']);
  near(stopped.result.spentUsd, 0.00225, 'spent before the stop');
  // A budget below the first worst case (0.3225) sends no response request at all.
  const none = await run(0.3224);
  assert.equal(none.result.outcome, 'limit_exceeded');
  assert.equal(none.result.budgetReached, true);
  assert.equal(none.result.detail, 'the budget allows no model response');
  assert.deepEqual(none.kinds, ['count']);
  // Each count asks for the input of exactly the request that follows.
  for (const index of [0, 2]) {
    const [count, create] = inside.requests.slice(index);
    const { max_output_tokens, store, include, stream, ...shared } = create!.body as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      [max_output_tokens, store, include, stream],
      [32_000, false, ['reasoning.encrypted_content'], true],
    );
    assert.equal(Object.keys(shared).length, 8);
    assert.deepEqual(count!.body, shared);
  }
});

// Three responses: the first reports no usage and counts at its worst case 0.3225; the second
// reports 800 input (500 cached, 300 written) and 100 output: 50 + 750 + 1,000 = 0.0018; the
// third answers (900 counted: 800 cached, 100 written, 300 output: 80 + 250 + 3,000 = 0.00333).
// Before the third the bound is 0.3225 + 0.0018 + (900 x 5 + 320,000 = 0.3245) = 0.6488. Had the
// second response counted at its worst case too, the bound would be 0.971.
test('openai-agents-api: a response without usage counts at its worst case, for that response only', async () => {
  const run = (remainingUsd: number) =>
    attempt(
      [500, 800, 900],
      [
        asking('call-1', null),
        asking('call-2', used(800, 500, 300, 100)),
        answering(used(900, 800, 100, 300, 100)),
      ],
      limit(remainingUsd),
    );
  const inside = await run(0.6489);
  assert.equal(inside.result.outcome, 'completed');
  near(inside.result.spentUsd, 0.32763, 'spent');
  // The attempt's usage is unknown once one response reported none.
  assert.equal(inside.result.usage, null);
  const stopped = await run(0.6487);
  assert.equal(stopped.result.outcome, 'limit_exceeded');
  assert.equal(stopped.result.budgetReached, true);
  assert.deepEqual(stopped.kinds, ['count', 'create', 'count', 'create', 'count']);
  // Twin with the first usage reported: the same budget leaves room to spare.
  const reported = await attempt(
    [500, 800, 900],
    [
      asking('call-1', used(500, 0, 500, 100)),
      asking('call-2', used(800, 500, 300, 100)),
      answering(used(900, 800, 100, 300, 100)),
    ],
    limit(0.6487),
  );
  assert.equal(reported.result.outcome, 'completed');
  near(reported.result.spentUsd, 0.00738, 'spent with every usage');
  // An error answer reports no usage either: it counts at its worst case.
  const refused = await attempt(
    [500],
    [() => json({ error: { code: 'rate_limit_exceeded' } }, 429)],
    limit(1),
  );
  assert.equal(refused.result.outcome, 'rate_limited');
  near(refused.result.spentUsd, 0.3225, 'spent by an error answer');
});

test('openai-agents-api: cached and uncached input are priced apart in what the attempt spent', async () => {
  const cached = await attempt(
    [10_000],
    [answering(used(10_000, 8_000, 1_500, 2_000, 1_500))],
    limit(1),
  );
  assert.equal(cached.result.outcome, 'completed');
  near(cached.result.spentUsd, 0.02555, 'cached');
  const uncached = await attempt([10_000], [answering(used(10_000, 0, 0, 2_000, 1_500))], limit(1));
  near(uncached.result.spentUsd, 0.04, 'uncached');
});

test('openai-agents-api: a long-context response is reserved and priced at its tier', async () => {
  // Worst case 199,999 x 5 + 32,000 x 10 = 1.319995 fits a budget of 1.5; 250,000 counted tokens
  // reach the upper tier: 250,000 x 10 + 32,000 x 15 = 2.98 does not, and nothing is sent.
  const below = await attempt(
    [199_999],
    [answering(used(199_999, 150_000, 40_000, 3_000))],
    limit(1.5),
  );
  assert.equal(below.result.outcome, 'completed');
  // 9,999 x 2 + 150,000 x 0.1 + 40,000 x 2.5 + 3,000 x 10 = 164,998 micro-dollars.
  near(below.result.spentUsd, 0.164998, 'below');
  const above = await attempt([250_000], [], limit(1.5));
  assert.equal(above.result.outcome, 'limit_exceeded');
  assert.equal(above.result.budgetReached, true);
  assert.deepEqual(above.kinds, ['count']);
  // With room for it, the reported long-context response is priced at the upper tier: 0.325.
  const long = await attempt(
    [250_000],
    [answering(used(250_000, 200_000, 40_000, 3_000))],
    limit(3),
  );
  assert.equal(long.result.outcome, 'completed');
  near(long.result.spentUsd, 0.325, 'long');
});

test('openai-agents-api: reasoning tokens count as output; a usage with more reasoning than output counts at the worst case', async () => {
  // 2,000 output tokens, 1,500 of them reasoning: all 2,000 at 10 (see the cached case, 0.02555).
  const withReasoning = await attempt(
    [10_000],
    [answering(used(10_000, 8_000, 1_500, 2_000, 1_500))],
    limit(1),
  );
  near(withReasoning.result.spentUsd, 0.02555, 'reasoning in the output');
  // 2,001 reasoning tokens in 2,000 output: the usage says nothing, so the response counts at its
  // worst case 10,000 x 5 + 32,000 x 10 = 0.37.
  const inconsistent = await attempt(
    [10_000],
    [answering(used(10_000, 8_000, 1_500, 2_000, 2_001))],
    limit(1),
  );
  near(inconsistent.result.spentUsd, 0.37, 'inconsistent usage');
});

// Each reported count is checked on its own: input above the 1,000 counted tokens or output above
// the limit stops the attempt even when the other count is missing. A stopped response counts at
// the bound of what it reported: 1,001 x 5 + 32,000 x 10 = 0.325005; 1,000 x 5 + 32,001 x 10 =
// 0.32501. A response within both counts but with a missing count costs its worst case 0.325.
test('openai-agents-api: a response that used more than its worst case allowed stops the attempt, whatever else its usage lacks', async () => {
  const only = (fields: Record<string, unknown>) => fields;
  const MORE_THAN_ALLOWED = /more tokens than its worst case allowed/u;
  // The budget decides which limit the request names: 1 covers only 32,000, 5 covers 128,000 too.
  for (const [usage, outcome, spent, budget = 1] of [
    [used(1_000, 0, 0, 128_000), 'completed', 1.282, 5],
    [used(1_000, 0, 0, 128_001), 'invalid_response', 1.28501, 5],
    [used(1_000, 0, 0, 100), 'completed', 0.003],
    [used(1_001, 0, 0, 100), 'invalid_response', 0.325005],
    [used(1_000, 0, 0, 32_000), 'completed', 0.322],
    [used(1_000, 0, 0, 32_001), 'invalid_response', 0.32501],
    [only({ output_tokens: 32_001 }), 'invalid_response', 0.32501],
    [only({ output_tokens: 32_000 }), 'completed', 0.325],
    [only({ input_tokens: 1_001 }), 'invalid_response', 0.325005],
    [only({ input_tokens: 1_000 }), 'completed', 0.325],
    [only({ input_tokens: 1_000, output_tokens: -1 }), 'invalid_response', 0.325],
    [only({ input_tokens: '1000', output_tokens: 100 }), 'invalid_response', 0.325],
  ] as const) {
    const run = await attempt([1_000], [answering(usage)], limit(budget));
    assert.equal(run.result.outcome, outcome, JSON.stringify(usage));
    if (outcome === 'invalid_response') assert.match(run.result.detail!, MORE_THAN_ALLOWED);
    near(run.result.spentUsd, spent, JSON.stringify(usage));
  }
});

// A response that did not complete counts at least at its worst case (1,000 x 5 + 128,000 x 10 =
// 1.285) although it reports usage, and so does one whose stream was lost; its completed twin costs what the usage says
// (1,000 x 2 + 200 x 10 = 0.004).
test('openai-agents-api: a failed or incomplete response counts at its worst case even with usage', async () => {
  const ended = (status: string, extra: Record<string, unknown>) => () =>
    json(
      response('example-gpt-large', [reasoning], {
        status,
        usage: used(1_000, 0, 0, 200),
        extra,
      }),
    );
  for (const [answer, outcome] of [
    [ended('failed', { error: { code: 'server_error' } }), 'interrupted'],
    [ended('failed', { error: { code: 'credit_balance_exhausted' } }), 'credit_exhausted'],
    [
      ended('incomplete', { incomplete_details: { reason: 'max_output_tokens' } }),
      'limit_exceeded',
    ],
    [() => eventStream([': comment']), 'unavailable'],
  ] as const) {
    const run = await attempt([1_000], [answer], limit(5));
    assert.equal(run.result.outcome, outcome);
    near(run.result.spentUsd, 1.285, outcome);
  }
  const twin = await attempt([1_000], [answering(used(1_000, 0, 0, 200))], limit(5));
  assert.equal(twin.result.outcome, 'completed');
  near(twin.result.spentUsd, 0.004, 'completed');
});

test('openai-agents-api: exhausted credit or a spending limit on the input count switch like on a response', async () => {
  for (const [code, outcome] of [
    ['credit_balance_exhausted', 'credit_exhausted'],
    ['project_spend_limit_exceeded', 'spending_limit'],
    ['organization_spend_limit_exceeded', 'spending_limit'],
    ['rate_limit_exceeded', 'rate_limited'],
  ] as const) {
    const t = transport(
      () => {
        throw new Error('no response request after a refused count');
      },
      () => json({ error: { code } }, 429),
    );
    const result = await responsesApiProvider({ transport: t.handler }).attempt(
      openaiRequest(limit(1)),
    );
    assert.equal(result.outcome, outcome, code);
    assert.equal(t.requests.length, 1);
  }
  // A count without a token count is no evidence: the attempt stops.
  const t = transport(answering(null), () => json({ object: 'response.input_tokens' }));
  const result = await responsesApiProvider({ transport: t.handler }).attempt(
    openaiRequest(limit(1)),
  );
  assert.equal(result.outcome, 'invalid_response');
});

test('claude-cli: a run ended at the job remainder reports the job budget; at its own limit it does not', async () => {
  const ended = async (remainingUsd: number) => {
    const h = launcher([
      ran(JSON.stringify(claudeStatus.api)),
      ran(
        lines([
          { type: 'system', subtype: 'init', session_id: SESSION, model: 'example-claude-large' },
          {
            type: 'result',
            subtype: 'error_max_budget_usd',
            is_error: true,
            session_id: SESSION,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        ]),
        { code: 1 },
      ),
    ]);
    const adapter = claudeCliProvider({
      billing: 'api',
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin' },
      launch: h.launch,
      maxBudgetUsd: 1,
    });
    return adapter.attempt({
      operation: 'review',
      model: 'example-claude-large',
      effort: 'high',
      prompt: PROMPT,
      credential: new Secret(ANTHROPIC_KEY),
      release,
      spend: { remainingUsd, inputPerMillion: 2, outputPerMillion: 10 },
    });
  };
  const atRemainder = await ended(0.5);
  assert.equal(atRemainder.outcome, 'limit_exceeded');
  assert.equal(atRemainder.budgetReached, true);
  assert.equal((await ended(1)).budgetReached, true);
  const atOwnLimit = await ended(3);
  assert.equal(atOwnLimit.outcome, 'limit_exceeded');
  assert.equal(atOwnLimit.budgetReached, undefined);
});

test('claude-cli: the spending limit is the lower of its own and the job remainder', async () => {
  const budgetArgument = async (spend: SpendLimit | undefined) => {
    const h = launcher([
      ran(JSON.stringify(claudeStatus.api)),
      ran(claudeStream('example-claude-large', 'success')),
    ]);
    const adapter = claudeCliProvider({
      billing: 'api',
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin' },
      launch: h.launch,
      maxBudgetUsd: 5,
    });
    await adapter.attempt({
      operation: 'review',
      model: 'example-claude-large',
      effort: 'high',
      prompt: PROMPT,
      credential: new Secret(ANTHROPIC_KEY),
      release,
      spend,
    });
    const args = h.commands[1]!.args;
    return args[args.indexOf('--max-budget-usd') + 1];
  };
  assert.equal(await budgetArgument(undefined), '5.000000');
  const limit = { inputPerMillion: 2, outputPerMillion: 10 };
  assert.equal(await budgetArgument({ remainingUsd: 0.25, ...limit }), '0.250000');
  assert.equal(await budgetArgument({ remainingUsd: 7, ...limit }), '5.000000');
});

test('dispatch: an API attempt gets the remainder and the highest rates; a stop for budget is final', async () => {
  // USAGE costs 0.30 USD at the invented rates (2 and 10 USD per million tokens).
  const seen: (SpendLimit | undefined)[] = [];
  const { registry, calls } = scripted({
    openaiApi: [
      (request) => {
        seen.push(request.spend);
        return report('unavailable', { usage: USAGE });
      },
      (request) => {
        seen.push(request.spend);
        return report('limit_exceeded', { budgetReached: true });
      },
    ],
    openaiSubscription: [ended('unavailable')],
  });
  const limits = { ...LIMITS, budgetUsd: { job: 1 } };
  const { result } = await runJob(
    job({ operation: 'review', profiles: [openaiPrimary, openaiFallback], limits }),
    context(registry),
  );
  assert.equal(seen[0]?.remainingUsd, 1);
  assert.ok(Math.abs(seen[1]!.remainingUsd - 0.7) < 1e-9);
  assert.equal(seen[0]?.inputPerMillion, 2);
  assert.equal(seen[0]?.outputPerMillion, 10);
  // Unavailability switches to the subscription first; after it the fallback's API attempt
  // stops for budget, and nothing runs after that stop.
  assert.deepEqual(calls, [
    'openai/api:example-gpt-large',
    'openai/subscription:example-gpt-large',
    'openai/api:example-gpt-small',
  ]);
  assert.equal(result.status, 'blocked');
  assert.equal(result.status === 'blocked' ? result.cause : null, 'budget_exceeded');
});

test('dispatch: a model the catalog cannot price starts no API attempt under a budget', async () => {
  const unpriced = { ...anthropicPrimary, model: 'example-claude-unpriced' };
  const { registry, calls } = scripted({ anthropicApi: [answer('VERDICT: APPROVE')] });
  const { result } = await runJob(
    job({ operation: 'review', profiles: [unpriced] }),
    context(registry),
  );
  assert.deepEqual(calls, []);
  assert.equal(result.status === 'blocked' ? result.cause : null, 'budget_exceeded');
});

test('dispatch: an attempt without usage counts what its adapter spent, not zero', async () => {
  // The first attempt reports no usage but 0.45 USD spent by its own account (a response at its
  // worst case): the fallback's API attempt gets 1 - 0.45 = 0.55. Twin: an attempt whose priced
  // usage (0.30) is higher than its own account keeps the priced amount.
  const remainders = async (first: AttemptReport) => {
    const seen: number[] = [];
    const { registry } = scripted({
      openaiApi: [
        (request) => {
          seen.push(request.spend!.remainingUsd);
          return first;
        },
        (request) => {
          seen.push(request.spend!.remainingUsd);
          return report('limit_exceeded', { budgetReached: true });
        },
      ],
      openaiSubscription: [ended('unavailable')],
    });
    await runJob(
      job({
        operation: 'review',
        profiles: [openaiPrimary, openaiFallback],
        limits: { ...LIMITS, budgetUsd: { job: 1 } },
      }),
      context(registry),
    );
    return seen;
  };
  const [, withoutUsage] = await remainders(report('unavailable', { spentUsd: 0.45 }));
  near(withoutUsage, 0.55, 'without usage');
  const [, priced] = await remainders(report('unavailable', { usage: USAGE, spentUsd: 0.1 }));
  near(priced, 0.7, 'priced usage');
});

test('dispatch: a subscription attempt with usage leaves the job budget as it was; its amount paid is unknown (A3-5)', async () => {
  // The fallback's API attempt sees what is left of 1 USD after the primary's two attempts. USAGE
  // costs 0.30 USD at the invented rates (2 and 10 USD per million tokens).
  const remainder = async (api: AttemptReport, subscription: AttemptReport) => {
    const seen: number[] = [];
    const { registry } = scripted({
      openaiApi: [
        () => api,
        (request) => {
          seen.push(request.spend!.remainingUsd);
          return report('limit_exceeded', { budgetReached: true });
        },
      ],
      openaiSubscription: [() => subscription],
    });
    const { result } = await runJob(
      job({
        operation: 'review',
        profiles: [openaiPrimary, openaiFallback],
        limits: { ...LIMITS, budgetUsd: { job: 1 } },
      }),
      context(registry),
    );
    return { seen, result };
  };
  // The subscription attempt used USAGE: its API equivalent is 0.30, its amount paid unknown, and
  // the budget is untouched.
  const used = await remainder(report('unavailable'), report('unavailable', { usage: USAGE }));
  near(used.seen[0], 1, 'subscription with usage');
  assert.deepEqual(
    [used.result.attempts[1]!.apiEquivalentCostUsd, used.result.attempts[1]!.amountPaidUsd],
    [0.3, null],
  );
  // Twin: the same usage on the API attempt is counted, at its API equivalent (the invented entry
  // has no cache group, so its exact charge is not known).
  const counted = await remainder(report('unavailable', { usage: USAGE }), report('unavailable'));
  near(counted.seen[0], 0.7, 'API attempt with usage');
  assert.equal(counted.result.attempts[0]!.apiEquivalentCostUsd, 0.3);
});

// 500 writes and 100 output cost 0.00225. The next 500 cached, 300 writes and
// 200 output cost 0.0028. Even the first response's reservation exceeds 0.001.
test('warning mode lets both real adapter requests through and reports their combined spend', async () => {
  const counts = [500, 800];
  const answers = [
    asking('call-1', used(500, 0, 500, 100, 60)),
    answering(used(800, 500, 300, 200, 50)),
  ];
  const platform = transport(
    () => answers.shift()!(),
    () => counted(counts.shift()!),
  );
  const registry = new ProviderRegistry([responsesApiProvider({ transport: platform.handler })]);
  const limits = routerLimits({ timeoutMs: 60_000, maxBudgetUsd: 0.001, budgetPolicy: 'warn' });
  const { result, warnings } = await runJob(
    job({ operation: 'review', limits }),
    context(registry, { catalog }),
  );
  assert.deepEqual(
    platform.requests.map((row) => (row.url.endsWith('/input_tokens') ? 'count' : 'create')),
    ['count', 'create', 'count', 'create'],
  );
  assert.equal(result.status, 'finished', JSON.stringify(result));
  assert.deepEqual(warnings, [{ code: 'budget_exceeded', budgetUsd: 0.001, spentUsd: 0.00505 }]);
});
