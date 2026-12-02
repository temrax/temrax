// The three shipped adapters against stub CLIs and a stub transport. Several cases carry over the
// source billing module's cases (named "source:").
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentsApiProvider,
  claudeCliProvider,
  codexArgs,
  codexConfig,
  GLOB_DEPTH,
  decide,
  ProviderRegistry,
  Secret,
} from '../src/index.ts';
import type { AttemptRequest, ModelEvidence, Transport } from '../src/index.ts';
import { classifyClaude, claudeUsage, modelRefused } from '../src/providers/claude-cli.ts';
import { classifyCodex } from '../src/providers/codex-cli.ts';
import { limitOutcome, serverEvents, statusOutcome } from '../src/providers/openai-agents-api.ts';
import {
  completedTurn,
  created,
  functions,
  json,
  noSleep,
  sse,
  transport,
  usage,
} from './support/agents.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  ANTHROPIC_KEY,
  claudeStatus,
  claudeStream,
  codexStream,
  EXECUTABLE,
  launcher,
  lines,
  OPENAI_KEY,
  ran,
  SESSION,
  THREAD,
  WORKDIR,
} from './support/fixtures.ts';
import { releaseFor } from './support/view.ts';

const request = (fields: Partial<AttemptRequest> = {}): AttemptRequest => ({
  operation: 'review',
  model: 'example-claude-large',
  effort: 'high',
  prompt: 'Review the change.',
  credential: null,
  release: releaseFor(WORKDIR),
  ...fields,
});

const claude = (
  billing: 'api' | 'subscription',
  answers: ReturnType<typeof ran>[],
  environment = {},
) => {
  const h = launcher(answers);
  const adapter = claudeCliProvider({
    billing,
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin', ...environment },
    launch: h.launch,
    maxBudgetUsd: 5,
  });
  return { ...h, adapter };
};

// ---- claude-cli ----

test('claude-cli: API billing sets only its key; the status check precedes inference (source: API success)', async () => {
  const h = claude(
    'api',
    [ran(JSON.stringify(claudeStatus.api)), ran(claudeStream('example-claude-large', 'success'))],
    {
      ANTHROPIC_AUTH_TOKEN: 'inherited-token',
      CLAUDE_CODE_OAUTH_TOKEN: 'inherited-oauth',
      OPENAI_API_KEY: 'inherited-openai',
      TEMRAX_EXAMPLE_OTHER_KEY: 'inherited-other',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
      DISABLE_PROMPT_CACHING: '1',
      KEEP_CONTEXT: 'same',
    },
  );
  const result = await h.adapter.attempt(request({ credential: new Secret(ANTHROPIC_KEY) }));
  assert.equal(result.outcome, 'completed');
  assert.equal(result.evidencedModel, 'example-claude-large');
  assert.equal(result.text, 'VERDICT: APPROVE');
  assert.deepEqual(h.commands[0]!.args.slice(-3), ['auth', 'status', '--json']);
  assert.equal(h.commands[1]!.args[0], '--print');
  for (const command of h.commands)
    assert.deepEqual(command.env, {
      PATH: '/usr/bin',
      KEEP_CONTEXT: 'same',
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    });
  assert.equal(h.commands[1]!.input, 'Review the change.');
});

test('claude-cli: the subscription child gets no key and must show the subscription login', async () => {
  const h = claude(
    'subscription',
    [
      ran(JSON.stringify(claudeStatus.subscription)),
      ran(claudeStream('example-claude-large', 'success')),
    ],
    {
      ANTHROPIC_API_KEY: 'inherited-key',
    },
  );
  assert.equal((await h.adapter.attempt(request())).outcome, 'completed');
  for (const command of h.commands) assert.equal(command.env.ANTHROPIC_API_KEY, undefined);
});

test('claude-cli: a status that is not the required billing starts no inference (source: authentication failure)', async () => {
  for (const [billing, status] of [
    ['api', claudeStatus.subscription],
    ['subscription', claudeStatus.api],
    ['subscription', { ...claudeStatus.subscription, apiProvider: 'bedrock' }],
    ['api', { ...claudeStatus.api, apiKeySource: 'apiKeyHelper' }],
  ] as const) {
    const h = claude(billing, [ran(JSON.stringify(status))]);
    const result = await h.adapter.attempt(
      request({ credential: billing === 'api' ? new Secret(ANTHROPIC_KEY) : null }),
    );
    assert.equal(result.outcome, 'authentication_failed');
    assert.equal(h.commands.length, 1);
  }
  const garbled = claude('api', [ran('not json')]);
  assert.equal(
    (await garbled.adapter.attempt(request({ credential: new Secret(ANTHROPIC_KEY) }))).outcome,
    'authentication_failed',
  );
  const absent = claude('api', [ran('', { started: false, code: null })]);
  assert.equal(
    (await absent.adapter.attempt(request({ credential: new Secret(ANTHROPIC_KEY) }))).outcome,
    'invalid_response',
  );
  assert.throws(
    () =>
      claudeCliProvider({
        billing: 'api',
        executable: EXECUTABLE,
        environment: {},
        launch: launcher([]).launch,
        maxBudgetUsd: 1,
        operations: ['review', 'role'],
      }),
    /operations/u,
  );
  assert.equal(classifyClaude(ran('', { started: false, aborted: true })).outcome, 'interrupted');
});

test('claude-cli: a foreign endpoint or custom headers are refused (source: foreign endpoints fail)', async () => {
  for (const environment of [
    { ANTHROPIC_BASE_URL: 'https://gateway.example.com' },
    { ANTHROPIC_CUSTOM_HEADERS: 'x-example: 1' },
  ]) {
    const h = claude('api', [], environment);
    const result = await h.adapter.attempt(request({ credential: new Secret(ANTHROPIC_KEY) }));
    assert.equal(result.outcome, 'authentication_failed');
    assert.equal(h.commands.length, 0);
  }
  const official = claude(
    'api',
    [ran(JSON.stringify(claudeStatus.api)), ran(claudeStream('example-claude-large', 'success'))],
    {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    },
  );
  assert.equal(
    (await official.adapter.attempt(request({ credential: new Secret(ANTHROPIC_KEY) }))).outcome,
    'completed',
  );
  assert.equal(official.commands[1]!.env.ANTHROPIC_BASE_URL, undefined);
});

test('claude-cli: only the structured error code of a failing run classifies it, never the text (source)', () => {
  const failing = (end: Parameters<typeof claudeStream>[1]) =>
    classifyClaude(ran(claudeStream('m', end), { code: 1 }));
  assert.equal(failing('credit').outcome, 'credit_exhausted');
  assert.equal(failing('server').outcome, 'unavailable');
  assert.equal(failing('rate').outcome, 'rate_limited');
  assert.equal(failing('auth').outcome, 'authentication_failed');
  assert.equal(failing('invalid').outcome, 'content_rejected');
  // The same events in a run that exits 0 or whose result is not an error do not count.
  assert.equal(
    classifyClaude(ran(claudeStream('m', 'credit'), { code: 0 })).outcome,
    'invalid_response',
  );
  // A billing text without the code is no credit exhaustion.
  const text = lines([
    {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Credit balance is too low' }] },
    },
    { type: 'result', is_error: true, result: 'Credit balance is too low' },
  ]);
  assert.equal(classifyClaude(ran(text, { code: 1 })).outcome, 'invalid_response');
  // An earlier billing error followed by another error does not count.
  const later = lines([
    { type: 'assistant', error: 'billing_error' },
    { type: 'assistant', error: 'unknown' },
    { type: 'result', is_error: true },
  ]);
  assert.equal(classifyClaude(ran(later, { code: 1 })).outcome, 'invalid_response');
});

test('claude-cli: refusal outranks every other end; abort, deadline, budget and malformed output', () => {
  assert.equal(
    classifyClaude(ran(claudeStream('m', 'refusal'), { code: 1 })).outcome,
    'model_refused',
  );
  assert.ok(modelRefused([{ type: 'stream_event', event: { delta: { stop_reason: 'refusal' } } }]));
  assert.equal(classifyClaude(ran('', { aborted: true, code: 130 })).outcome, 'interrupted');
  assert.equal(classifyClaude(ran('', { expired: true, code: 124 })).outcome, 'limit_exceeded');
  assert.equal(
    classifyClaude(ran('{"type":"system"}\n{broken', { code: 0 })).outcome,
    'invalid_response',
  );
  const budget = lines([{ type: 'result', subtype: 'error_max_budget_usd', is_error: true }]);
  assert.equal(classifyClaude(ran(budget, { code: 1 })).outcome, 'limit_exceeded');
});

test('claude-cli: cache reads and writes join the input; the write split maps to the two tiers (source: cache usage)', () => {
  assert.deepEqual(
    claudeUsage({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
    }),
    {
      input_tokens: 140,
      output_tokens: 5,
      input_tokens_details: {
        cached_tokens: 100,
        cache_write_tokens: 30,
        cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 10 },
      },
    },
  );
  assert.equal(claudeUsage({ output_tokens: 5 }), null);
  assert.deepEqual(claudeUsage({ input_tokens: 1, output_tokens: 2 }), {
    input_tokens: 1,
    output_tokens: 2,
  });
});

test('claude-cli: wrong options and argument forms are refused before any launch', async () => {
  assert.throws(
    () =>
      claudeCliProvider({
        billing: 'api',
        executable: 'claude',
        environment: {},
        launch: launcher([]).launch,
        maxBudgetUsd: 1,
      }),
    /absolute/u,
  );
  const h = claude('api', []);
  for (const fields of [{ model: '--settings' }, { effort: 'ultra' }])
    assert.equal(
      (await h.adapter.attempt(request({ ...fields, credential: new Secret(ANTHROPIC_KEY) })))
        .outcome,
      'invalid_response',
    );
  const mismatched = claude('api', []);
  assert.equal((await mismatched.adapter.attempt(request())).outcome, 'authentication_failed');
  assert.equal(h.commands.length + mismatched.commands.length, 0);
});

// ---- codex-cli ----

const codex = (
  answers: ReturnType<typeof ran>[],
  evidence: ModelEvidence | null = { model: 'example-gpt-large', effort: 'high' },
) => {
  const h = launcher(answers);
  const asked: string[] = [];
  const adapter = codexCliProvider({
    executable: EXECUTABLE,
    environment: {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'inherited',
      CODEX_API_KEY: 'inherited',
      TEMRAX_EXAMPLE_OPENAI_KEY: 'inherited',
      KEEP: '1',
    },
    launch: h.launch,
    modelEvidence: async (thread) => {
      asked.push(thread);
      return evidence;
    },
  });
  return { ...h, adapter, asked };
};

test('codex-cli: direct launcher, subscription login, no key variable, own argument vector', async () => {
  const h = codex([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
  const result = await h.adapter.attempt(request({ model: 'example-gpt-large' }));
  assert.equal(result.outcome, 'completed');
  assert.equal(result.evidencedModel, 'example-gpt-large');
  assert.deepEqual(result.usage, {
    input_tokens: 100,
    output_tokens: 50,
    input_tokens_details: { cached_tokens: 20 },
  });
  assert.deepEqual(h.commands[0]!.args, ['login', 'status', '-c', 'forced_login_method="chatgpt"']);
  assert.deepEqual(
    h.commands[1]!.args,
    codexArgs(WORKDIR, 'example-gpt-large', 'high', {
      deny: [],
      denyNames: ['.git', '.env*', '*.pem', '*.key', 'id_*'],
    }),
  );
  assert.equal(h.commands[1]!.executable, EXECUTABLE);
  for (const command of h.commands) assert.deepEqual(command.env, { PATH: '/usr/bin', KEEP: '1' });
  assert.deepEqual(h.asked, [THREAD]);
  const args = h.commands[1]!.args;
  assert.ok(args.includes('approval_policy="never"') && args.includes('web_search="disabled"'));
  assert.ok(!args.includes('-s') && !args.includes('--sandbox'));
});

test('codex-cli: the login decides by exit code only, whatever either stream says', async () => {
  // Passes: exit 0 under the forced ChatGPT login, the status on stdout or (0.167.1) on stderr,
  // or no text at all.
  for (const status of [
    ran('Logged in using ChatGPT'),
    ran('', { stderr: 'Logged in using ChatGPT' }),
    ran(''),
  ]) {
    const h = codex([status, ran(codexStream('success'))]);
    assert.equal(
      (await h.adapter.attempt(request({ model: 'example-gpt-large' }))).outcome,
      'completed',
    );
    assert.equal(h.commands.length, 2);
  }
  // Starts nothing: a non-zero exit, even with a status text that reads like a ChatGPT login (the
  // real client ends 1 for an API-key login under the forced login, for no login, and for a
  // missing home).
  for (const status of [
    ran('Logged in using ChatGPT', { code: 1 }),
    ran('', { code: 1, stderr: 'Logged in using ChatGPT' }),
    ran('', { code: 1, stderr: 'Not logged in' }),
    ran('', {
      code: 1,
      stderr: 'ChatGPT login is required, but an API key is currently being used.',
    }),
    ran('', {
      code: 1,
      stderr: 'Error loading configuration: CODEX_HOME points to a missing path',
    }),
    ran('', { code: null }),
  ]) {
    const h = codex([status]);
    assert.equal(
      (await h.adapter.attempt(request({ model: 'example-gpt-large' }))).outcome,
      'authentication_failed',
    );
    assert.equal(h.commands.length, 1);
  }
  const unstarted = codex([ran('', { started: false, code: null })]);
  assert.equal(
    (await unstarted.adapter.attempt(request({ model: 'example-gpt-large' }))).outcome,
    'invalid_response',
  );
  assert.equal(unstarted.commands.length, 1);
});

test('codex-cli: the profile is an allow-list on every platform, with the subscription forced', () => {
  const args = codexArgs('/work/checkout', 'example-gpt-large', 'high', {
    deny: ['/srv/keys', 'C:\\keys\\example'],
    denyNames: ['.git', '.env*'],
  });
  const values = args.filter((_, index) => args[index - 1] === '-c');
  const profile = values.find((value) => value.startsWith('permissions.temrax_review='));
  assert.equal(
    profile,
    'permissions.temrax_review={network={enabled=false},filesystem={":minimal"="read",' +
      `"glob_scan_max_depth"=${GLOB_DEPTH},":workspace_roots"={"."="read","**/.git"="deny",` +
      '"**/.git/**"="deny","**/.env*"="deny","**/.env*/**"="deny"},"/srv/keys"="deny",' +
      '"C:\\\\keys\\\\example"="deny"}}',
  );
  // No `:root` grant and no built-in profile to inherit one from.
  assert.ok(!args.some((value) => value.includes(':root') || value.includes('extends')));
  for (const value of [
    'default_permissions="temrax_review"',
    'forced_login_method="chatgpt"',
    'windows.sandbox="mxc"',
    'windows.allow_mxc=true',
    'include_permissions_instructions=false',
    'include_environment_context=false',
    'features={apps=false,plugins=false,hooks=false,browser_use=false,browser_use_external=false,' +
      'in_app_browser=false,computer_use=false,multi_agent=false,multi_agent_v2=false,memories=false,view_image=false,image_generation=false}',
    'approval_policy="never"',
    'web_search="disabled"',
  ])
    assert.ok(values.includes(value), value);
  assert.deepEqual(codexConfig({ deny: [], denyNames: [] }).slice(0, 2), [
    '-c',
    'forced_login_method="chatgpt"',
  ]);
  assert.ok(args.includes('--strict-config') && !args.includes('--sandbox'));
});

test('codex-cli: a completed attempt reports the tool calls of its session record, not of the stream', async () => {
  const calls = [
    { tool: 'command', input: 'cat candidate/a.txt', exitCode: 0, output: 'text a\n' },
    { tool: 'command', input: 'cat /x/b.txt', exitCode: 1, output: 'Permission denied' },
  ];
  // The stream reports one command only; the record has both, and only the record counts.
  const stream = lines([
    { type: 'thread.started', thread_id: THREAD },
    {
      type: 'item.completed',
      item: { type: 'command_execution', command: 'cat candidate/a.txt', exit_code: 0 },
    },
    { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ]);
  const h = codex([ran(''), ran(stream)], {
    model: 'example-gpt-large',
    effort: 'high',
    toolCalls: calls,
  });
  const result = await h.adapter.attempt(request({ model: 'example-gpt-large' }));
  assert.equal(result.outcome, 'completed');
  assert.equal(h.adapter.toolTrace, true);
  assert.deepEqual(result.toolCalls, calls);
  // Without a record there is no trace, and the attempt is a model mismatch.
  const none = codex([ran(''), ran(stream)], null);
  const missing = await none.adapter.attempt(request({ model: 'example-gpt-large' }));
  assert.equal(missing.outcome, 'model_mismatch');
  assert.equal(missing.toolCalls, undefined);
});

test('codex-cli: a key on the request is refused before any start', async () => {
  const keyed = codex([]);
  assert.equal(
    (
      await keyed.adapter.attempt(
        request({ model: 'example-gpt-large', credential: new Secret(OPENAI_KEY) }),
      )
    ).outcome,
    'authentication_failed',
  );
  assert.equal(keyed.commands.length, 0);
});

test('codex-cli: model evidence decides; text failures never count as unavailability once a thread ran', async () => {
  const other = codex([ran('Logged in using ChatGPT'), ran(codexStream('success'))], {
    model: 'example-gpt-small',
    effort: 'high',
  });
  assert.equal(
    (await other.adapter.attempt(request({ model: 'example-gpt-large' }))).outcome,
    'model_mismatch',
  );
  const effort = codex([ran('Logged in using ChatGPT'), ran(codexStream('success'))], {
    model: 'example-gpt-large',
    effort: 'low',
  });
  assert.equal(
    (await effort.adapter.attempt(request({ model: 'example-gpt-large' }))).outcome,
    'model_mismatch',
  );
  assert.equal(
    classifyCodex(ran(codexStream('failed'), { code: 1 })).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(ran(codexStream('no-thread'), { code: 1 })).report.outcome,
    'invalid_response',
  );
  assert.equal(
    classifyCodex(ran('', { started: false, code: null })).report.outcome,
    'invalid_response',
  );
  assert.equal(
    classifyCodex(ran('', { started: false, expired: true })).report.outcome,
    'limit_exceeded',
  );
  assert.equal(classifyCodex(ran('not json')).report.outcome, 'invalid_response');
  assert.equal(
    classifyCodex(ran(lines([{ type: 'thread.started', thread_id: 'x' }]))).report.outcome,
    'invalid_response',
  );
});

// ---- openai-agents-api ----

const api = (create: () => Response) => {
  const t = transport(create);
  const adapter = agentsApiProvider({
    transport: t.handler,
    sleep: noSleep,
    limits: { usagePolls: 1, usagePollMs: 0 },
  });
  return { ...t, adapter };
};
const openaiRequest = (fields: Partial<AttemptRequest> = {}) =>
  request({ model: 'example-gpt-large', credential: new Secret(OPENAI_KEY), ...fields });

test('openai-agents-api: a completed turn, the key only in the Authorization header, the session deleted', async () => {
  const h = api(() => sse(completedTurn('example-gpt-large')));
  const result = await h.adapter.attempt(openaiRequest());
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'VERDICT: APPROVE');
  assert.deepEqual(result.usage, usage);
  const [create] = h.requests;
  assert.equal(create!.headers.Authorization, `Bearer ${OPENAI_KEY}`);
  assert.ok(!JSON.stringify(create!.body).includes(OPENAI_KEY));
  assert.deepEqual((create!.body as { environment: unknown }).environment, { type: 'none' });
  assert.ok(h.requests.some((item) => item.method === 'DELETE' && item.url.endsWith(SESSION)));
});

test('openai-agents-api: every function call is answered once with its read function', async () => {
  const action = {
    type: 'function_call',
    call_id: 'call-1',
    turn_id: 'turn-1',
    name: 'read_file',
    arguments: '{"path":"src/example.ts"}',
  };
  const h = api(() =>
    sse([
      created('example-gpt-large'),
      { type: 'agent.session.requires_action', session: { required_actions: [action, action] } },
      ...completedTurn('example-gpt-large').slice(1),
    ]),
  );
  assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
  const results = h.requests.filter((item) =>
    JSON.stringify(item.body ?? '').includes('tool_result'),
  );
  assert.equal(results.length, 1);
  assert.match(JSON.stringify(results[0]!.body), /1: export const example = 2;/u);
});

// The live Agents API sends a call's arguments as a JSON object, not as JSON text.
test('openai-agents-api: arguments as a JSON object are read like JSON text; another shape is refused', async () => {
  const answered = async (given: unknown) => {
    const action = {
      type: 'function_call',
      call_id: 'call-1',
      turn_id: 'turn-1',
      name: 'read_file',
      arguments: given,
    };
    const h = api(() =>
      sse([
        created('example-gpt-large'),
        { type: 'agent.session.requires_action', session: { required_actions: [action] } },
        ...completedTurn('example-gpt-large').slice(1),
      ]),
    );
    assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
    const results = h.requests.filter((item) =>
      JSON.stringify(item.body ?? '').includes('tool_result'),
    );
    assert.equal(results.length, 1);
    return JSON.stringify(results[0]!.body);
  };
  assert.match(await answered({ path: 'src/example.ts' }), /1: export const example = 2;/u);
  assert.match(await answered('{"path":"src/example.ts"}'), /1: export const example = 2;/u);
  for (const given of [['src/example.ts'], 7, true])
    assert.match(await answered(given), /refused: invalid arguments/u, JSON.stringify(given));
});

// A value too deeply nested to write as text refuses that one call; the next call is answered.
test('openai-agents-api: deeply nested arguments refuse their call only; the attempt goes on', async () => {
  const depth = 20000;
  const deep = `${'['.repeat(depth)}${']'.repeat(depth)}`;
  const call = (id: string, args: string) =>
    `{"type":"function_call","call_id":"${id}","turn_id":"turn-1","name":"read_file","arguments":${args}}`;
  const events = [
    `data: ${JSON.stringify(created('example-gpt-large'))}`,
    `data: {"type":"agent.session.requires_action","session":{"required_actions":[${call('call-1', `{"path":${deep}}`)},${call('call-2', '{"path":"src/example.ts"}')}]}}`,
    ...completedTurn('example-gpt-large')
      .slice(1)
      .map((event) => `data: ${JSON.stringify(event)}`),
  ];
  const h = api(
    () =>
      new Response(events.map((line) => `${line}\n\n`).join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
  );
  assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
  const results = h.requests
    .filter((item) => JSON.stringify(item.body ?? '').includes('tool_result'))
    .map((item) => JSON.stringify(item.body));
  assert.equal(results.length, 2);
  assert.match(results[0]!, /refused: invalid arguments/u);
  assert.match(results[1]!, /1: export const example = 2;/u);
});

test('openai-agents-api: another model, effort or tool set stops before any function call', async () => {
  for (const event of [
    created('example-gpt-small'),
    created('example-gpt-large', 'low'),
    created('example-gpt-large', 'high', [{ type: 'function', name: 'list_files' }]),
  ]) {
    const h = api(() => sse([event, { type: 'agent.session.turn.completed', usage }]));
    const result = await h.adapter.attempt(openaiRequest());
    assert.ok(['model_mismatch', 'invalid_response'].includes(result.outcome), result.outcome);
  }
});

test('openai-agents-api: error answers classify by status and structured code only', () => {
  assert.equal(statusOutcome(429, { code: 'credit_balance_exhausted' }), 'credit_exhausted');
  assert.equal(statusOutcome(429, { code: 'insufficient_quota' }), 'credit_exhausted');
  assert.equal(statusOutcome(429, { type: 'insufficient_quota' }), 'rate_limited');
  assert.equal(statusOutcome(429, { code: 'organization_spend_limit_exceeded' }), 'spending_limit');
  assert.equal(
    statusOutcome(429, { code: 'rate_limit_exceeded', message: 'credit' }),
    'rate_limited',
  );
  assert.equal(statusOutcome(401, {}), 'authentication_failed');
  assert.equal(statusOutcome(403, {}), 'authentication_failed');
  assert.equal(statusOutcome(404, { code: 'model_not_found' }), 'unavailable');
  assert.equal(statusOutcome(404, {}), 'invalid_response');
  assert.equal(statusOutcome(400, {}), 'content_rejected');
  assert.equal(statusOutcome(503, {}), 'unavailable');
  assert.equal(statusOutcome(302, {}), 'invalid_response');
  assert.equal(limitOutcome({ message: 'credit_balance_exhausted' }), null);
});

test('openai-agents-api: in-turn limits, failures, a lost network and a lost stream', async () => {
  const inTurn = api(() =>
    sse([
      created('example-gpt-large'),
      { type: 'error', error: { code: 'credit_balance_exhausted' } },
    ]),
  );
  assert.equal((await inTurn.adapter.attempt(openaiRequest())).outcome, 'credit_exhausted');
  const failed = api(() =>
    sse([
      created('example-gpt-large'),
      { type: 'agent.session.turn.failed', turn: { error: { code: 'server_error' } } },
    ]),
  );
  assert.equal((await failed.adapter.attempt(openaiRequest())).outcome, 'interrupted');
  const network = api(() => {
    throw new TypeError('fetch failed');
  });
  assert.equal((await network.adapter.attempt(openaiRequest())).outcome, 'unavailable');
  // The registration itself: review switches on the three reasons, role on none.
  assert.deepEqual(inTurn.adapter.switchReasons, {
    review: ['credit_exhausted', 'spending_limit', 'unavailable'],
  });
  const garbled = api(() => new Response('data: {not json\n\n'));
  assert.equal((await garbled.adapter.attempt(openaiRequest())).outcome, 'invalid_response');
  const lost = api(() => sse([created('example-gpt-large')]));
  const result = await lost.adapter.attempt(openaiRequest());
  assert.equal(result.outcome, 'unavailable');
  assert.ok(
    lost.requests.some((item) =>
      JSON.stringify(item.body ?? '').includes('agent.session.input.cancel'),
    ),
  );
});

test('openai-agents-api: an https base URL without credentials only', () => {
  for (const baseUrl of [
    'http://api.example.com/v1',
    // Joined at run time, so this file itself holds no URL with credentials.
    ['https://user', 'pass@api.example.com/v1'].join(':'),
    'https://api.example.com/v1?x=1',
  ])
    assert.throws(
      () =>
        agentsApiProvider({
          transport: transport(() => json({})).handler,
          baseUrl,
        }),
      /https/u,
    );
});

test('openai-agents-api: the event stream parser joins data lines and skips the end marker', async () => {
  const body = 'data: {"type":"a"}\r\n\r\ndata: [DONE]\n\nevent: x\ndata: {"type":\ndata: "b"}\n\n';
  const events = [];
  for await (const event of serverEvents(new Response(body))) events.push(event);
  assert.deepEqual(events, [{ type: 'a' }, { type: 'b' }]);
});

test('openai-agents-api: error answers during a reconnect are classified, not read as a lost stream', async () => {
  for (const [state, events, outcome] of [
    [json({ error: { code: 'invalid_api_key' } }, 401), null, 'authentication_failed'],
    [json({ error: { code: 'rate_limit_exceeded' } }, 429), null, 'rate_limited'],
    [
      json({ status: 'in_progress' }),
      json({ error: { code: 'invalid_api_key' } }, 403),
      'authentication_failed',
    ],
    [json({ status: 'in_progress' }), json({}, 503), 'unavailable'],
  ] as const) {
    const t = transport(() => sse([created('example-gpt-large')]));
    const handler: Transport = async (url, init) => {
      if (init.method === 'GET' && url.endsWith(SESSION)) return state.clone();
      if (init.method === 'GET' && url.includes('/events?stream=true') && events)
        return events.clone();
      return t.handler(url, init);
    };
    const adapter = agentsApiProvider({
      transport: handler,
      sleep: noSleep,
      limits: { usagePolls: 0 },
    });
    assert.equal((await adapter.attempt(openaiRequest())).outcome, outcome);
  }
});

test('openai-agents-api: a hanging request ends at the turn limit or the deadline and is still cleaned up', async () => {
  for (const fields of [{ limits: { turnMs: 20 } }, { deadlineInMs: 20 }]) {
    const requests: string[] = [];
    const createdEvent = created('example-gpt-large');
    let opened = false;
    const handler: Transport = (url, init) => {
      requests.push(`${init.method} ${url}`);
      if (init.method === 'POST' && url.endsWith('/agents/sessions') && !opened) {
        opened = true;
        // The stream opens with the session and then hangs until the turn's signal aborts it.
        const body = new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(createdEvent)}\n\n`));
            init.signal?.addEventListener('abort', () => stream.error(new Error('aborted')));
          },
        });
        return Promise.resolve(new Response(body));
      }
      if (init.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(json({ status: 'cancelled' }));
    };
    const adapter = agentsApiProvider({
      transport: handler,
      sleep: noSleep,
      limits: { usagePolls: 0, ...('limits' in fields ? fields.limits : {}) },
    });
    const result = await adapter.attempt(
      openaiRequest(
        'deadlineInMs' in fields ? { deadline: Date.now() + fields.deadlineInMs! } : {},
      ),
    );
    assert.equal(result.outcome, 'limit_exceeded');
    assert.ok(requests.some((item) => item.startsWith('DELETE')));
  }
});

test('a role call never switches billing, whatever an adapter declares; no subscription adapter serves role', async () => {
  const base = {
    operation: 'role',
    route: 'api-first',
    billing: 'api',
    subscriptionAvailable: true,
    fallbackAvailable: false,
  } as const;
  for (const outcome of ['credit_exhausted', 'spending_limit', 'unavailable'] as const)
    assert.notEqual(decide({ ...base, outcome, switchReasons: [outcome] }), 'switch_billing');
  assert.throws(
    () =>
      new ProviderRegistry([
        {
          id: 'stub-cli',
          provider: 'stub',
          billing: 'subscription',
          operations: ['role'],
          usageFormat: 'stub',
          readsView: 'checkout',
          attempt: async () => ({
            outcome: 'completed',
            evidencedModel: null,
            usage: null,
            text: null,
            detail: null,
          }),
        },
      ]),
    /role/u,
  );
});

test('openai-agents-api: a function result cut off by the turn limit is a limit; one that fails by itself is unavailability', async () => {
  const action = {
    type: 'function_call',
    call_id: 'call-1',
    turn_id: 'turn-1',
    name: 'read_file',
    arguments: '{}',
  };
  for (const [hang, outcome] of [
    [true, 'limit_exceeded'],
    [false, 'unavailable'],
  ] as const) {
    const t = transport(() =>
      sse([
        created('example-gpt-large'),
        { type: 'agent.session.requires_action', session: { required_actions: [action] } },
      ]),
    );
    const handler: Transport = (url, init) => {
      if (init.method === 'POST' && JSON.stringify(init.body ?? '').includes('tool_result')) {
        if (!hang) return Promise.reject(new TypeError('fetch failed'));
        // The request hangs until the turn's signal aborts it.
        return new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      return t.handler(url, init);
    };
    const adapter = agentsApiProvider({
      transport: handler,
      sleep: noSleep,
      limits: { usagePolls: 0, turnMs: 30 },
    });
    assert.equal((await adapter.attempt(openaiRequest())).outcome, outcome);
  }
});

test('claude-cli: an assistant answer from another model than the session started with is evidenced', () => {
  const stream = (answerModel: string) =>
    lines([
      { type: 'system', subtype: 'init', model: 'example-claude-large' },
      { type: 'assistant', message: { model: answerModel, content: [] } },
      { type: 'result', subtype: 'success', is_error: false, result: 'VERDICT: APPROVE' },
    ]);
  assert.equal(
    classifyClaude(ran(stream('example-claude-other'))).evidencedModel,
    'example-claude-large / example-claude-other',
  );
  assert.equal(
    classifyClaude(ran(stream('example-claude-large'))).evidencedModel,
    'example-claude-large',
  );
  // The CLI's synthetic error message is no model evidence.
  assert.equal(classifyClaude(ran(stream('<synthetic>'))).evidencedModel, 'example-claude-large');
});

test('openai-agents-api: a structured refusal ends the attempt as a refusal; twin without it completes', async () => {
  for (const marker of [
    { type: 'agent.session.turn.output_refusal.done', turn_id: 'turn-1' },
    {
      type: 'agent.session.turn.output_item.done',
      item: { type: 'message', content: [{ type: 'refusal' }] },
    },
    {
      type: 'agent.session.turn.output_item.done',
      item: { type: 'message', stop_reason: 'refusal' },
    },
  ]) {
    const [first, ...rest] = completedTurn('example-gpt-large');
    const refused = api(() => sse([first, marker, ...rest]));
    assert.equal((await refused.adapter.attempt(openaiRequest())).outcome, 'model_refused');
  }
  const plain = api(() =>
    sse([
      ...completedTurn('example-gpt-large').slice(0, 1),
      {
        type: 'agent.session.turn.output_item.done',
        item: { type: 'message', content: [{ type: 'output_text', text: 'refusal is a word' }] },
      },
      ...completedTurn('example-gpt-large').slice(1),
    ]),
  );
  assert.equal((await plain.adapter.attempt(openaiRequest())).outcome, 'completed');
});
