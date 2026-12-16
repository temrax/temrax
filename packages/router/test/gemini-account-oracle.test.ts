// The expected bills below use pencil-and-paper totals in millionths of a dollar,
// with no usage reader, catalog access, rate selection or router arithmetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { exercise, first, reply, usage, verdict, google, carbon } from './support/google.ts';
import { LIMITS } from './support/jobs.ts';

const round1 = () => Response.json(reply([first('a')]));
const round2 = () =>
  Response.json(
    reply([first('b')], 'STOP', {
      promptTokenCount: 20,
      cachedContentTokenCount: 5,
      candidatesTokenCount: 5,
      totalTokenCount: 25,
    }),
  );
const third = {
  promptTokenCount: 15,
  cachedContentTokenCount: 5,
  candidatesTokenCount: 3,
  totalTokenCount: 18,
};
const http =
  (status: number, code: string, details: unknown[] = []) =>
  () =>
    Response.json(
      {
        error: { status: code, details, message: 'API_KEY_INVALID UNAVAILABLE RESOURCE_EXHAUSTED' },
      },
      { status },
    );

const read = (result: Awaited<ReturnType<typeof exercise>>['result']) => {
  assert.equal(result.schemaVersion, 3);
  assert.equal(result.attempts.length, 1);
  return result.attempts[0]!;
};

test('a read and answer without cache hits retain the full input bound and the raw omissions', async () => {
  const { result, answer } = await exercise([
    () =>
      Response.json(
        reply([first('a')], 'STOP', {
          promptTokenCount: 80,
          candidatesTokenCount: 3,
          thoughtsTokenCount: 7,
          totalTokenCount: 90,
        }),
      ),
    () =>
      Response.json(
        reply([verdict], 'STOP', {
          promptTokenCount: 100,
          candidatesTokenCount: 5,
          totalTokenCount: 105,
        }),
      ),
  ]);
  const attempt = read(result);
  assert.equal(result.status, 'finished');
  assert.equal(attempt.costCoverage, 'whole');
  assert.deepEqual(attempt.billableUsage, {
    inputTokens: 180,
    cachedInputTokens: 0,
    outputTokens: 15,
  });
  // 180 inputs at 3.75 and 15 outputs at 15 give 900 microdollars.
  assert.equal(attempt.apiEquivalentCostUsd, 0.0009);
  assert.equal(attempt.amountPaidUsd, null);
  assert.deepEqual(
    answer.requests!.map((item) => item.cachedInput),
    [null, null],
  );
});

test('unresolved cache hits reserve the full amount and prevent a second request', async () => {
  const native = {
    promptTokenCount: 80,
    cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 30 }],
    candidatesTokenCount: 10,
    totalTokenCount: 90,
  };
  const { result, reports, requests } = await exercise([
    () => Response.json(reply([first('a')], 'STOP', native)),
    () => Response.json(reply()),
  ]);
  assert.equal(read(result).costCoverage, 'partial');
  assert.equal(reports[0]!.detail, 'unknown_cost');
  assert.equal(reports[0]!.spentUsd, 0.491895);
  assert.equal(requests.length, 2);
});

test('two paid read rounds then free tokens: measured, billable and paid are three different quantities', async () => {
  const { result, answer, reports } = await exercise([
    round1,
    round2,
    () => Response.json(reply([], 'RECITATION', third)),
  ]);
  const a = read(result);
  assert.equal(a.outcome, 'model_refused');
  assert.deepEqual(a.usage, { inputTokens: 135, cachedInputTokens: 40, outputTokens: 18 });
  assert.deepEqual(a.billableUsage, { inputTokens: 120, cachedInputTokens: 35, outputTokens: 15 });
  // 70 writes, 30 hits, 10 outputs = 417. Another 15 writes, 5 hits, 5 outputs = 132.
  assert.equal(a.apiEquivalentCostUsd, 0.000549);
  assert.equal(a.amountPaidUsd, null);
  assert.equal(a.costCoverage, 'whole');
  assert.ok(Math.abs(reports[0]!.spentUsd! - 0.000549) < 1e-12);
  const entries = answer.requests!;
  assert.equal(entries.length, 3);
  // Reserve 100 uncached tokens at 3.75 plus 32,768 at 15 = 491,895.
  for (const [i, prior] of [0, 417, 549].entries()) {
    const item = entries[i]!;
    assert.equal(item.request, i);
    assert.equal(item.countedInput, 100);
    assert.equal(item.reservationUsd, 0.491895);
    assert.equal(item.cachedInput, [30, 5, 5][i]);
    assert.ok(Math.abs(item.accountBeforeUsd - prior / 1e6) < 1e-12);
  }
});

test('HTTP 500 releases its reserve, a lost connection consumes it; both retain the first bill', async () => {
  for (const lost of [false, true]) {
    const { result, reports, requests } = await exercise([
      round1,
      lost
        ? () => {
            throw new Error('lost');
          }
        : http(500, 'INTERNAL'),
    ]);
    const a = read(result);
    assert.equal(a.outcome, 'interrupted');
    assert.equal(a.costCoverage, lost ? 'partial' : 'whole');
    assert.equal(a.apiEquivalentCostUsd, 0.000417);
    assert.equal(a.amountPaidUsd, null);
    assert.deepEqual(a.usage, { inputTokens: 100, cachedInputTokens: 30, outputTokens: 10 });
    assert.ok(Math.abs(reports[0]!.spentUsd! - (lost ? 0.492312 : 0.000417)) < 1e-12);
    assert.equal(requests.length, 4);
  }
});

test('paid rounds survive a blocked prompt and a charged response without usage', async () => {
  for (const blocked of [false, true]) {
    const { result } = await exercise([
      round1,
      round2,
      () =>
        Response.json(
          blocked
            ? { promptFeedback: { blockReason: 'SAFETY' } }
            : { ...reply(), usageMetadata: undefined },
        ),
    ]);
    const a = read(result);
    assert.equal(a.apiEquivalentCostUsd, 0.000549);
    assert.equal(a.costCoverage, blocked ? 'whole' : 'partial');
    assert.equal(a.outcome, blocked ? 'model_refused' : 'invalid_response');
  }
});

test('a missing finish is uncertain, a present other reason has a known zero bill, safety bills input only', async () => {
  for (const [reason, outcome, cost, paid, coverage] of [
    [null, 'invalid_response', null, null, 'partial'],
    ['NEW_END', 'invalid_response', 0, 0, 'whole'],
    ['SAFETY', 'model_refused', 0.000267, null, 'whole'],
    ['MAX_TOKENS', 'limit_exceeded', 0.000417, null, 'whole'],
    ['CONTINUATION', 'limit_exceeded', 0.000417, null, 'whole'],
    ['SPII', 'model_refused', 0, 0, 'whole'],
  ] as const) {
    const message = reply([], reason);
    const { result } = await exercise([
      () => Response.json(reason === null ? { ...message, candidates: [{}] } : message),
    ]);
    const a = read(result);
    assert.deepEqual(
      [a.outcome, a.apiEquivalentCostUsd, a.amountPaidUsd, a.costCoverage],
      [outcome, cost, paid, coverage],
    );
    assert.equal(a.usage?.outputTokens, 10);
    assert.equal(a.billableUsage.outputTokens, cost === 0.000417 ? 10 : 0);
  }
  const inputOnly = read(
    (
      await exercise([
        () =>
          Response.json(
            reply([], 'SAFETY', {
              promptTokenCount: 80,
              cachedContentTokenCount: 30,
            }),
          ),
      ])
    ).result,
  );
  assert.equal(inputOnly.apiEquivalentCostUsd, 0.000192);
  assert.equal(inputOnly.costCoverage, 'whole');
});

test('an overrun is accounted and marked even if the remaining counters are missing', async () => {
  for (const [native, minimum] of [
    [{ ...usage, toolUsePromptTokenCount: 21, totalTokenCount: 111 }, 0.49189875],
    [{ ...usage, thoughtsTokenCount: 32762, totalTokenCount: 32869 }, 0.49191],
    [{ promptTokenCount: 101 }, 0.49189875],
  ] as const) {
    const { reports, requests, result, answer } = await exercise([
      () => Response.json(reply([first('a')], 'STOP', native)),
    ]);
    assert.equal(read(result).outcome, 'invalid_response');
    assert.equal(reports[0]!.detail, 'reservation_exceeded');
    assert.ok(reports[0]!.spentUsd! >= minimum);
    assert.equal(answer.requests?.[0]?.exceeded, true);
    assert.equal(requests.length, 2);
  }
});

test('unexpected rates debit at least the reserve, stop and leave a gap in the standard subtotal', async () => {
  for (const [tier, minimum] of [
    ['priority', 0.885411],
    ['future', 0.885411],
    ['flex', 0.491895],
  ] as const) {
    const { result, reports } = await exercise([
      () => Response.json(reply([verdict], 'STOP', { ...usage, serviceTier: tier })),
    ]);
    const a = read(result);
    assert.equal(a.outcome, 'invalid_response');
    assert.equal(a.costCoverage, 'partial');
    assert.equal(a.billableUsage.inputTokens, 100);
    assert.equal(a.apiEquivalentCostUsd, null);
    assert.equal(a.amountPaidUsd, null);
    assert.ok(reports[0]!.spentUsd! >= minimum - 1e-12);
  }
});

test('a count alone costs zero. A further response fits only with its entire reservation', async () => {
  for (const [job, network] of [
    [0.491894, 1],
    [0.492311, 3],
    [0.492313, 4],
  ] as const) {
    const { requests, result } = await exercise([round1, () => Response.json(reply())], {
      request: { limits: { ...LIMITS, budgetUsd: { job } } },
    });
    assert.equal(requests.length, network);
    if (network === 4) assert.equal(result.status, 'finished');
    else {
      assert.equal(result.status, 'blocked');
      assert.equal(result.cause, 'budget_exceeded');
      assert.equal(read(result).apiEquivalentCostUsd, network === 1 ? 0 : 0.000417);
    }
  }
});

test('no count or interrupted count never reaches generation', async () => {
  for (const count of [
    () => Response.json({ totalTokens: '100' }),
    () => {
      throw new Error('connection');
    },
    http(429, 'RESOURCE_EXHAUSTED'),
  ]) {
    const { result, requests } = await exercise([], { count });
    assert.equal(requests.length, 1);
    assert.equal(read(result).amountPaidUsd, 0);
  }
});

test('402 stops without a host mark and only typed 503 can try another API model', async () => {
  for (const [status, code, cause] of [
    [402, 'RESOURCE_EXHAUSTED', 'credit_exhausted'],
    [402, 'OTHER', 'invalid_response'],
    [429, 'RESOURCE_EXHAUSTED', 'rate_limited'],
    [503, 'OTHER', 'invalid_response'],
    [401, '', 'authentication_failed'],
    [403, '', 'authentication_failed'],
    [400, 'INVALID_ARGUMENT', 'invalid_response'],
    [499, '', 'interrupted'],
    [504, '', 'interrupted'],
    [503, 'UNAVAILABLE', null],
  ] as const) {
    const { result, subscriptions, answer, requests } = await exercise(
      [http(status, code), () => Response.json(reply([verdict], 'STOP', usage, carbon))],
      {
        unmarked: status === 402 && code === 'RESOURCE_EXHAUSTED',
        request: { profiles: [google(), google(carbon)] },
      },
    );
    assert.equal(subscriptions, 0);
    assert.equal(requests.length, cause ? 2 : 4);
    assert.equal(answer.switches.length, cause ? 0 : 1);
    assert.equal(result.attempts[0]?.amountPaidUsd, 0);
    if (cause) {
      assert.equal(result.status, 'blocked');
      assert.equal(result.cause, cause);
    } else {
      assert.equal(result.status, 'finished');
      assert.equal(answer.switches[0]?.kind, 'model');
    }
  }
});

test('error text never diagnoses a credential failure or a precondition', async () => {
  const bad = { reason: 'API_KEY_INVALID' };
  for (const [code, details, detail] of [
    ['INVALID_ARGUMENT', [bad], 'request_rejected'],
    ['FAILED_PRECONDITION', [], 'provider_precondition'],
    [
      'INVALID_ARGUMENT',
      [{ ...bad, '@type': 'type.googleapis.com/google.rpc.ErrorInfo' }],
      'API_KEY_INVALID',
    ],
  ] as const) {
    const { reports } = await exercise([http(400, code, [...details])]);
    assert.equal(reports[0]!.detail, detail);
  }
});

test('prompt feedback takes precedence over a candidate, unclear blocks never imply a free response', async () => {
  for (const reason of [
    'SAFETY',
    'OTHER',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'IMAGE_SAFETY',
    'BLOCK_REASON_UNSPECIFIED',
    'UNKNOWN',
  ]) {
    const feedback = { promptFeedback: { blockReason: reason }, usageMetadata: usage };
    const known = reason !== 'UNKNOWN' && reason !== 'BLOCK_REASON_UNSPECIFIED';
    const a = read((await exercise([() => Response.json(feedback)])).result);
    assert.equal(a.outcome, known ? 'model_refused' : 'invalid_response');
    assert.equal(a.usage?.inputTokens, 100);
    assert.equal(a.amountPaidUsd, known ? 0 : null);
    const ambiguous = read(
      (await exercise([() => Response.json({ ...reply(), ...feedback })])).result,
    );
    assert.equal(ambiguous.outcome, 'invalid_response');
    assert.equal(ambiguous.costCoverage, 'partial');
  }
});

test('a lost response body preserves the HTTP decision when already known', async () => {
  for (const status of [200, 500]) {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error('broken'));
          },
        }),
        { status },
      );
    const a = read((await exercise([broken])).result);
    assert.equal(a.outcome, 'interrupted');
    assert.equal(a.amountPaidUsd, status === 500 ? 0 : null);
    assert.equal(a.costCoverage, status === 500 ? 'whole' : 'partial');
  }
});

test('a lower tier still preserves earlier standard charges and the exact reported token sum', async () => {
  const { result } = await exercise([
    round1,
    () => Response.json(reply([verdict], 'STOP', { ...usage, serviceTier: 'flex' })),
  ]);
  const a = read(result);
  assert.equal(a.costCoverage, 'partial');
  assert.equal(a.billableUsage.inputTokens, 200);
  assert.equal(a.apiEquivalentCostUsd, 0.000417);
});
