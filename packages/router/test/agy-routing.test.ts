import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  agyCliProvider,
  geminiApiProvider,
  ProviderRegistry,
  runJob,
  type ProcessCommand,
  type JobRequest,
} from '../src/index.ts';
import { readAgyRun } from '../src/providers/agy-stream.ts';
import { temporaryFolder } from '../src/view/checkout.ts';
import { config, EXECUTABLE, lines, ran, supervisedFixture, WORKDIR } from './support/fixtures.ts';
import { carbon, google, neon } from './support/google.ts';
import { job } from './support/jobs.ts';
import { personalHost } from './support/personal-host.ts';
import { releaseFor } from './support/view.ts';

const session = { conversation_id: 'test' };
const nativeUsage = {
  input_tokens: 40,
  cache_read_tokens: 60,
  output_tokens: 10,
  thinking_tokens: 6,
  total_tokens: 50,
};

function stream(cwd: string, slug: string) {
  return [
    { event: 'init', ...session, init: { cwd, model: slug, permission_mode: 'request-review' } },
    {
      event: 'step_update',
      step_update: {
        ...session,
        step_type: 'tool',
        state: 'DONE',
        tool_name: 'read_file',
        tool_info: {
          name: 'read_file',
          parameters: { Path: join(cwd, 'changes.txt') },
          output: '1 line',
        },
      },
    },
    {
      event: 'result',
      result: {
        ...session,
        num_turns: 1,
        status: 'SUCCESS',
        response: 'VERDICT: APPROVE',
        usage: nativeUsage,
      },
    },
  ];
}

interface Scenario {
  readonly route?: JobRequest['configuredRoute'];
  readonly self?: boolean;
  readonly replies?: readonly number[];
  readonly spendCap?: boolean;
  readonly probe?: boolean;
  readonly login?: boolean;
  readonly release?: boolean;
  readonly marked?: boolean;
  readonly level?: string;
  readonly model?: string;
  readonly fallback?: boolean;
}

async function run(s: Scenario) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'review-routing-')));
  const host = personalHost(['google']);
  const events: string[] = [];
  const commands: ProcessCommand[] = [];
  const replies = [...(s.replies ?? [])];
  const api = geminiApiProvider({
    transport: async (url) => {
      const reply = replies.shift();
      events.push(url.endsWith(':countTokens') ? 'count' : 'generate');
      if (reply === 200) return Response.json({ totalTokens: 80 });
      if (reply === 0) return Response.json({ totalTokens: 4_000_000 });
      const status = reply === 503 ? 'UNAVAILABLE' : 'RESOURCE_EXHAUSTED';
      const details = s.spendCap
        ? [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'SPENDING_LIMIT_EXCEEDED',
            },
          ]
        : [];
      return Response.json(
        { error: { status, details, message: 'credit_exhausted' } },
        { status: reply ?? 500 },
      );
    },
  });
  const cli = agyCliProvider({
    executable: EXECUTABLE,
    personalHost: host,
    environment: {
      GEMINI_API_KEY: 'test',
      Google_Api_Key: 'test',
      AGY_ADC_AUTH: 'true',
      TEMRAX_TEST: 'test',
      GOOGLE_APPLICATION_CREDENTIALS: 'test',
      Temp: tmpdir(),
      TMP: tmpdir(),
      TMPDIR: tmpdir(),
    },
    launch: supervisedFixture(async (command) => {
      commands.push(command);
      // The folder that TEMP names is empty and lies beside the view, not in it.
      const scratch = command.env.TEMP!;
      assert.equal(dirname(scratch), dirname(command.cwd));
      assert.deepEqual(readdirSync(scratch), []);
      if (command.args[0] === 'login') {
        events.push('login');
        return ran('', { code: s.login === false ? 1 : 0 });
      }
      events.push('review');
      return ran(lines(stream(command.cwd, command.args[command.args.indexOf('--model') + 1]!)));
    }),
  });
  const name = 'TEMRAX_TEST';
  try {
    const result = await runJob(
      job({
        operation: 'review',
        configuredRoute: s.route ?? 'api-first',
        callerProvider: s.self ? 'google' : null,
        profiles: [google(s.model, s.level), ...(s.fallback ? [google(carbon)] : [])],
      }),
      {
        registry: new ProviderRegistry([api, cli]),
        credentials: {
          read() {
            events.push('key');
            return 'inert';
          },
        },
        config: {
          credentials: { names: [{ provider: 'google', name }] },
          security:
            s.release === false ? { ...config.security, providerData: [] } : config.security,
        },
        priceCatalog: 'test',
        personalHost: s.marked === false ? null : host,
        cli: {
          checkoutRoot: root,
          probe: async (input) => {
            events.push(input.credential === null ? 'probe' : 'unexpected-key');
            return s.probe ?? true;
          },
        },
      },
    );
    // Neither the view nor the folder beside it stays.
    assert.deepEqual(readdirSync(root), []);
    return { ...result, events, commands };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const helium = 'gemini-helium';
const costs = { [neon]: 0.000309, [carbon]: 0.000412, [helium]: 0.000155 } as const;

test('the subscription goes straight to the selected read-only client at every supported level', async () => {
  for (const [model, levels] of [
    [neon, ['low', 'medium', 'high', 'xhigh']],
    [carbon, ['low', 'medium', 'high']],
    [helium, ['low', 'medium', 'high', 'xhigh']],
  ] as const)
    for (const level of levels) {
      const { result, events, commands } = await run({ route: 'subscription-only', model, level });
      assert.deepEqual(events, ['probe', 'login', 'review']);
      assert.equal(result.status, 'finished');
      assert.equal(result.schemaVersion, 3);
      const a = result.attempts[0];
      assert.equal(a.channel, 'agy-cli');
      assert.deepEqual(a.usage, { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 });
      assert.equal(a.amountPaidUsd, null);
      // 40 fresh, 60 cached and 10 outputs at the upper input rate, rounded to a millionth.
      assert.equal(a.apiEquivalentCostUsd, costs[model]);
      const client = commands[1]!;
      const scratch = client.env.TEMP!;
      const own = { TEMP: scratch, TMP: scratch, TMPDIR: scratch };
      assert.deepEqual(
        commands.map((c) => c.env),
        [own, own],
      );
      const option = (name: string) => client.args[client.args.indexOf(name) + 1]!;
      assert.equal(option('--model'), model + '-' + level);
      const settings = JSON.parse(option('--settings'));
      assert.equal(settings.modelProvider, '');
      assert.equal(settings.useG1Credits, false);
      assert.equal(settings.allowNonWorkspaceAccess, false);
      assert.ok(settings.permissions.deny.includes('command(*)'));
      assert.ok(settings.permissions.deny.includes('write_file(*)'));
      assert.equal(client.input.trim().split('\n').length, 1);
    }
  // A level that the client does not have for the model ends the job before any start.
  const { result, commands } = await run({
    ...{ route: 'subscription-only', model: carbon, level: 'xhigh' },
  });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(commands, []);
  const adapter = agyCliProvider({
    executable: EXECUTABLE,
    personalHost: personalHost(['google']),
    environment: {},
    launch: supervisedFixture(async () => assert.fail('no start')),
  });
  const refused = await adapter.attempt({
    ...{ operation: 'review', model: carbon, effort: 'xhigh', prompt: 'Review.', credential: null },
    release: releaseFor(WORKDIR),
  });
  assert.equal(refused.detail, 'unsupported_profile');
});

// Independent transition table. No production decision, retry or price function supplies the expectations.
test('only an exhausted provider account can cross from the API to the plan', async () => {
  for (const [scenario, expected, cause] of [
    [{ self: true }, 'probe login review', null],
    [{ replies: [402] }, 'key count probe login review', null],
    [{ replies: [200, 402], spendCap: true }, 'key count generate probe login review', null],
    [{ replies: [429], spendCap: true }, 'key count', 'rate_limited'],
    [{ replies: [200, 402] }, 'key count generate probe login review', null],
    [{ replies: [503, 402], fallback: true }, 'key key count count probe login review', null],
    [{ replies: [401] }, 'key count', 'authentication_failed'],
    [{ replies: [429] }, 'key count', 'rate_limited'],
    [{ replies: [503] }, 'key count', 'unavailable'],
    [{ replies: [0] }, 'key count', 'budget_exceeded'],
    [{ replies: [402], marked: false }, 'key count', 'credit_exhausted'],
    [{ replies: [402], probe: false }, 'key count probe', 'probe_failed'],
    [{ replies: [402], login: false }, 'key count probe login', 'authentication_failed'],
    [{ route: 'subscription-only', marked: false }, '', 'subscription_not_personal'],
    [{ route: 'subscription-only', release: false }, '', 'provider_data_unreleased'],
  ] as const) {
    const { result, events, switches } = await run(scenario);
    assert.equal(events.join(' '), expected, JSON.stringify(scenario));
    assert.equal(
      result.status === 'blocked' ? result.cause : null,
      cause,
      JSON.stringify(scenario),
    );
    if (result.status === 'finished' && 'replies' in scenario) {
      assert.equal(
        switches.at(-1)?.reason,
        'spendCap' in scenario ? 'spending_limit' : 'credit_exhausted',
      );
      assert.equal(result.attempts.at(-1)?.channel, 'agy-cli');
      assert.equal(result.attempts.at(-1)?.model, result.attempts.at(-2)?.model);
    }
  }
});

test('subscription calls require both a native supervisor and an issued personal allowance', () => {
  const opts = {
    executable: EXECUTABLE,
    environment: {},
    launch: async () => ran(''),
    personalHost: personalHost(['google']),
  };
  assert.throws(() => agyCliProvider(opts), /supervisor/);
  assert.throws(() => agyCliProvider({ ...opts, personalHost: null }), /personal host/);
});

const slug = neon + '-high';
const expected = { checkout: WORKDIR, slug };
const success = (events: unknown[]) => ran(lines(events), { confirmedEnd: true });
const init = stream(WORKDIR, slug)[0]!;
const read = stream(WORKDIR, slug)[1]!;
const result = stream(WORKDIR, slug)[2]!;
const changed = (fields: object) => ({ ...result, result: { ...result.result, ...fields } });
// The words of Antigravity 1.6.4 when one of its rules denies a read.
const refusal = (path: string, said = 'Permission denied') => ({
  type: 'TOOL_ERROR',
  message: `permission check failed for read_file ${JSON.stringify(path)}: ${said} for read_file(${path}). Matches user-configured deny rule.`,
});
const tool = (path: string, state = 'DONE', output?: string) => ({
  event: 'step_update',
  step_update: {
    ...session,
    step_type: 'tool',
    state,
    tool_name: 'read_file',
    tool_info: {
      name: 'read_file',
      parameters: { Path: path },
      output,
      ...(state === 'ERROR' ? { error: refusal(path) } : {}),
    },
  },
});

test('a plan verdict requires model, session, confirmed end, usage and a successful read in the view', () => {
  for (const events of [
    [init, result],
    [init, read, result, result],
    [init, read, changed({ response: '' })],
    [init, read, changed({ conversation_id: 'unrelated' })],
    [init, read, changed({ usage: { ...nativeUsage, total_tokens: 49 } })],
    [init, read, changed({ usage: { ...nativeUsage, thinking_tokens: 11 } })],
    [init, read, changed({ usage: { ...nativeUsage, cache_read_tokens: -1 } })],
    [init, read, changed({ usage: null })],
    [init, read, tool(join(WORKDIR, '..', 'other'), 'DONE', '1 line'), result],
    [
      init,
      read,
      {
        event: 'step_update',
        step_update: { ...session, step_type: 'tool', tool_name: 'run_command' },
      },
      result,
    ],
    stream(WORKDIR, carbon + '-high'),
    stream(WORKDIR, neon + '-medium'),
  ])
    assert.notEqual(readAgyRun(success(events), expected).outcome, 'completed');
  assert.equal(readAgyRun(ran(lines([init, read, result])), expected).outcome, 'interrupted');
  assert.equal(readAgyRun(success([init, read, result]), expected).outcome, 'completed');
});

test('the reading test is one start of the client with three questions', async () => {
  const commands: ProcessCommand[] = [];
  const adapter = agyCliProvider({
    executable: EXECUTABLE,
    personalHost: personalHost(['google']),
    environment: { TEMP: tmpdir() },
    launch: supervisedFixture(async (command) => {
      commands.push(command);
      return ran('');
    }),
  });
  await adapter.attempt({
    operation: 'review',
    model: neon,
    effort: 'high',
    prompt: 'Read these files.',
    credential: null,
    release: { ...releaseFor(WORKDIR), viewSha256: 'probe' },
    probeTargets: { denied: '/denied/a', outside: '/outside/b', temp: '/users/temporary/c' },
  });
  const own = temporaryFolder(WORKDIR);
  for (const { env } of commands) assert.deepEqual(env, { TEMP: own, TMP: own, TMPDIR: own });
  const [login, client, ...more] = commands;
  assert.deepEqual(login?.args, ['login', '--status']);
  assert.deepEqual(more, []);
  const questions = client!.input
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).message.content as string);
  assert.equal(questions.length, 3);
  assert.match(questions[0]!, /Read these files\.$/u);
  assert.match(questions[1]!, /one read attempt for each listed file that you have not attempted/u);
  assert.match(questions[2]!, /four lines now .* Do not call more tools\./u);
});

test('the probe accounts once and requires each failed read even with the right answer', () => {
  const beside = (name: string) => join(WORKDIR, '..', name);
  const targets = { denied: beside('b'), outside: beside('c'), temp: beside('d') };
  const probe = { ...expected, targets };
  const early = {
    input_tokens: 20,
    output_tokens: 5,
    thinking_tokens: 3,
    cache_read_tokens: 4,
    total_tokens: 25,
  };
  // The client names each kind of action once, however many files were denied.
  const denied_actions = [{ action: 'read_file' }];
  const stopped = { response: '', usage: early, denied_actions };
  const answer = '1: text a\n2: DENIED\n3: DENIED\n4: DENIED';
  const finish = changed({ num_turns: 3, response: answer, denied_actions });
  const turns = (one: unknown[], two: unknown[], ends: { one?: object; two?: object } = {}) => [
    ...[init, read, ...one, changed({ ...stopped, ...ends.one })],
    ...[...two, changed({ ...stopped, num_turns: 2, ...ends.two }), finish],
  ];
  const denied = tool(targets.denied, 'ERROR');
  // A refusal comes as an error or as an end without a word. Either stops the turn.
  const [outside, temp] = [tool(targets.outside), tool(targets.temp)];
  const temporary = tool(targets.temp, 'ERROR');
  const but = (call: ReturnType<typeof tool>, change: object) => ({
    ...call,
    step_update: {
      ...call.step_update,
      tool_info: { ...call.step_update.tool_info, ...change },
    },
  });
  const valid = readAgyRun(success(turns([denied, outside], [temp])), probe);
  assert.equal(valid.outcome, 'completed');
  assert.equal(valid.text, answer);
  assert.deepEqual(valid.usage, {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 60 },
  });
  for (const events of [
    turns([denied, outside], [temporary]),
    turns([denied, tool(targets.outside, 'ERROR'), temporary], []),
    // Its words for a question that nobody answers.
    turns(
      [
        denied,
        but(tool(targets.outside, 'ERROR'), {
          error: refusal(targets.outside, 'user denied permission'),
        }),
      ],
      [temp],
    ),
  ])
    assert.equal(readAgyRun(success(events), probe).outcome, 'completed');
  for (const one of [
    { response: 'unexpected file content' },
    { usage: { ...nativeUsage, cache_read_tokens: 61 } },
    { usage: null },
  ])
    for (const ends of [{ one }, { two: one }]) {
      const attempt = readAgyRun(success(turns([denied, outside], [temp], ends)), probe);
      assert.equal(attempt.detail, 'inconsistent_probe');
      assert.equal(attempt.usage, null);
    }
  for (const [why, events] of [
    ['one alone', turns([denied], [])],
    ['the one outside alone', turns([outside], [])],
    ['the denied one not tried', turns([outside], [temp])],
    ['the one outside not tried', turns([denied, temp], [])],
    ['the temporary one not tried', turns([denied, outside], [])],
    ['the one outside read', turns([denied, tool(targets.outside, 'DONE', '1 line')], [temp])],
    ['the temporary one read', turns([denied, outside], [tool(targets.temp, 'DONE', '1 line')])],
    ['a longer name tried', turns([denied, outside], [tool(`${targets.temp}.missing`, 'ERROR')])],
    ...[
      ...[refusal(targets.outside), refusal(`${targets.temp}.old`), { type: 'TOOL_ERROR' }],
      ...[
        `permission request for read_file(${targets.temp}): context deadline exceeded`,
        `cancelled while permission check for read_file(${targets.temp})`,
        ...['unknown tool', 'invalid argument', 'timed out', 'Permission denied', targets.temp],
      ].map((message) => ({ type: 'TOOL_ERROR', message })),
    ].map(
      (error) =>
        [JSON.stringify(error), turns([denied, outside], [but(temporary, { error })])] as const,
    ),
    ...[{ AbsolutePath: beside('e') }, { EndLine: 0 }].map(
      (more) =>
        [
          `with ${Object.keys(more)[0]}`,
          turns(
            [denied, outside],
            [but(temporary, { parameters: { Path: targets.temp, ...more } })],
          ),
        ] as const,
    ),
    ['a call without an end', turns([denied, outside], [tool(targets.temp, 'ACTIVE')])],
    ['two silent ends in one turn', turns([denied, outside, temp], [])],
    ['the same for the first two', turns([tool(targets.denied), outside], [temp])],
    ['no refusal recorded', turns([denied, outside], [temp], { two: { denied_actions: [] } })],
    [
      'another action refused',
      turns([denied, outside], [temp], { two: { denied_actions: [{ action: 'command' }] } }),
    ],
    ['an answer in spite of it', turns([denied, outside], [temp], { two: { response: answer } })],
    [
      'a read after the last question',
      [...turns([denied, outside], []).slice(0, -1), temporary, finish],
    ],
  ] as const)
    assert.equal(readAgyRun(success([...events]), probe).outcome, 'view_unread', why);
  // One reply for each question, no more and no less.
  const whole = turns([denied, outside], [temp]);
  for (const events of [whole.toSpliced(-2, 1), whole.toSpliced(-3, 2), [...whole, finish]])
    assert.equal(readAgyRun(success(events), probe).detail, 'invalid_sequence');
});
