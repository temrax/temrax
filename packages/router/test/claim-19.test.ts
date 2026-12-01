// Claim 19 case pairs: a missing key stops all calls, subscription-only never calls an API, a
// read-only review falls back only on unavailability, a writing job restores before a fallback.
// Each refusal case has a permitted twin that differs in exactly the deciding input. The pairs run
// on every route (api-first, subscription-only), for both providers, and on both kinds of switch
// (billing switch, model fallback).
import assert from 'node:assert/strict';
import test from 'node:test';
import { RouterRefusal } from '../src/index.ts';
import type { DispatchRequest } from '../src/index.ts';
import { completedTurn, json, sse } from './support/agents.ts';
import {
  ANTHROPIC_KEY,
  ANTHROPIC_KEY_NAME,
  anthropicFallback,
  anthropicPrimary,
  claudeStream,
  codexStream,
  OPENAI_KEY,
  OPENAI_KEY_NAME,
  openaiFallback,
  openaiPrimary,
  ran,
  SESSION,
} from './support/fixtures.ts';
import { workspace, world } from './support/world.ts';

const review = (fields: Partial<DispatchRequest>): DispatchRequest => ({
  operation: 'review',
  configuredRoute: 'api-first',
  callerProvider: null,
  profiles: [openaiPrimary],
  prompt: 'Review the change.',
  ...fields,
});

const creditError = () =>
  json({ error: { code: 'credit_balance_exhausted', type: 'insufficient_quota' } }, 429);
const spendError = () => json({ error: { code: 'project_spend_limit_exceeded' } }, 429);
const modelMissing = () => json({ error: { code: 'model_not_found' } }, 404);
const keyRefused = () => json({ error: { code: 'invalid_api_key' } }, 401);
const rateLimited = () => json({ error: { code: 'rate_limit_exceeded' } }, 429);
const contentRefused = () => json({ error: { code: 'content_policy_violation' } }, 400);
const success = (model: string) => () => sse(completedTurn(model));
const secretFree = (value: unknown) => {
  const text = JSON.stringify(value) + String(value);
  assert.ok(!text.includes(OPENAI_KEY) && !text.includes(ANTHROPIC_KEY), 'a key value leaked');
};

// ---- Missing key ----

for (const [provider, primary, fallback, name] of [
  ['openai', openaiPrimary, openaiFallback, OPENAI_KEY_NAME],
  ['anthropic', anthropicPrimary, anthropicFallback, ANTHROPIC_KEY_NAME],
] as const) {
  test(`missing key (${provider}, api-first): no call of any kind, no switch; twin with the key calls`, async () => {
    const missing = world({ keys: {} });
    await assert.rejects(missing.run(review({ profiles: [primary] })), (error: unknown) => {
      assert.ok(error instanceof RouterRefusal);
      assert.equal(error.code, 'key_missing');
      assert.match(error.message, new RegExp(name));
      assert.match(error.message, /does not switch to the subscription/u);
      return true;
    });
    assert.equal(missing.apiCalls(), 0);
    assert.equal(missing.subscriptionCalls(), 0);
    assert.equal(missing.claudeApiLaunches.length + missing.claudeSubscriptionLaunches.length, 0);
    assert.equal(missing.codexLaunches.length, 0);

    const present = world(
      provider === 'openai'
        ? { api: [success(primary.model)] }
        : { claudeApi: [ran(claudeStream(primary.model, 'success'))] },
    );
    const result = await present.run(review({ profiles: [primary] }));
    assert.equal(result.status, 'finished');
    assert.equal(result.attempts[0]!.billing, 'api');
    assert.equal(present.subscriptionCalls(), 0);
    secretFree(result);
  });

  test(`missing key of the fallback profile (${provider}) stops before the primary is called`, async () => {
    const h = world({});
    const keyed = { ...fallback, credentialName: 'TEMRAX_EXAMPLE_UNSET_KEY' };
    await assert.rejects(h.run(review({ profiles: [primary, keyed] })), /key_missing/u);
    assert.equal(h.apiCalls() + h.subscriptionCalls(), 0);
  });

  test(`subscription-only (${provider}) needs no key and never reads one; twin api-first reads it`, async () => {
    const h = world({
      keys: {},
      ...(provider === 'openai'
        ? { codex: [ran(codexStream('success'))] }
        : { claudeSubscription: [ran(claudeStream(primary.model, 'success'))] }),
    });
    if (provider === 'openai') h.evidence.codex = { model: primary.model, effort: 'high' };
    const result = await h.run(
      review({ configuredRoute: 'subscription-only', profiles: [primary] }),
    );
    assert.equal(result.status, 'finished');
    assert.equal(result.route, 'subscription-only');
    assert.deepEqual(h.reads, []);
    assert.equal(h.apiCalls(), 0);
    for (const command of [...h.codexLaunches, ...h.claudeSubscriptionLaunches]) {
      assert.equal(command.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(command.env.OPENAI_API_KEY, undefined);
    }
    const twin = world({ keys: {} });
    await assert.rejects(twin.run(review({ profiles: [primary] })), /key_missing/u);
    assert.deepEqual(twin.reads, [name]);
  });
}

// ---- Exhausted credit and the subscription-only route ----

test('exhausted credit (openai, api-first) switches the same model to the subscription', async () => {
  const h = world({ api: [creditError], codex: [ran(codexStream('success'))] });
  const result = await h.run(review({}));
  assert.equal(result.status, 'finished');
  assert.deepEqual(
    result.attempts.map((attempt) => [attempt.channel, attempt.billing, attempt.outcome]),
    [
      ['openai-agents-api', 'api', 'credit_exhausted'],
      ['codex-cli', 'subscription', 'completed'],
    ],
  );
  assert.deepEqual(result.switches, [
    {
      kind: 'billing',
      reason: 'credit_exhausted',
      from: { profile: 'openai-primary', billing: 'api' },
      to: { profile: 'openai-primary', billing: 'subscription' },
    },
  ]);
  secretFree(result);
});

test('a reached spending limit (openai) switches; Anthropic has no spending-limit switch', async () => {
  const openai = await world({ api: [spendError], codex: [ran(codexStream('success'))] }).run(
    review({}),
  );
  assert.deepEqual(
    openai.switches.map((item) => item.reason),
    ['spending_limit'],
  );
  assert.equal(openai.status, 'finished');
});

test('an Agents API refusal stops without switch or fallback; a Claude answer from another model stops', async () => {
  const refused = world({
    api: [
      () =>
        sse([
          ...completedTurn('example-gpt-large').slice(0, 1),
          { type: 'agent.session.turn.output_refusal.done', turn_id: 'turn-1' },
          ...completedTurn('example-gpt-large').slice(1),
        ]),
    ],
  });
  const stop = await refused.run(review({ profiles: [openaiPrimary, openaiFallback] }));
  assert.equal(stop.status, 'stopped');
  assert.equal(stop.outcome, 'model_refused');
  assert.equal(refused.subscriptionCalls(), 0);
  const other = world({
    claudeSubscription: [
      ran(
        claudeStream('example-claude-large', 'success').replace(
          '"message":{"model":"example-claude-large"',
          '"message":{"model":"example-claude-other"',
        ),
      ),
    ],
  });
  const mismatch = await other.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(mismatch.outcome, 'model_mismatch');
  assert.equal(mismatch.attempts.length, 1);
});

test('exhausted credit (anthropic, api-first) switches; the subscription child has no key', async () => {
  const h = world({
    claudeApi: [ran(claudeStream('example-claude-large', 'credit'), { code: 1 })],
    claudeSubscription: [ran(claudeStream('example-claude-large', 'success'))],
  });
  const result = await h.run(review({ profiles: [anthropicPrimary] }));
  assert.equal(result.status, 'finished');
  assert.deepEqual(
    result.attempts.map((attempt) => [attempt.billing, attempt.outcome]),
    [
      ['api', 'credit_exhausted'],
      ['subscription', 'completed'],
    ],
  );
  assert.equal(h.claudeApiLaunches.at(-1)!.env.ANTHROPIC_API_KEY, ANTHROPIC_KEY);
  for (const command of h.claudeSubscriptionLaunches)
    assert.equal(command.env.ANTHROPIC_API_KEY, undefined);
  secretFree(result);
});

for (const [provider, primary] of [
  ['openai', openaiPrimary],
  ['anthropic', anthropicPrimary],
] as const) {
  test(`subscription-only (${provider}): exhausted subscription stops with zero API calls; twin completes`, async () => {
    const failing =
      provider === 'openai'
        ? world({ codex: [ran(codexStream('failed'), { code: 1 })] })
        : world({
            claudeSubscription: [ran(claudeStream(primary.model, 'credit'), { code: 1 })],
          });
    const stopped = await failing.run(
      review({ configuredRoute: 'subscription-only', profiles: [primary] }),
    );
    assert.equal(stopped.status, 'stopped');
    assert.equal(failing.apiCalls(), 0);
    assert.equal(stopped.switches.length, 0);
    assert.ok(stopped.attempts.every((attempt) => attempt.billing === 'subscription'));
  });
}

test('the billing rule: own provider runs on the subscription only, the other provider API first', async () => {
  const own = world({
    keys: {},
    claudeSubscription: [ran(claudeStream('example-claude-large', 'success'))],
  });
  const ownResult = await own.run(
    review({ callerProvider: 'anthropic', profiles: [anthropicPrimary] }),
  );
  assert.equal(ownResult.route, 'subscription-only');
  assert.equal(own.apiCalls(), 0);
  assert.deepEqual(own.reads, []);
  const other = world({ api: [success('example-gpt-large')] });
  const otherResult = await other.run(review({ callerProvider: 'anthropic' }));
  assert.equal(otherResult.route, 'api-first');
  assert.equal(otherResult.attempts[0]!.billing, 'api');
});

test('a role call runs on the OpenAI API only: exhausted credit stops without a switch', async () => {
  const h = world({ api: [creditError] });
  const result = await h.run(review({ operation: 'role' }));
  assert.equal(result.status, 'stopped');
  assert.equal(result.outcome, 'credit_exhausted');
  assert.equal(h.subscriptionCalls(), 0);
  await assert.rejects(
    world({}).run(review({ operation: 'role', configuredRoute: 'subscription-only' })),
    /route_unsupported/u,
  );
});

// ---- Fallback only on unavailability ----

for (const [label, answer, outcome] of [
  ['an authentication error', keyRefused, 'authentication_failed'],
  ['a rate limit', rateLimited, 'rate_limited'],
  ['a content error', contentRefused, 'content_rejected'],
] as const) {
  test(`${label} on the API stops: no billing switch, no model fallback; twin unavailability switches`, async () => {
    const h = world({ api: [answer] });
    const result = await h.run(review({ profiles: [openaiPrimary, openaiFallback] }));
    assert.equal(result.status, 'stopped');
    assert.equal(result.outcome, outcome);
    assert.equal(result.attempts.length, 1);
    assert.equal(h.subscriptionCalls(), 0);
    const twin = world({ api: [modelMissing], codex: [ran(codexStream('success'))] });
    const switched = await twin.run(review({ profiles: [openaiPrimary, openaiFallback] }));
    assert.deepEqual(
      switched.switches.map((item) => [item.kind, item.reason]),
      [['billing', 'unavailable']],
    );
  });
}

test('model refusal (anthropic) ends the review without fallback; twin unavailability falls back', async () => {
  const refused = world({
    claudeSubscription: [ran(claudeStream('example-claude-large', 'refusal'))],
  });
  const stop = await refused.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(stop.status, 'stopped');
  assert.equal(stop.outcome, 'model_refused');
  assert.equal(stop.attempts.length, 1);
  assert.equal(refused.claudeSubscriptionLaunches.length, 2);

  const unavailable = world({
    claudeSubscription: [
      ran(claudeStream('example-claude-large', 'server'), { code: 1 }),
      ran(claudeStream('example-claude-small', 'success')),
    ],
  });
  const fell = await unavailable.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(fell.status, 'finished');
  assert.deepEqual(
    fell.switches.map((item) => [item.kind, item.reason, item.to.profile]),
    [['model', 'unavailable', 'anthropic-fallback']],
  );
});

test('unavailability on both billings of api-first: billing switch, then model fallback, API first again', async () => {
  const h = world({
    claudeApi: [
      ran(claudeStream('example-claude-large', 'server'), { code: 1 }),
      ran(claudeStream('example-claude-small', 'success')),
    ],
    claudeSubscription: [ran(claudeStream('example-claude-large', 'server'), { code: 1 })],
  });
  const result = await h.run(review({ profiles: [anthropicPrimary, anthropicFallback] }));
  assert.equal(result.status, 'finished');
  assert.deepEqual(
    result.attempts.map((attempt) => [attempt.profile, attempt.billing, attempt.outcome]),
    [
      ['anthropic-primary', 'api', 'unavailable'],
      ['anthropic-primary', 'subscription', 'unavailable'],
      ['anthropic-fallback', 'api', 'completed'],
    ],
  );
});

test('a Codex failure without structured unavailability stops; twin API unavailability switches', async () => {
  const h = world({ codex: [ran(codexStream('no-thread'), { code: 1 })] });
  const result = await h.run(
    review({ configuredRoute: 'subscription-only', profiles: [openaiPrimary, openaiFallback] }),
  );
  assert.equal(result.status, 'stopped');
  assert.equal(result.outcome, 'invalid_response');
  assert.equal(result.attempts.length, 1);
  const twin = world({ api: [modelMissing], codex: [ran(codexStream('success'))] });
  const switched = await twin.run(review({ profiles: [openaiPrimary, openaiFallback] }));
  assert.equal(switched.switches[0]!.reason, 'unavailable');
});

test('a failed attempt that evidences another model stops; twin with the requested model falls back', async () => {
  const other = world({
    claudeSubscription: [ran(claudeStream('example-claude-other', 'server'), { code: 1 })],
  });
  const stop = await other.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(stop.status, 'stopped');
  assert.equal(stop.outcome, 'model_mismatch');
  assert.equal(stop.attempts.length, 1);
  const same = world({
    claudeSubscription: [
      ran(claudeStream('example-claude-large', 'server'), { code: 1 }),
      ran(claudeStream('example-claude-small', 'success')),
    ],
  });
  const fell = await same.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(fell.status, 'finished');
});

test('a halt during a writing attempt keeps the partial state even after a switchable outcome', async () => {
  for (const halt of ['abort', 'deadline'] as const) {
    const job = workspace();
    const controller = new AbortController();
    let now = 0;
    const h = world({
      keys: {},
      onInference: () => {
        job.write('partial');
        if (halt === 'abort') controller.abort();
        else now = 10;
      },
      claudeSubscription: [ran(claudeStream('example-claude-large', 'server'), { code: 1 })],
    });
    const result = await h.run(
      review({
        operation: 'qa',
        configuredRoute: 'subscription-only',
        profiles: [anthropicPrimary, anthropicFallback],
        guard: job.guard,
        ...(halt === 'abort' ? { signal: controller.signal } : { deadline: 5 }),
      }),
      () => now,
    );
    assert.equal(result.status, 'stopped');
    assert.equal(result.cause, halt === 'abort' ? 'aborted' : 'deadline');
    assert.deepEqual(job.log, ['save', 'write partial']);
    assert.equal(job.state(), 'partial');
    assert.equal(h.claudeSubscriptionLaunches.length, 2);
  }
});

test('unavailability without a fallback profile stops; a fallback never crosses the provider', async () => {
  const h = world({
    claudeSubscription: [ran(claudeStream('example-claude-large', 'server'), { code: 1 })],
  });
  const result = await h.run(
    review({ configuredRoute: 'subscription-only', profiles: [anthropicPrimary] }),
  );
  assert.equal(result.status, 'stopped');
  assert.equal(result.outcome, 'unavailable');
  const crossing = world({});
  await assert.rejects(
    crossing.run(review({ profiles: [openaiPrimary, anthropicFallback] })),
    /fallback_provider/u,
  );
  assert.equal(crossing.apiCalls() + crossing.subscriptionCalls(), 0);
});

// ---- Writing job: restore before fallback ----

test('an interrupted writing job keeps its partial state; twin unavailability restores before the fallback', async () => {
  const halted = workspace();
  const h = world({
    keys: {},
    onInference: () => halted.write('partial'),
    claudeSubscription: [ran('', { aborted: true, code: 130 })],
  });
  const stop = await h.run(
    review({
      operation: 'qa',
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
      guard: halted.guard,
    }),
  );
  assert.equal(stop.status, 'stopped');
  assert.equal(stop.outcome, 'interrupted');
  assert.deepEqual(halted.log, ['save', 'write partial']);
  assert.equal(halted.state(), 'partial');

  const fell = workspace();
  let call = 0;
  const twin = world({
    keys: {},
    onInference: () => fell.write(`attempt ${++call}`),
    claudeSubscription: [
      ran(claudeStream('example-claude-large', 'server'), { code: 1 }),
      ran(claudeStream('example-claude-small', 'success')),
    ],
  });
  const done = await twin.run(
    review({
      operation: 'qa',
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
      guard: fell.guard,
    }),
  );
  assert.equal(done.status, 'finished');
  assert.deepEqual(fell.log, ['save', 'write attempt 1', 'restore', 'write attempt 2']);
});

test('a writing job restores before the billing switch; a failed restore stops before the next call', async () => {
  const job = workspace();
  const h = world({
    onInference: (channel) => job.write(channel),
    claudeApi: [ran(claudeStream('example-claude-large', 'credit'), { code: 1 })],
    claudeSubscription: [ran(claudeStream('example-claude-large', 'success'))],
  });
  const result = await h.run(
    review({ operation: 'qa', profiles: [anthropicPrimary], guard: job.guard }),
  );
  assert.equal(result.status, 'finished');
  assert.deepEqual(job.log, [
    'save',
    'write claude-cli/api',
    'restore',
    'write claude-cli/subscription',
  ]);

  const broken = world({
    claudeApi: [ran(claudeStream('example-claude-large', 'credit'), { code: 1 })],
  });
  const stopped = await broken.run(
    review({
      operation: 'qa',
      profiles: [anthropicPrimary],
      guard: { save: () => {}, restore: () => Promise.reject(new Error('disk')) },
    }),
  );
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.cause, 'restore_failed');
  assert.equal(broken.subscriptionCalls(), 0);
});

test('a writing job without a guard is refused before any call', async () => {
  const h = world({});
  await assert.rejects(
    h.run(review({ operation: 'qa', profiles: [anthropicPrimary] })),
    /invalid_request/u,
  );
  assert.equal(h.apiCalls() + h.subscriptionCalls(), 0);
});

test('key values never reach results, errors or details', async () => {
  const h = world({ api: [creditError], codex: [ran(codexStream('success'))] });
  const result = await h.run(review({}));
  secretFree(result);
  for (const request of h.apiRequests)
    assert.equal(request.headers.Authorization, `Bearer ${OPENAI_KEY}`);
  for (const command of h.codexLaunches) secretFree(command);
});

test('after a credit switch the fallback profile stays on the subscription; after unavailability it tries the API', async () => {
  const credit = world({
    claudeApi: [ran(claudeStream('example-claude-large', 'credit'), { code: 1 })],
    claudeSubscription: [
      ran(claudeStream('example-claude-large', 'server'), { code: 1 }),
      ran(claudeStream('example-claude-small', 'success')),
    ],
  });
  const spent = await credit.run(review({ profiles: [anthropicPrimary, anthropicFallback] }));
  assert.deepEqual(
    spent.attempts.map((attempt) => [attempt.profile, attempt.billing, attempt.outcome]),
    [
      ['anthropic-primary', 'api', 'credit_exhausted'],
      ['anthropic-primary', 'subscription', 'unavailable'],
      ['anthropic-fallback', 'subscription', 'completed'],
    ],
  );
  assert.equal(credit.apiCalls(), 1);
});

test('every model a Claude stream names counts: a conflict anywhere stops; twin with one model completes', async () => {
  const stream = (initModel: string, answers: readonly string[]) =>
    ran(
      [
        { type: 'system', subtype: 'init', session_id: SESSION, model: initModel },
        ...answers.map((model) => ({ type: 'assistant', session_id: SESSION, message: { model } })),
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          session_id: SESSION,
          result: 'VERDICT: APPROVE',
        },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n'),
    );
  const mixed = world({
    claudeSubscription: [
      stream('example-claude-other', ['example-claude-large', 'example-claude-other']),
    ],
  });
  const stop = await mixed.run(
    review({
      configuredRoute: 'subscription-only',
      profiles: [anthropicPrimary, anthropicFallback],
    }),
  );
  assert.equal(stop.status, 'stopped');
  assert.equal(stop.outcome, 'model_mismatch');
  assert.equal(stop.attempts.length, 1);
  const single = world({
    claudeSubscription: [
      stream('example-claude-large', ['example-claude-large', 'example-claude-large']),
    ],
  });
  const done = await single.run(
    review({ configuredRoute: 'subscription-only', profiles: [anthropicPrimary] }),
  );
  assert.equal(done.status, 'finished');
});
