// The three shipped adapters against stub CLIs and a stub transport. Several cases carry over the
// source billing module's cases (named "source:").
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  claudeCliProvider,
  codexArgs,
  codexConfig,
  codexNonStrictConfig,
  GLOB_DEPTH,
  decide,
  INSTRUCTIONS,
  ProviderRegistry,
  responsesApiProvider,
  Secret,
} from '../src/index.ts';
import type { AttemptRequest, ModelEvidence, Transport } from '../src/index.ts';
import { classifyClaude, claudeUsage, modelRefused } from '../src/providers/claude-cli.ts';
import { classifyCodex } from '../src/providers/codex-cli.ts';
import { limitOutcome, statusOutcome } from '../src/providers/openai-responses-api.ts';
import {
  call,
  completed,
  eventStream,
  functionResults,
  functions,
  json,
  message,
  reasoning,
  response,
  transport,
  usage,
} from './support/openai.ts';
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
  readIn,
  SESSION,
  THREAD,
  WORKDIR,
} from './support/fixtures.ts';
import { launcherBinding, registerLauncher } from '../src/launchers/index.ts';
import { temporaryFolder } from '../src/view/checkout.ts';
import { personalHost } from './support/personal-host.ts';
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

// The user's own folder for temporary files, and the one that a reviewing client gets instead.
const USER = { Temp: '/users/temporary', TMP: '/users/temporary', TMPDIR: '/users/temporary' };
const temporary = temporaryFolder(WORKDIR);
const OWN = { TEMP: temporary, TMP: temporary, TMPDIR: temporary };

const claude = (
  billing: 'api' | 'subscription',
  answers: ReturnType<typeof ran>[],
  environment = {},
) => {
  const h = launcher(answers);
  const adapter = claudeCliProvider({
    billing,
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin', ...USER, ...environment },
    launch: h.launch,
    maxBudgetUsd: 5,
    personalHost: personalHost(),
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
      ...OWN,
      KEEP_CONTEXT: 'same',
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    });
  assert.equal(h.commands[1]!.input, 'Review the change.');
});

test('claude-cli: a QA plan gets the same empty folder for temporary files as a review', async () => {
  for (const operation of ['review', 'qa'] as const) {
    const h = claude('subscription', [
      ran(JSON.stringify(claudeStatus.subscription)),
      ran(claudeStream('example-claude-large', 'success')),
    ]);
    assert.equal((await h.adapter.attempt(request({ operation }))).outcome, 'completed', operation);
    assert.equal(h.commands.length, 2, operation);
    for (const command of h.commands)
      assert.deepEqual(command.env, { PATH: '/usr/bin', ...OWN }, operation);
  }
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
  evidence: ModelEvidence | null = {
    model: 'example-gpt-large',
    effort: 'high',
    commands: readIn(WORKDIR),
  },
  location: 'native' | 'wsl' = 'native',
) => {
  const h = launcher(answers);
  registerLauncher({ ...launcherBinding(h.launch)!, location });
  const asked: string[] = [];
  const adapter = codexCliProvider({
    executable: EXECUTABLE,
    environment: {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'inherited',
      CODEX_API_KEY: 'inherited',
      TEMRAX_EXAMPLE_OPENAI_KEY: 'inherited',
      KEEP: '1',
      ...(location === 'native' ? USER : {}),
    },
    launch: h.launch,
    modelEvidence: async (thread) => {
      asked.push(thread);
      return evidence;
    },
  });
  return { ...h, adapter, asked };
};

test('codex-cli: a client in WSL gets no folder of the host', async () => {
  const h = codex([ran('Logged in'), ran(codexStream('success'))], undefined, 'wsl');
  assert.equal(
    (await h.adapter.attempt(request({ model: 'example-gpt-large' }))).text !== null,
    true,
  );
  for (const command of h.commands) assert.deepEqual(command.env, { PATH: '/usr/bin', KEEP: '1' });
});

test('codex-cli: the reading test gets the empty folder as well', async () => {
  const h = codex([ran('Logged in'), ran(codexStream('success'))]);
  const probeTargets = { denied: '/denied/a', outside: '/outside/b', temp: '/users/temporary/c' };
  await h.adapter.attempt(request({ model: 'example-gpt-large', probeTargets }));
  assert.equal(h.commands.length, 2);
  for (const command of h.commands)
    assert.deepEqual(command.env, { PATH: '/usr/bin', KEEP: '1', ...OWN });
});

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
    codexArgs(
      WORKDIR,
      'example-gpt-large',
      'high',
      codexConfig({ deny: [], denyNames: ['.git', '.env*', '*.pem', '*.key', 'id_*'] }),
    ),
  );
  assert.equal(h.commands[1]!.executable, EXECUTABLE);
  for (const command of h.commands)
    assert.deepEqual(command.env, { PATH: '/usr/bin', KEEP: '1', ...OWN });
  assert.deepEqual(h.asked, [THREAD]);
  const args = h.commands[1]!.args;
  assert.ok(args.includes('approval_policy="never"') && args.includes('web_search="disabled"'));
  assert.ok(!args.includes('-s') && !args.includes('--sandbox'));
});

test('codex-cli: the non-strict confinement runs the read-only profile with the named credentials denied', async (t) => {
  // Credential files that exist: the adapter refuses an attempt with a missing one
  // (codex-deny-paths.test.ts).
  const root = mkdtempSync(join(tmpdir(), 'temrax-codex-credentials-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const credentials = [join(root, 'keys.env'), join(root, 'auth.json')];
  for (const file of credentials) writeFileSync(file, 'invented\n');
  const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
  const adapter = codexCliProvider({
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: h.launch,
    modelEvidence: async () => ({
      model: 'example-gpt-large',
      effort: 'high',
      commands: readIn(WORKDIR),
    }),
    confinement: { kind: 'non-strict', credentials },
  });
  const result = await adapter.attempt(request({ model: 'example-gpt-large' }));
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(
    h.commands[1]!.args,
    codexArgs(WORKDIR, 'example-gpt-large', 'high', codexNonStrictConfig(credentials)),
  );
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
  const args = codexArgs(
    '/work/checkout',
    'example-gpt-large',
    'high',
    codexConfig({ deny: ['/srv/keys', 'C:\\keys\\example'], denyNames: ['.git', '.env*'] }),
  );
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
      'in_app_browser=false,computer_use=false,multi_agent=false,multi_agent_v2=false,memories=false,view_image=false,image_generation=false,windows_sandbox_service=false}',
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
    commands: readIn(WORKDIR),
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

// ---- openai-agents-api (the OpenAI Responses API) ----

const api = (answer: (body: Record<string, unknown>) => Response) => {
  const t = transport(answer);
  const adapter = responsesApiProvider({ transport: t.handler });
  return { ...t, adapter };
};
// Answers each response request with the next of the given answers.
const answers = (...list: (() => Response)[]) => {
  const queue = [...list];
  return () => {
    const next = queue.shift();
    if (!next) throw new Error('unexpected response request');
    return next();
  };
};
const openaiRequest = (fields: Partial<AttemptRequest> = {}) =>
  request({ model: 'example-gpt-large', credential: new Secret(OPENAI_KEY), ...fields });
const readCall = (id: string, args = '{"path":"src/example.ts"}') => call(id, 'read_file', args);
const asking =
  (...calls: unknown[]) =>
  () =>
    json(response('example-gpt-large', [reasoning, ...calls]));
const final = () => completed('example-gpt-large');

test('openai-agents-api: a completed answer, the key only in the Authorization header, nothing stored', async () => {
  const h = api(answers(final));
  const result = await h.adapter.attempt(openaiRequest());
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'VERDICT: APPROVE');
  assert.equal(result.evidencedModel, 'example-gpt-large');
  assert.deepEqual(result.usage, usage);
  // Without a budget the input is not counted: one request only.
  assert.equal(h.requests.length, 1);
  const [create] = h.requests;
  assert.equal(create!.method, 'POST');
  assert.equal(create!.url, 'https://api.openai.com/v1/responses');
  assert.equal(create!.headers.Authorization, `Bearer ${OPENAI_KEY}`);
  assert.ok(!JSON.stringify(create!.body).includes(OPENAI_KEY));
  const body = create!.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), [
    'include',
    'input',
    'instructions',
    'max_output_tokens',
    'model',
    'parallel_tool_calls',
    'reasoning',
    'store',
    'stream',
    'tool_choice',
    'tools',
    'truncation',
  ]);
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal(body.max_output_tokens, 128_000);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.deepEqual(body.reasoning, { effort: 'high' });
  assert.equal(body.instructions, INSTRUCTIONS);
  assert.deepEqual(body.tools, functions.definitions);
  assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: 'Review the change.' }]);
});

test('openai-agents-api: every call of a response is answered once; the next request replays the output and adds the results', async () => {
  const listCall = call('call-2', 'list_files', '{"prefix":"src/"}');
  const h = api(answers(asking(readCall('call-1'), listCall), final));
  assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
  assert.equal(h.requests.length, 2);
  const input = (h.requests[1]!.body as { input: Record<string, unknown>[] }).input;
  assert.deepEqual(
    input.map((item) => item.type),
    [
      'message',
      'reasoning',
      'function_call',
      'function_call',
      'function_call_output',
      'function_call_output',
    ],
  );
  assert.deepEqual(input[1], reasoning);
  assert.deepEqual(input[2], readCall('call-1'));
  assert.equal(input[4]!.call_id, 'call-1');
  assert.match(String(input[4]!.output), /1: export const example = 2;/u);
  assert.equal(input[5]!.call_id, 'call-2');
  assert.deepEqual(Object.keys(input[4]!).sort(), ['call_id', 'output', 'type']);
  // A call id the router already answered is no new call: the attempt stops.
  const repeated = api(answers(asking(readCall('call-1')), asking(readCall('call-1'))));
  const stopped = await repeated.adapter.attempt(openaiRequest());
  assert.equal(stopped.outcome, 'invalid_response');
  assert.equal(functionResults(repeated.requests).length, 1);
});

test('openai-agents-api: arguments as a JSON object are read like JSON text; another shape is refused', async () => {
  const answered = async (given: unknown) => {
    const h = api(
      answers(
        () => json(response('example-gpt-large', [{ ...readCall('call-1'), arguments: given }])),
        final,
      ),
    );
    assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
    const results = functionResults(h.requests);
    assert.equal(results.length, 1);
    return results[0]!;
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
  const raw = (id: string, args: string) =>
    `{"type":"function_call","call_id":"${id}","name":"read_file","arguments":${args}}`;
  const first = JSON.stringify(response('example-gpt-large', [])).replace(
    '"output":[]',
    `"output":[${raw('call-1', `{"path":${deep}}`)},${raw('call-2', '{"path":"src/example.ts"}')}]`,
  );
  const h = api(answers(() => new Response(first, { status: 200 }), final));
  assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
  const sent = functionResults(h.requests);
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /refused: invalid arguments/u);
  assert.match(sent[1]!, /1: export const example = 2;/u);
  // The replayed call carries the arguments as the text the router read: the value written as
  // JSON text where this Node can write it, `null` where it is too deep.
  let read = 'null';
  try {
    read = JSON.stringify(JSON.parse(`{"path":${deep}}`));
  } catch {
    // stays `null`
  }
  const replayed = (h.requests[1]!.body as { input: Record<string, unknown>[] }).input;
  assert.equal(replayed.find((item) => item.call_id === 'call-1')?.arguments, read);
});

test('openai-agents-api: another model, effort, tool set or a stored response stops before any function call', async () => {
  const streamed = (body: unknown) =>
    eventStream([
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: body })}`,
    ]);
  for (const [fields, model, outcome] of [
    [{}, 'example-gpt-small', 'model_mismatch'],
    [{ effort: 'low' }, 'example-gpt-large', 'model_mismatch'],
    [
      { tools: [{ type: 'function', name: 'list_files' }] },
      'example-gpt-large',
      'invalid_response',
    ],
    [{ store: true }, 'example-gpt-large', 'invalid_response'],
    [{ store: undefined }, 'example-gpt-large', 'invalid_response'],
  ] as const)
    for (const form of [json, streamed]) {
      const h = api(answers(() => form(response(model, [readCall('call-1')], fields))));
      const result = await h.adapter.attempt(openaiRequest());
      assert.equal(result.outcome, outcome, JSON.stringify(fields));
      assert.equal(functionResults(h.requests).length, 0);
      assert.equal(h.requests.length, 1);
    }
  // Twin: the requested model, effort, tools and no storage answer the call.
  for (const form of [json, streamed]) {
    const answering = (item: unknown) => () => form(response('example-gpt-large', [item]));
    const h = api(answers(answering(readCall('call-1')), answering(message('VERDICT: APPROVE'))));
    assert.equal((await h.adapter.attempt(openaiRequest())).outcome, 'completed');
    assert.equal(functionResults(h.requests).length, 1);
  }
});

test('openai-agents-api: error answers classify by status and structured code only', () => {
  assert.equal(statusOutcome(429, { code: 'credit_balance_exhausted' }), 'credit_exhausted');
  assert.equal(statusOutcome(429, { code: 'insufficient_quota' }), 'credit_exhausted');
  assert.equal(statusOutcome(429, { type: 'insufficient_quota' }), 'rate_limited');
  assert.equal(statusOutcome(429, { code: 'organization_spend_limit_exceeded' }), 'spending_limit');
  assert.equal(statusOutcome(429, { code: 'project_spend_limit_exceeded' }), 'spending_limit');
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

test('openai-agents-api: failed, incomplete, unknown and unreadable responses, and a lost network', async () => {
  const ended = async (answer: () => Response) =>
    (await api(answers(answer)).adapter.attempt(openaiRequest())).outcome;
  const failedWith = (code: string) => () =>
    json(response('example-gpt-large', [], { status: 'failed', extra: { error: { code } } }));
  assert.equal(await ended(failedWith('credit_balance_exhausted')), 'credit_exhausted');
  assert.equal(await ended(failedWith('project_spend_limit_exceeded')), 'spending_limit');
  assert.equal(await ended(failedWith('server_error')), 'interrupted');
  const incomplete = (reason: string) => () =>
    json(
      response('example-gpt-large', [reasoning], {
        status: 'incomplete',
        extra: { incomplete_details: { reason } },
      }),
    );
  assert.equal(await ended(incomplete('max_output_tokens')), 'limit_exceeded');
  assert.equal(await ended(incomplete('content_filter')), 'content_rejected');
  assert.equal(await ended(incomplete('max_messages')), 'interrupted');
  assert.equal(
    await ended(() =>
      json(response('example-gpt-large', [message('x')], { status: 'in_progress' })),
    ),
    'invalid_response',
  );
  assert.equal(
    await ended(() =>
      json(response('example-gpt-large', [{ type: 'web_search_call', id: 'ws-1' }])),
    ),
    'invalid_response',
  );
  assert.equal(await ended(() => new Response('{not json', { status: 200 })), 'invalid_response');
  assert.equal(
    await ended(() => {
      throw new TypeError('fetch failed');
    }),
    'unavailable',
  );
  // The registration itself: review switches on the three reasons, role on none.
  assert.deepEqual(api(final).adapter.switchReasons, {
    review: ['credit_exhausted', 'spending_limit', 'unavailable'],
  });
});

test('openai-agents-api: an https base URL without credentials only', () => {
  for (const baseUrl of [
    'http://api.example.com/v1',
    // Joined at run time, so this file itself holds no URL with credentials.
    ['https://user', 'pass@api.example.com/v1'].join(':'),
    'https://api.example.com/v1?x=1',
  ])
    assert.throws(
      () => responsesApiProvider({ transport: transport(final).handler, baseUrl }),
      /https/u,
    );
});

test('openai-agents-api: a request cut off by the turn limit or the deadline is a limit; one that fails by itself is unavailability', async () => {
  for (const [hang, fields, outcome] of [
    [true, { limits: { turnMs: 30 } }, 'limit_exceeded'],
    [true, { deadlineInMs: 30 }, 'limit_exceeded'],
    [false, {}, 'unavailable'],
  ] as const) {
    const t = transport(answers(asking(readCall('call-1'))));
    const handler: Transport = (url, init) => {
      if (typeof init.body === 'string' && init.body.includes('function_call_output')) {
        if (!hang) return Promise.reject(new TypeError('fetch failed'));
        // The request hangs until the turn's signal aborts it.
        return new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      }
      return t.handler(url, init);
    };
    const adapter = responsesApiProvider({
      transport: handler,
      ...('limits' in fields ? { limits: fields.limits } : {}),
    });
    const result = await adapter.attempt(
      openaiRequest('deadlineInMs' in fields ? { deadline: Date.now() + fields.deadlineInMs } : {}),
    );
    assert.equal(result.outcome, outcome);
  }
});

test('openai-agents-api: a structured refusal ends the attempt as a refusal; twin without it completes', async () => {
  const refused = api(
    answers(() =>
      json(
        response('example-gpt-large', [
          reasoning,
          { ...message(''), content: [{ type: 'refusal', refusal: 'Not this one.' }] },
        ]),
      ),
    ),
  );
  assert.equal((await refused.adapter.attempt(openaiRequest())).outcome, 'model_refused');
  const plain = api(
    answers(() => json(response('example-gpt-large', [reasoning, message('refusal is a word')]))),
  );
  const answered = await plain.adapter.attempt(openaiRequest());
  assert.equal(answered.outcome, 'completed');
  assert.equal(answered.text, 'refusal is a word');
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

test('codex-cli: a report says whether its run started; an attempt refused before the run made no model call', async () => {
  const h = launcher([]);
  const adapter = codexCliProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: h.launch,
    modelEvidence: async () => null,
  });
  const refused = await adapter.attempt(request({ model: 'Not A Model' }));
  assert.equal(refused.modelCall, false);
  assert.equal(h.commands.length, 0);
});
