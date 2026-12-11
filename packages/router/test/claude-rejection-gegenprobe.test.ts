// Counter-test of the Claude CLI's statement that the provider rejected a call before any
// inference: a hand-written table, written from the rule's text before the implementation's
// branches were read. The statement is `true` only when all three hold over the ordered stream:
//
//   - the run failed on the billing code: non-zero exit, a failed result, and the last assistant
//     event carries the structured code `billing_error`;
//   - every event is of an allowed kind (an allow-list): `system` events, the client's own
//     synthetic assistant error messages, and the final `result`; anything else makes it `false`;
//   - usage on the result is absent or zero (valid counters, all zero, cache counters included).
//
// The usage rule (M1.A1d, after capture V1): the counters the usage reader knows (input, output, the
// cache reads and writes, and the two write tiers below `cache_creation`) must be counts when present,
// and `cache_creation` an object. Every other numeric leaf, at any depth, is a counter and must be a
// whole number of zero or more; zero only when all counters are zero. Other strings, null and
// booleans are labels and carry no evidence of work, except a string made only of decimal digits,
// which is a count written as text and makes the usage invalid.
//
// The real adapter runs against a fixture launcher: no process, no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeCliProvider, Secret } from '../src/index.ts';
import type { AttemptRequest } from '../src/index.ts';
import {
  ANTHROPIC_KEY,
  claudeStatus,
  EXECUTABLE,
  launcher,
  lines,
  ran,
  WORKDIR,
} from './support/fixtures.ts';
import { releaseFor } from './support/view.ts';

const MODEL = 'example-claude-large';

const SYSTEM = { type: 'system', subtype: 'init', model: MODEL };
const SYNTHETIC = (code: string) => ({
  type: 'assistant',
  error: code,
  message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
});
const RESULT = (usage?: unknown) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  result: 'any wording',
  ...(usage === undefined ? {} : { usage }),
});
const ZERO = { input_tokens: 0, output_tokens: 0 };
// The usage field of capture V1 (the client's billing rejection before inference), with neutral
// label values: nine counters at zero, three string labels and a null.
const V1_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  service_tier: 'example-tier',
  inference_geo: 'example-region',
  speed: 'example-speed',
  fallback_credit: null,
};

interface Row {
  readonly name: string;
  readonly events: readonly unknown[];
  readonly code?: number;
  readonly expected: boolean;
}

const ROWS: readonly Row[] = [
  // The clean rejection, with usage absent or zero.
  {
    name: 'usage absent',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT()],
    expected: true,
  },
  {
    name: 'usage zero',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT(ZERO)],
    expected: true,
  },
  {
    name: 'usage zero with zero cache counters',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({
        ...ZERO,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      }),
    ],
    expected: true,
  },
  {
    name: 'a second system event',
    events: [SYSTEM, { type: 'system', subtype: 'status' }, SYNTHETIC('billing_error'), RESULT()],
    expected: true,
  },
  // Usage that shows work, or that cannot be read.
  {
    name: 'input tokens above zero',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, input_tokens: 1 })],
    expected: false,
  },
  {
    name: 'output tokens above zero',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, output_tokens: 1 })],
    expected: false,
  },
  {
    name: 'cache reads above zero',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 }),
    ],
    expected: false,
  },
  {
    name: 'cache writes above zero',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_read_input_tokens: 0, cache_creation_input_tokens: 1 }),
    ],
    expected: false,
  },
  {
    name: 'a counter that is no count',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, input_tokens: 'none' })],
    expected: false,
  },
  {
    name: 'a negative counter',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, output_tokens: -1 })],
    expected: false,
  },
  {
    name: 'a usage field without counters',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({})],
    expected: false,
  },
  // Round 1: every counter the usage field carries must be valid, not only the token counters.
  {
    name: 'zero tokens and a nested label that is no digit string',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, server_tool_use: { web_search_requests: 'unreadable' } }),
    ],
    expected: true,
  },
  {
    name: 'zero tokens and a negative nested counter',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, server_tool_use: { web_search_requests: -1 } }),
    ],
    expected: false,
  },
  {
    name: 'zero tokens and a fractional nested counter',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, server_tool_use: { web_search_requests: 0.5 } }),
    ],
    expected: false,
  },
  {
    name: 'zero tokens and a nested counter above zero',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, server_tool_use: { web_search_requests: 1 } }),
    ],
    expected: false,
  },
  {
    name: 'zero tokens and a boolean label',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, iterations: true })],
    expected: true,
  },
  // M1.A1d: the shape of capture V1, with neutral label values.
  {
    name: 'the V1 shape: nine zero counters, three string labels and a null',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT(V1_USAGE)],
    expected: true,
  },
  {
    name: 'the V1 shape with one nested counter above zero',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...V1_USAGE, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } }),
    ],
    expected: false,
  },
  {
    name: 'zero tokens and a label made only of decimal digits',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, speed: '12' })],
    expected: false,
  },
  {
    name: 'zero tokens and a nested digit string',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, server_tool_use: { web_search_requests: '0' } }),
    ],
    expected: false,
  },
  {
    name: 'zero tokens and a label of letters',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, speed: 'standard' })],
    expected: true,
  },
  {
    name: 'zero tokens and a top-level fraction',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, fallback_credit: 0.5 })],
    expected: false,
  },
  {
    name: 'zero tokens and a null label alone',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, fallback_credit: null })],
    expected: true,
  },
  {
    name: 'zero tokens and the same field as a count above zero',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, fallback_credit: 3 })],
    expected: false,
  },
  // The counters the reader knows are never labels.
  {
    name: 'a known cache counter as a string of letters',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_read_input_tokens: 'unreadable' }),
    ],
    expected: false,
  },
  {
    name: 'a known cache counter as null',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_creation_input_tokens: null }),
    ],
    expected: false,
  },
  {
    name: 'twin: both known cache counters at zero',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    ],
    expected: true,
  },
  {
    name: 'the write tiers as a string',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, cache_creation: 'unreadable' })],
    expected: false,
  },
  {
    name: 'the write tiers as null',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT({ ...ZERO, cache_creation: null })],
    expected: false,
  },
  {
    name: 'a known write tier as a boolean',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({ ...ZERO, cache_creation: { ephemeral_5m_input_tokens: false } }),
    ],
    expected: false,
  },
  {
    name: 'twin: the write tiers at zero beside a label',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({
        ...ZERO,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0, tier: 'x' },
      }),
    ],
    expected: true,
  },
  {
    name: 'zero tokens, zero nested counters and the service tier name',
    events: [
      SYSTEM,
      SYNTHETIC('billing_error'),
      RESULT({
        ...ZERO,
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
      }),
    ],
    expected: true,
  },
  // Events outside the allow-list.
  {
    name: 'a streamed text delta',
    events: [
      SYSTEM,
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } },
      },
      SYNTHETIC('billing_error'),
      RESULT(),
    ],
    expected: false,
  },
  {
    name: 'a streamed reasoning delta',
    events: [
      SYSTEM,
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'a' } },
      },
      SYNTHETIC('billing_error'),
      RESULT(),
    ],
    expected: false,
  },
  {
    name: 'an assistant message of the real model',
    events: [
      SYSTEM,
      { type: 'assistant', message: { model: MODEL, content: [{ type: 'text', text: 'a' }] } },
      SYNTHETIC('billing_error'),
      RESULT(),
    ],
    expected: false,
  },
  {
    name: 'a user event',
    events: [
      SYSTEM,
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'a' }] } },
      SYNTHETIC('billing_error'),
      RESULT(),
    ],
    expected: false,
  },
  {
    name: 'tool content in the synthetic message',
    events: [
      SYSTEM,
      {
        type: 'assistant',
        error: 'billing_error',
        message: {
          model: '<synthetic>',
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a' } }],
        },
      },
      RESULT(),
    ],
    expected: false,
  },
  {
    name: 'an event of an unlisted kind',
    events: [SYSTEM, { type: 'rate_limit_event' }, SYNTHETIC('billing_error'), RESULT()],
    expected: false,
  },
  {
    name: 'two results',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT(), RESULT()],
    expected: false,
  },
  // The run did not fail on the billing code.
  {
    name: 'exit zero',
    events: [SYSTEM, SYNTHETIC('billing_error'), RESULT()],
    code: 0,
    expected: false,
  },
  {
    name: 'a result that is no failure',
    events: [SYSTEM, SYNTHETIC('billing_error'), { ...RESULT(), is_error: false }],
    expected: false,
  },
  {
    name: 'no result',
    events: [SYSTEM, SYNTHETIC('billing_error')],
    expected: false,
  },
  {
    name: 'the server error code',
    events: [SYSTEM, SYNTHETIC('server_error'), RESULT()],
    expected: false,
  },
  {
    name: 'an unknown error code',
    events: [SYSTEM, SYNTHETIC('quota_error'), RESULT()],
    expected: false,
  },
  {
    name: 'the billing code on an earlier message only',
    events: [SYSTEM, SYNTHETIC('billing_error'), SYNTHETIC('server_error'), RESULT()],
    expected: false,
  },
];

const request = (): AttemptRequest => ({
  operation: 'review',
  model: MODEL,
  effort: 'high',
  prompt: 'any prompt',
  credential: new Secret(ANTHROPIC_KEY),
  release: releaseFor(WORKDIR),
});

for (const row of ROWS)
  test(`early rejection: ${row.name} → ${row.expected}`, async () => {
    const h = launcher([
      ran(JSON.stringify(claudeStatus.api)),
      ran(lines(row.events), { code: row.code ?? 1 }),
    ]);
    const adapter = claudeCliProvider({
      billing: 'api',
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin' },
      launch: h.launch,
      maxBudgetUsd: 1,
    });
    const reported = await adapter.attempt(request());
    assert.equal(reported.rejectedBeforeInference, row.expected);
    assert.equal(h.commands.length, 2);
  });
