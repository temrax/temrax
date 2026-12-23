// The Claude CLI's diagnostic of one attempt: closed values only, for every way an attempt ends,
// and the early-rejection statement on every report. A fixture launcher, no process, no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeCliProvider, PROBE_DIAGNOSTIC, Secret } from '../src/index.ts';
import type { AttemptRequest, ProbeDiagnostic } from '../src/index.ts';
import { usageForm } from '../src/providers/claude-cli.ts';
import {
  ANTHROPIC_KEY,
  claudeStatus,
  claudeStream,
  EXECUTABLE,
  launcher,
  lines,
  ran,
  WORKDIR,
} from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { releaseFor } from './support/view.ts';

const MODEL = 'example-claude-large';

const request = (fields: Partial<AttemptRequest> = {}): AttemptRequest => ({
  operation: 'review',
  model: MODEL,
  effort: 'high',
  prompt: 'any prompt',
  credential: new Secret(ANTHROPIC_KEY),
  release: releaseFor(WORKDIR),
  ...fields,
});

async function attempt(
  answers: ReturnType<typeof ran>[],
  fields: Partial<AttemptRequest> = {},
  environment: Record<string, string> = {},
) {
  const h = launcher(answers);
  const adapter = claudeCliProvider({
    billing: 'api',
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin', ...environment },
    launch: h.launch,
    maxBudgetUsd: 1,
  });
  return { reported: await adapter.attempt(request(fields)), launches: h.commands.length };
}

const status = ran(JSON.stringify(claudeStatus.api));
const CLEAN = lines([
  { type: 'system', subtype: 'init', model: MODEL },
  {
    type: 'assistant',
    error: 'billing_error',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
  },
  { type: 'result', subtype: 'success', is_error: true, result: 'any wording' },
]);

const NOT_RUN = {
  run: 'not_run',
  exit: 'none',
  errorCode: 'none',
  progress: 'unknown',
  usage: 'unknown',
} as const;

const closed = (diagnostic: ProbeDiagnostic | undefined) => {
  assert.ok(diagnostic !== undefined);
  assert.deepEqual(Object.keys(diagnostic), Object.keys(PROBE_DIAGNOSTIC));
  for (const [name, values] of Object.entries(PROBE_DIAGNOSTIC))
    assert.ok(
      (values as readonly string[]).includes(diagnostic[name as keyof ProbeDiagnostic]),
      name,
    );
};

test('without a budget the subscription runs with no limit of its own and no API call starts', async () => {
  const arguments_ = async (billing: 'api' | 'subscription', maxBudgetUsd: number) => {
    const h = launcher([ran(JSON.stringify(claudeStatus[billing])), ran('')]);
    const adapter = claudeCliProvider({
      billing,
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin' },
      launch: h.launch,
      maxBudgetUsd,
      personalHost: personalHost(['anthropic']),
    });
    const credential = billing === 'api' ? new Secret(ANTHROPIC_KEY) : null;
    const { outcome } = await adapter.attempt(request({ credential }));
    return { outcome, calls: h.commands.map(({ args }) => args) };
  };
  const subscription = await arguments_('subscription', 0);
  assert.equal(subscription.calls.length, 2);
  assert.ok(!subscription.calls[1]!.includes('--max-budget-usd'));
  const limited = await arguments_('subscription', 10);
  assert.equal(limited.calls[1]![limited.calls[1]!.indexOf('--max-budget-usd') + 1], '10.000000');
  const api = await arguments_('api', 0);
  assert.deepEqual([api.outcome, api.calls.length], ['limit_exceeded', 0]);
  for (const budget of [-1, Number.NaN, Infinity])
    await assert.rejects(arguments_('subscription', budget), /claude-cli: budget/u);
});

test('diagnostic: the clean rejection and the 100/50-token credit stream differ only in usage and the statement', async () => {
  const clean = await attempt([status, ran(CLEAN, { code: 1 })]);
  assert.equal(clean.reported.outcome, 'credit_exhausted');
  assert.equal(clean.reported.rejectedBeforeInference, true);
  assert.deepEqual(clean.reported.diagnostic, {
    authentication: 'matched',
    run: 'failed',
    exit: 'nonzero',
    errorCode: 'billing_error',
    progress: 'none',
    usage: 'absent',
  });
  // The credit stream of the fixtures reports 100 input and 50 output tokens: still a credit
  // exhaustion as an attempt, but no statement of a rejection before inference.
  const worked = await attempt([status, ran(claudeStream(MODEL, 'credit'), { code: 1 })]);
  assert.equal(worked.reported.outcome, 'credit_exhausted');
  assert.equal(worked.reported.rejectedBeforeInference, false);
  assert.deepEqual(worked.reported.diagnostic, {
    ...clean.reported.diagnostic,
    usage: 'positive',
  });
});

test('diagnostic: a completed run, another error code, an unknown code and an unreadable stream', async () => {
  const completed = await attempt([status, ran(claudeStream(MODEL, 'success'))]);
  assert.equal(completed.reported.rejectedBeforeInference, false);
  assert.deepEqual(completed.reported.diagnostic, {
    authentication: 'matched',
    run: 'completed',
    exit: 'zero',
    errorCode: 'none',
    progress: 'observed',
    usage: 'positive',
  });
  for (const [end, code] of [
    ['server', 'server_error'],
    ['rate', 'rate_limit'],
    ['auth', 'authentication_failed'],
    ['invalid', 'invalid_request'],
  ] as const) {
    const { reported } = await attempt([status, ran(claudeStream(MODEL, end), { code: 1 })]);
    assert.equal(reported.diagnostic?.errorCode, code, end);
    assert.equal(reported.rejectedBeforeInference, false, end);
  }
  // A code outside the list is `other`, never a billing reason; the code's text is not copied.
  const odd = CLEAN.replace('billing_error', 'a-new-code-text');
  const other = await attempt([status, ran(odd, { code: 1 })]);
  assert.equal(other.reported.outcome, 'invalid_response');
  assert.equal(other.reported.diagnostic?.errorCode, 'other');
  assert.ok(!JSON.stringify(other.reported.diagnostic).includes('a-new-code-text'));
  const garbled = await attempt([status, ran('{broken', { code: 1 })]);
  assert.deepEqual(garbled.reported.diagnostic, {
    authentication: 'matched',
    run: 'failed',
    exit: 'nonzero',
    errorCode: 'none',
    progress: 'unknown',
    usage: 'unknown',
  });
  const killed = await attempt([status, ran('', { code: null, aborted: true })]);
  assert.equal(killed.reported.diagnostic?.exit, 'none');
  assert.equal(killed.reported.diagnostic?.run, 'failed');
  const unstarted = await attempt([status, ran('', { started: false, code: null })]);
  assert.deepEqual(unstarted.reported.diagnostic, { authentication: 'matched', ...NOT_RUN });
  for (const case_ of [completed, other, garbled, killed, unstarted])
    closed(case_.reported.diagnostic);
});

test('diagnostic: an attempt that never reached the run names the authentication check only', async () => {
  const mismatch = await attempt([ran(JSON.stringify(claudeStatus.subscription))]);
  assert.equal(mismatch.launches, 1);
  assert.equal(mismatch.reported.modelCall, false);
  assert.equal(mismatch.reported.rejectedBeforeInference, false);
  assert.deepEqual(mismatch.reported.diagnostic, { authentication: 'mismatch', ...NOT_RUN });
  const before = [
    await attempt([], { model: 'Not A Model' }),
    await attempt([], {}, { ANTHROPIC_CUSTOM_HEADERS: 'x-example: 1' }),
    await attempt([], { credential: null }),
    await attempt([ran('', { started: false, code: null })]),
    await attempt([ran('', { aborted: true, code: null })]),
  ];
  for (const { reported } of before) {
    assert.equal(reported.modelCall, false);
    assert.equal(reported.rejectedBeforeInference, false);
    assert.deepEqual(reported.diagnostic, { authentication: 'not_run', ...NOT_RUN });
  }
});

test('usage forms: absent, zero, positive, invalid, unknown', () => {
  const result = (usage?: unknown) => ({
    type: 'result',
    ...(usage === undefined ? {} : { usage }),
  });
  assert.equal(usageForm(undefined), 'unknown');
  assert.equal(usageForm(result()), 'absent');
  assert.equal(usageForm(result({ input_tokens: 0, output_tokens: 0 })), 'zero');
  // Labels beside the counters: strings that are no digit strings, null and booleans (M1.A1d).
  assert.equal(
    usageForm(
      result({
        input_tokens: 0,
        output_tokens: 0,
        server_tool_use: { web_search_requests: 0 },
        service_tier: 'standard',
      }),
    ),
    'zero',
  );
  // A field beside the counters counts too: any number above zero is work.
  assert.equal(
    usageForm(
      result({ input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 1 } }),
    ),
    'positive',
  );
  assert.equal(
    usageForm(
      result({
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1 },
      }),
    ),
    'positive',
  );
  for (const invalid of [
    null,
    'none',
    { input_tokens: 0 },
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 'x' },
    { input_tokens: 0, output_tokens: 0, cache_creation: 'x' },
    { input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: -1 } },
    { input_tokens: 0, output_tokens: 0, cache_creation: null },
    { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: -1 } },
    { input_tokens: 0, output_tokens: 0, service_tier: 1.5 },
    { input_tokens: 0, output_tokens: 0, speed: '12' },
    { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: '0' } },
  ])
    assert.equal(usageForm(result(invalid)), 'invalid', JSON.stringify(invalid));
  // Twins of the three pinned cases of the known cache counters: counts and an object read as zero.
  for (const twin of [
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
    { input_tokens: 0, output_tokens: 0, cache_creation: {} },
    { input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0 } },
  ])
    assert.equal(usageForm(result(twin)), 'zero', JSON.stringify(twin));
  // Fields the reader does not know: a string of letters, null or a boolean is a label.
  for (const labels of [
    { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 'unreadable' } },
    { input_tokens: 0, output_tokens: 0, server_tool_use: [0, 'x'] },
    { input_tokens: 0, output_tokens: 0, nested: { service_tier: 'standard' } },
    { input_tokens: 0, output_tokens: 0, speed: 'fast', fallback_credit: null, flag: true },
  ])
    assert.equal(usageForm(result(labels)), 'zero', JSON.stringify(labels));
});

test('a report says whether a model call started: the run that started, yes; one that did not start, no', async () => {
  assert.equal((await attempt([status, ran(CLEAN, { code: 1 })])).reported.modelCall, true);
  assert.equal(
    (await attempt([status, ran('', { started: false, code: null })])).reported.modelCall,
    false,
  );
});
