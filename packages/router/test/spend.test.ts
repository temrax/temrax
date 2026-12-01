// The job budget inside an API attempt: the adapter that learns its usage only at the end starts
// no model step whose conservative bound passes what the job may still spend, and dispatch hands
// every API attempt what is left of the budget. Expected values are worked out by hand from the
// invented rates below, not from the implementation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalog } from '@temrax/pricing';
import { agentsApiProvider, claudeCliProvider, runJob, Secret } from '../src/index.ts';
import type { AttemptRequest, SpendLimit } from '../src/index.ts';
import { INSTRUCTIONS, STEP_OUTPUT_ALLOWANCE } from '../src/providers/openai-agents-api.ts';
import { spendLimit } from '../src/spend.ts';
import { report } from '../src/types.ts';
import { completedTurn, created, noSleep, sse, transport } from './support/agents.ts';
import {
  ANTHROPIC_KEY,
  claudeStatus,
  claudeStream,
  EXECUTABLE,
  launcher,
  OPENAI_KEY,
  ran,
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

const api = () => {
  const t = transport(() =>
    sse([
      created('example-gpt-large'),
      { type: 'agent.session.requires_action', session: { required_actions: [readCall] } },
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
  assert.deepEqual(spendLimit(entries.models['example-gpt-tiered']!, 1.5), {
    remainingUsd: 1.5,
    inputPerMillion: 7,
    outputPerMillion: 15,
  });
  assert.deepEqual(spendLimit(entries.models['example-claude-tiered']!, 0.5), {
    remainingUsd: 0.5,
    inputPerMillion: 6.5,
    outputPerMillion: 22.5,
  });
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
  const perOutputToken = (remainingUsd: number): SpendLimit => ({
    remainingUsd,
    inputPerMillion: 0,
    outputPerMillion: 1_000_000,
  });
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
