// Independent totals in microdollars. The input rate here is 3.75, the cache
// read rate 0.15 and the output rate 15. No production pricing helper is used.
import assert from 'node:assert/strict';
import test from 'node:test';
import { call, carbon, exercise, first, google, reply, usage, verdict } from './support/google.ts';
import { LIMITS } from './support/jobs.ts';

const budget = (job: number) => ({ request: { limits: { ...LIMITS, budgetUsd: { job } } } });
const generation =
  (prompt: number, output: number, parts: unknown[] = [verdict]) =>
  () =>
    Response.json(
      reply(parts, 'STOP', {
        promptTokenCount: prompt,
        candidatesTokenCount: output,
        totalTokenCount: prompt + output,
      }),
    );

test('higher input survives parallel and sequential reads at its reported price', async () => {
  // All counts are 100. Costs are 390, 465 and 570. Enough remains for
  // the third reservation of 491895 only if the earlier charges are used.
  const { answer, result, requests, reports } = await exercise(
    [
      generation(100, 1, [first('a'), call('b')]),
      generation(116, 2, [first('c')]),
      generation(140, 3),
    ],
    budget(0.492751),
  );
  assert.equal(result.status, 'finished');
  assert.equal(result.operation, 'review');
  assert.equal(result.verdictLine, 'VERDICT: APPROVE');
  assert.equal(requests.length, 6);
  assert.equal(result.attempts[0]!.apiEquivalentCostUsd, 0.001425);
  assert.deepEqual(result.attempts[0]!.usage, {
    inputTokens: 356,
    outputTokens: 6,
    cachedInputTokens: 0,
  });
  assert.ok(Math.abs(reports[0]!.spentUsd! - 0.001425) < 1e-12);
  assert.deepEqual(
    answer.requests!.map((r) => [
      r.countedInput,
      r.billableInput,
      r.exceeded,
      Math.round(r.accountBeforeUsd * 1e6),
    ]),
    [
      [100, 100, false, 0],
      [100, 116, true, 390],
      [100, 140, true, 855],
    ],
  );
});

test('a higher tool input includes cache reads and is settled exactly once', async () => {
  const { answer, result, reports } = await exercise([
    () =>
      Response.json(
        reply([verdict], 'STOP', {
          ...usage,
          toolUsePromptTokenCount: 21,
          totalTokenCount: 111,
        }),
      ),
  ]);
  // 71 fresh + 30 hits + 10 output, rounded up from 420.75.
  assert.equal(result.status, 'finished');
  assert.equal(reports[0]!.spentUsd, 0.000421);
  assert.equal(answer.requests![0]!.billableInput, 101);
  assert.equal(answer.requests![0]!.exceeded, true);
});

test('the next count cannot authorize an unaffordable generation after input drift', async () => {
  // 108 * 3.75 + 15 = 420. The next generation needs another 491895.
  const { requests, result, reports } = await exercise(
    [generation(108, 1, [first('a')]), generation(100, 1)],
    budget(0.492314),
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.cause, 'budget_exceeded');
  assert.equal(requests.length, 3);
  assert.equal(reports[0]!.spentUsd, 0.00042);
});

test('a response at the ceiling may finish, an over-budget response cannot answer or request a read', async () => {
  // The second preflight fits at 390 + 491895. Actual spend is
  // 390 + 108 * 3.75 + 32768 * 15 = 492315 microdollars.
  for (const [ceiling, parts] of [
    [0.492315, [verdict]],
    [0.492314, [verdict]],
    [0.492314, [first('b')]],
  ] as const) {
    const { result, requests, reports, subscriptions } = await exercise(
      [generation(100, 1, [first('a')]), generation(108, 32768, [...parts])],
      budget(ceiling),
    );
    assert.equal(result.attempts[0]!.apiEquivalentCostUsd, 0.492315);
    assert.equal(requests.length, 4);
    assert.equal(subscriptions, 0);
    if (ceiling === 0.492315) {
      assert.equal(result.status, 'finished');
    } else {
      assert.equal(result.status, 'blocked');
      assert.equal(result.cause, 'budget_exceeded');
      assert.equal(reports[0]!.budgetReached, true);
      assert.equal(reports[0]!.text, null);
    }
  }
});

test('rounding billed microdollars cannot move an exact total over the ceiling', async () => {
  // The second response costs 491977.5 microdollars, rounded up to 491978.
  const { result, reports } = await exercise(
    [generation(100, 1, [first('a')]), generation(122, 32768)],
    budget(0.492368),
  );
  assert.equal(reports[0]!.spentUsd, 0.492368);
  assert.equal(result.status, 'finished');
});

test('a paid attempt before model fallback leaves exactly the remaining microdollars', async () => {
  // 100 * 3.75 + 6 * 15 = 465 before the free 503. On the second model
  // a count of 100 reserves 655860. 108 * 5 + 32768 * 20 costs 655900.
  for (const ceiling of [0.656365, 0.656364, 0.6563649]) {
    const { result, requests, reports, answer } = await exercise(
      [
        generation(100, 6, [first('a')]),
        () => Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 }),
        () =>
          Response.json(
            reply(
              [verdict],
              'STOP',
              {
                promptTokenCount: 108,
                candidatesTokenCount: 32768,
                totalTokenCount: 32876,
              },
              carbon,
            ),
          ),
      ],
      { request: { ...budget(ceiling).request, profiles: [google(), google(carbon)] } },
    );
    assert.equal(requests.length, 6);
    assert.equal(answer.switches[0]?.kind, 'model');
    assert.deepEqual(
      reports.map((r) => r.spentUsd),
      [0.000465, 0.6559],
    );
    if (ceiling === 0.656365) {
      assert.equal(result.status, 'finished');
      assert.equal(reports[1]!.outcome, 'completed');
    } else {
      assert.equal(result.status, 'blocked');
      assert.equal(result.cause, 'budget_exceeded');
      assert.equal(reports[1]!.budgetReached, true);
    }
  }
});

test('a count difference never excuses excessive output or inconsistent totals', async () => {
  for (const respond of [
    generation(108, 32769),
    () =>
      Response.json(
        reply([verdict], 'STOP', {
          promptTokenCount: 108,
          candidatesTokenCount: 2,
          totalTokenCount: 109,
        }),
      ),
  ]) {
    const { result, requests } = await exercise([respond]);
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, 'invalid_response');
    assert.equal(requests.length, 2);
  }
});
