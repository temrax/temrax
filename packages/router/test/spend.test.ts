// The job budget inside an API attempt: the adapter that learns its usage only at the end starts
// no model step whose conservative bound passes what the job may still spend, and dispatch hands
// every API attempt what is left of the budget. Expected values are worked out by hand from the
// invented rates below, not from the implementation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog } from '@temrax/pricing';
import { agentsApiProvider, claudeCliProvider, runJob, Secret } from '../src/index.ts';
import type { AttemptRequest, SpendLimit, Transport } from '../src/index.ts';
import { INSTRUCTIONS, STEP_OUTPUT_ALLOWANCE } from '../src/providers/openai-agents-api.ts';
import { spendLimit } from '../src/spend.ts';
import { report } from '../src/types.ts';
import { completedTurn, created, json, noSleep, sse, transport } from './support/agents.ts';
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
const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
// What the model reads before its first step: instructions, function definitions and the prompt.
const PROMPT = 'Review the change.';
const FIRST_CONTEXT =
  bytes(INSTRUCTIONS) + bytes(JSON.stringify(release.functions.definitions)) + bytes(PROMPT);

const openaiRequest = (spend: SpendLimit | undefined): AttemptRequest => ({
  operation: 'review',
  model: 'example-gpt-large',
  effort: 'high',
  prompt: PROMPT,
  credential: new Secret(OPENAI_KEY),
  release,
  spend,
});

const readCall = {
  type: 'function_call',
  call_id: 'call-1',
  turn_id: 'turn-1',
  name: 'read_file',
  arguments: '{"path":"src/example.ts"}',
};

// Text events the model shows before its function call.
const shown = (id: string, size: number) => ({
  type: 'agent.session.turn.output_text.delta',
  event_id: id,
  delta: 'w'.repeat(size),
});

const api = (before: Record<string, unknown>[] = [], usage?: Record<string, unknown>) => {
  const t = transport(() =>
    sse([
      created('example-gpt-large'),
      ...before,
      {
        type: 'agent.session.requires_action',
        session: { required_actions: [readCall], ...(usage === undefined ? {} : { usage }) },
      },
      ...completedTurn('example-gpt-large').slice(1),
    ]),
  );
  const adapter = agentsApiProvider({
    transport: t.handler,
    sleep: noSleep,
    limits: { usagePolls: 1, usagePollMs: 0 },
  });
  return { ...t, adapter };
};
const toolResults = (requests: { body?: unknown }[]) =>
  requests.filter((item) => JSON.stringify(item.body ?? '').includes('tool_result')).length;

// One US dollar per input token and nothing for output: the bound in dollars is the input bound
// in tokens, which is the byte count of what the model reads, summed over its steps.
const perInputToken = (remainingUsd: number): SpendLimit => ({
  remainingUsd,
  inputPerMillion: 1_000_000,
  outputPerMillion: 0,
});
const perOutputToken = (remainingUsd: number): SpendLimit => ({
  remainingUsd,
  inputPerMillion: 0,
  outputPerMillion: 1_000_000,
});

test('spend limit: the highest input-side and output-side rate of an entry', () => {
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
  // Below the threshold: input 2, cached 0.1, 30-minute write 2.5 (the 12-hour write 5 is never
  // requested); output 10, reasoning 12. At or above it: 4, 0.2, 6 (not 7); output 15.
  assert.deepEqual(spendLimit(entries.models['example-gpt-tiered']!, 1.5), {
    remainingUsd: 1.5,
    inputPerMillion: 2.5,
    outputPerMillion: 12,
    above: { thresholdTokens: 200_000, inputPerMillion: 6, outputPerMillion: 15 },
  });
  // An ordinary or prompt-threshold rate above the long-context rates stays in the upper tier: bytes
  // at the threshold do not prove the tokens are.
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

test('openai-agents-api: a step is priced at the tier its context reaches', async () => {
  // The first step reads less than the threshold and costs nothing at the lower tier; the second
  // reads more and costs one dollar per token at the upper tier.
  const tiered = (remainingUsd: number): SpendLimit => ({
    remainingUsd,
    inputPerMillion: 0,
    outputPerMillion: 0,
    above: { thresholdTokens: FIRST_CONTEXT + 1, inputPerMillion: 1_000_000, outputPerMillion: 0 },
  });
  // Half a first context: the first step runs (free below the threshold), the second does not.
  const stopped = api();
  const result = await stopped.adapter.attempt(openaiRequest(tiered(FIRST_CONTEXT / 2)));
  assert.equal(result.budgetReached, true);
  assert.ok(
    stopped.requests.some((item) => item.method === 'POST' && item.url.endsWith('/sessions')),
  );
  assert.equal(toolResults(stopped.requests), 0);
  const open = api();
  assert.equal(
    (await open.adapter.attempt(openaiRequest(tiered(FIRST_CONTEXT * 3)))).outcome,
    'completed',
  );
  // Without the upper tier the same budget of nothing but the first context suffices.
  const flat = api();
  const lower = { remainingUsd: FIRST_CONTEXT, inputPerMillion: 0, outputPerMillion: 0 };
  assert.equal((await flat.adapter.attempt(openaiRequest(lower))).outcome, 'completed');
});

test('openai-agents-api: a repeated event never takes back the reservation of an admitted step', async () => {
  // Step 1 reads the first context; its call is reported at 10 input tokens. Step 2 reads the
  // first context plus call and result; the same event then arrives again with the old report.
  // Step 3 would read step 2's context plus a second call and result, with no report.
  const call = (id: string) => ({ ...readCall, call_id: id });
  const shownCall = bytes(readCall.name) + bytes(readCall.arguments);
  const result = bytes(release.functions.call(readCall.name, readCall.arguments));
  const second = FIRST_CONTEXT + shownCall + result;
  const third = second + shownCall + result;
  const run = async (remainingUsd: number) => {
    const t = transport(() =>
      sse([
        created('example-gpt-large'),
        {
          type: 'agent.session.requires_action',
          session: {
            required_actions: [call('call-1')],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        {
          type: 'agent.session.requires_action',
          session: {
            required_actions: [call('call-1')],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: 'agent.session.requires_action', session: { required_actions: [call('call-2')] } },
        ...completedTurn('example-gpt-large').slice(1),
      ]),
    );
    const adapter = agentsApiProvider({
      transport: t.handler,
      sleep: noSleep,
      limits: { usagePolls: 1, usagePollMs: 0 },
    });
    const report = await adapter.attempt(openaiRequest(perInputToken(remainingUsd)));
    return { report, results: toolResults(t.requests) };
  };
  // The report replaces step 1 (10), steps 2 and 3 are still reserved: one dollar short stops
  // before step 3.
  const short = await run(10 + second + third - 1);
  assert.equal(short.report.budgetReached, true);
  assert.equal(short.results, 1);
  const enough = await run(10 + second + third);
  assert.equal(enough.report.outcome, 'completed');
  assert.equal(enough.results, 2);
});

test('openai-agents-api: usage reported before a function result replaces a higher estimate', async () => {
  // 1.5 first contexts stop the second step on the estimate alone (an earlier case); reported usage
  // of 10 input tokens for the first step leaves room for it.
  const reported = api([], { input_tokens: 10, output_tokens: 0 });
  const done = await reported.adapter.attempt(openaiRequest(perInputToken(FIRST_CONTEXT * 1.5)));
  assert.equal(done.outcome, 'completed');
  assert.equal(toolResults(reported.requests), 1);
  // A report above the estimate never raises it, and a report without counts changes nothing.
  for (const usage of [{ input_tokens: 10_000_000, output_tokens: 0 }, { status: 'pending' }]) {
    const other = api([], usage);
    const result = await other.adapter.attempt(openaiRequest(perInputToken(FIRST_CONTEXT * 1.5)));
    assert.equal(result.budgetReached, true);
  }
});

// One reservation per model response. The provider announces each response it starts with
// `agent.session.in_progress`; a response may make several function calls and the next response
// runs only when every call has its result. At one dollar per input token the bound is the sum of
// the contexts of the reserved responses, each the byte count of what that response reads.
const callNamed = (id: string) => ({ ...readCall, call_id: id });
const RESUMED = { type: 'agent.session.in_progress', session: { status: 'in_progress' } };
// What one answered call adds to the context: the call the model showed and its result.
const PER_CALL =
  bytes(readCall.name) +
  bytes(readCall.arguments) +
  bytes(release.functions.call(readCall.name, readCall.arguments));
const waitingFor = (ids: string[], usage?: Record<string, unknown>) => ({
  type: 'agent.session.requires_action',
  session: {
    status: 'requires_action',
    required_actions: ids.map(callNamed),
    ...(usage === undefined ? {} : { usage }),
  },
});
const streamed = async (events: Record<string, unknown>[], spend: SpendLimit) => {
  const t = transport(() =>
    sse([created('example-gpt-large'), ...events, ...completedTurn('example-gpt-large').slice(1)]),
  );
  const adapter = agentsApiProvider({
    transport: t.handler,
    sleep: noSleep,
    limits: { usagePolls: 1, usagePollMs: 0 },
  });
  const result = await adapter.attempt(openaiRequest(spend));
  return { result, results: toolResults(t.requests) };
};

test('openai-agents-api: the calls of one announced response reserve one step', async () => {
  // Response 1 reads the first context and makes two calls; response 2 reads both calls and
  // results. Bound: FIRST_CONTEXT + (FIRST_CONTEXT + 2 * PER_CALL).
  const events = [RESUMED, waitingFor(['call-1', 'call-2']), RESUMED];
  const need = FIRST_CONTEXT + (FIRST_CONTEXT + 2 * PER_CALL);
  const enough = await streamed(events, perInputToken(need));
  assert.equal(enough.result.outcome, 'completed');
  assert.equal(enough.result.budgetReached, undefined);
  assert.equal(enough.results, 2);
  // One dollar less: the first result raises the reservation of response 2 to FIRST_CONTEXT +
  // PER_CALL, the second would raise it past the budget.
  const short = await streamed(events, perInputToken(need - 1));
  assert.equal(short.result.outcome, 'limit_exceeded');
  assert.equal(short.result.budgetReached, true);
  assert.equal(short.results, 1);
  // Without the announcement every result reserves a step of its own, as before: the same budget
  // that let the announced response finish stops the unannounced one after one result.
  const unannounced = await streamed([waitingFor(['call-1', 'call-2'])], perInputToken(need));
  assert.equal(unannounced.result.budgetReached, true);
  assert.equal(unannounced.results, 1);
  const perCall = FIRST_CONTEXT + (FIRST_CONTEXT + PER_CALL) + (FIRST_CONTEXT + 2 * PER_CALL);
  const covered = await streamed([waitingFor(['call-1', 'call-2'])], perInputToken(perCall));
  assert.equal(covered.result.outcome, 'completed');
  // An announcement that comes only after the first call does not change that for the attempt.
  const late = await streamed(
    [waitingFor(['call-1']), RESUMED, waitingFor(['call-2']), RESUMED],
    perInputToken(need),
  );
  assert.equal(late.result.budgetReached, true);
  assert.equal(late.results, 1);
});

test('openai-agents-api: calls a waiting response adds later raise its one reservation', async () => {
  // The model shows its first call, gets its result, then shows a second call of the same
  // response: still one reservation for the response that follows.
  const events = [RESUMED, waitingFor(['call-1']), waitingFor(['call-1', 'call-2']), RESUMED];
  const need = FIRST_CONTEXT + (FIRST_CONTEXT + 2 * PER_CALL);
  const enough = await streamed(events, perInputToken(need));
  assert.equal(enough.result.outcome, 'completed');
  assert.equal(enough.results, 2);
  const short = await streamed(events, perInputToken(need - 1));
  assert.equal(short.result.budgetReached, true);
  assert.equal(short.results, 1);
});

test('openai-agents-api: every announced response needs a reservation of its own', async () => {
  // Response 2 starts after the first result and makes the second call: response 3 reads both.
  const events = [RESUMED, waitingFor(['call-1']), RESUMED, waitingFor(['call-2']), RESUMED];
  const need = FIRST_CONTEXT + (FIRST_CONTEXT + PER_CALL) + (FIRST_CONTEXT + 2 * PER_CALL);
  const enough = await streamed(events, perInputToken(need));
  assert.equal(enough.result.outcome, 'completed');
  assert.equal(enough.results, 2);
  const short = await streamed(events, perInputToken(need - 1));
  assert.equal(short.result.budgetReached, true);
  assert.equal(short.results, 1);
});

test('openai-agents-api: a usage report keeps the reservation of a response not yet started', async () => {
  // One dollar per output token, nothing for input: a reservation is one output allowance, and a
  // shown call costs its bytes. After the first result the bound is the first response's allowance,
  // the first call and response 2's allowance. A report of 10 output tokens then replaces the
  // finished step (10 plus one allowance as margin), not response 2's allowance; the second call
  // adds its bytes and raises response 2's reservation by nothing.
  const shownCall = bytes(readCall.name) + bytes(readCall.arguments);
  const events = [
    RESUMED,
    waitingFor(['call-1']),
    waitingFor(['call-1', 'call-2'], { input_tokens: 0, output_tokens: 10 }),
    RESUMED,
  ];
  const need = 10 + 2 * STEP_OUTPUT_ALLOWANCE + shownCall;
  const enough = await streamed(events, perOutputToken(need));
  assert.equal(enough.result.outcome, 'completed');
  assert.equal(enough.results, 2);
  const short = await streamed(events, perOutputToken(need - 1));
  assert.equal(short.result.budgetReached, true);
  assert.equal(short.results, 1);
});

test('openai-agents-api: a raised reservation is priced at the tier its context reaches', async () => {
  // Free below the threshold, one dollar per token at or above it. The first context and the
  // reservation after one result stay below it; the raise after the second result reaches it, so
  // the whole reservation costs its full context at the upper tier.
  const threshold = FIRST_CONTEXT + 2 * PER_CALL;
  const tiered = (remainingUsd: number): SpendLimit => ({
    remainingUsd,
    inputPerMillion: 0,
    outputPerMillion: 0,
    above: { thresholdTokens: threshold, inputPerMillion: 1_000_000, outputPerMillion: 0 },
  });
  const events = [RESUMED, waitingFor(['call-1']), waitingFor(['call-1', 'call-2']), RESUMED];
  const enough = await streamed(events, tiered(threshold));
  assert.equal(enough.result.outcome, 'completed');
  const short = await streamed(events, tiered(threshold - 1));
  assert.equal(short.result.budgetReached, true);
  assert.equal(short.results, 1);
});

test('openai-agents-api: a budget that allows no first step makes no request at all', async () => {
  const h = api();
  const result = await h.adapter.attempt(openaiRequest(perInputToken(FIRST_CONTEXT - 1)));
  assert.equal(result.outcome, 'limit_exceeded');
  assert.equal(result.budgetReached, true);
  assert.equal(h.requests.length, 0);
});

test('openai-agents-api: the step after a function call starts only within the budget', async () => {
  // Room for the first step only: the second step reads the first context again plus the call
  // and its result, so its bound passes 1.5 times the first context.
  const stopped = api();
  const result = await stopped.adapter.attempt(openaiRequest(perInputToken(FIRST_CONTEXT * 1.5)));
  assert.equal(result.outcome, 'limit_exceeded');
  assert.equal(result.budgetReached, true);
  assert.equal(toolResults(stopped.requests), 0);
  assert.ok(stopped.requests.some((item) => JSON.stringify(item.body ?? '').includes('cancel')));
  assert.ok(stopped.requests.some((item) => item.method === 'DELETE'));

  // Twin with room for both steps: the result is sent and the turn completes.
  const open = api();
  const completed = await open.adapter.attempt(openaiRequest(perInputToken(FIRST_CONTEXT * 3)));
  assert.equal(completed.outcome, 'completed');
  assert.equal(completed.budgetReached, undefined);
  assert.equal(toolResults(open.requests), 1);

  // Without a spend limit nothing is bounded inside the attempt.
  const free = api();
  assert.equal((await free.adapter.attempt(openaiRequest(undefined))).outcome, 'completed');
});

test('openai-agents-api: each step reserves its hidden output allowance', async () => {
  // One allowance fits the first step; the second needs a second allowance plus the shown call.
  const stopped = api();
  const result = await stopped.adapter.attempt(
    openaiRequest(perOutputToken(STEP_OUTPUT_ALLOWANCE * 2)),
  );
  assert.equal(result.budgetReached, true);
  assert.equal(toolResults(stopped.requests), 0);
  const open = api();
  const completed = await open.adapter.attempt(
    openaiRequest(perOutputToken(STEP_OUTPUT_ALLOWANCE * 2 + 100)),
  );
  assert.equal(completed.outcome, 'completed');
});

test('openai-agents-api: text shown before a function call counts as output and context', async () => {
  // Without text the second step fits in two allowances plus 100 (previous case). 500 shown bytes
  // do not.
  const stopped = api([shown('evt-1', 500)]);
  const result = await stopped.adapter.attempt(
    openaiRequest(perOutputToken(STEP_OUTPUT_ALLOWANCE * 2 + 100)),
  );
  assert.equal(result.budgetReached, true);
  assert.equal(toolResults(stopped.requests), 0);
  // The same text read by the next step counts as input as well: room for the first context, the
  // second context without the text, but not for the text read again.
  const reread = api([shown('evt-1', 500)]);
  const before = await reread.adapter.attempt(
    openaiRequest(perInputToken(FIRST_CONTEXT * 2 + 2000)),
  );
  assert.equal(before.budgetReached, undefined);
  assert.equal(toolResults(reread.requests), 1);
  const longer = api([shown('evt-1', 5000)]);
  const after = await longer.adapter.attempt(
    openaiRequest(perInputToken(FIRST_CONTEXT * 2 + 2000)),
  );
  assert.equal(after.budgetReached, true);
});

test('openai-agents-api: every text delta and every finished text count in full', async () => {
  const limit = perOutputToken(STEP_OUTPUT_ALLOWANCE * 2 + 700);
  const done = (id: string, size: number, item?: string) => ({
    type: 'agent.session.turn.output_text.done',
    event_id: id,
    ...(item === undefined ? {} : { item_id: item }),
    text: 'w'.repeat(size),
  });
  // 300 bytes of text count 300: the step fits.
  const small = api([shown('evt-1', 300)]);
  assert.equal((await small.adapter.attempt(openaiRequest(limit))).outcome, 'completed');
  // The same 400 bytes as deltas and as finished text count 800.
  const both = api([{ ...shown('evt-1', 400), item_id: 'msg-1' }, done('evt-2', 400, 'msg-1')]);
  assert.equal((await both.adapter.attempt(openaiRequest(limit))).budgetReached, true);
  // Two finished texts without an item id count each.
  const bare = api([done('evt-1', 400), done('evt-2', 400)]);
  assert.equal((await bare.adapter.attempt(openaiRequest(limit))).budgetReached, true);
  // A repeated event counts again.
  const repeated = api([shown('evt-1', 400), shown('evt-1', 400)]);
  assert.equal((await repeated.adapter.attempt(openaiRequest(limit))).budgetReached, true);
});

test('openai-agents-api: under a spend limit a lost event stream ends the attempt', async () => {
  // The stream ends after the session check. The session state then holds an open call, or none;
  // a reopened stream would deliver the call later.
  const lost = (spend: SpendLimit | undefined, pending: unknown[]) => {
    const t = transport(() => sse([created('example-gpt-large')]));
    let reopened = false;
    const handler: Transport = async (url, init) => {
      if (init.method === 'GET' && url.endsWith(SESSION))
        return json({ status: 'in_progress', required_actions: pending });
      if (init.method === 'GET' && url.includes('/events?stream=true') && !reopened) {
        reopened = true;
        return sse([
          { type: 'agent.session.requires_action', session: { required_actions: [readCall] } },
          ...completedTurn('example-gpt-large').slice(1),
        ]);
      }
      return t.handler(url, init);
    };
    const adapter = agentsApiProvider({
      transport: handler,
      sleep: noSleep,
      limits: { usagePolls: 0 },
    });
    return { requests: t.requests, attempt: adapter.attempt(openaiRequest(spend)) };
  };
  // A refusal before the loss stays the outcome and keeps the budget signal.
  const refusedThenLost = transport(() =>
    sse([
      created('example-gpt-large'),
      { type: 'agent.session.turn.output_refusal.done', turn_id: 'turn-1' },
    ]),
  );
  const refusing = agentsApiProvider({
    transport: refusedThenLost.handler,
    sleep: noSleep,
    limits: { usagePolls: 0 },
  });
  const refusal = await refusing.attempt(openaiRequest(perInputToken(FIRST_CONTEXT * 100)));
  assert.equal(refusal.outcome, 'model_refused');
  assert.equal(refusal.budgetReached, true);
  const refusalFree = agentsApiProvider({
    transport: transport(() =>
      sse([
        created('example-gpt-large'),
        { type: 'agent.session.turn.output_refusal.done', turn_id: 'turn-1' },
      ]),
    ).handler,
    sleep: noSleep,
    limits: { usagePolls: 0 },
  });
  assert.equal((await refusalFree.attempt(openaiRequest(undefined))).budgetReached, undefined);

  for (const pending of [[readCall], []]) {
    const limited = lost(perInputToken(FIRST_CONTEXT * 100), pending);
    const stopped = await limited.attempt;
    assert.equal(stopped.outcome, 'limit_exceeded');
    assert.equal(stopped.budgetReached, true);
    assert.equal(toolResults(limited.requests), 0);
    assert.ok(!limited.requests.some((item) => item.url.includes('/events?stream=true')));
    assert.ok(limited.requests.some((item) => item.method === 'DELETE'));
    // Twin without a spend limit: the stream is reopened and the call answered as before.
    const free = lost(undefined, pending);
    assert.equal((await free.attempt).outcome, 'completed');
    assert.equal(toolResults(free.requests), 1);
  }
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
