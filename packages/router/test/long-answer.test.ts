import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import {
  environmentCredentials,
  geminiApiProvider,
  ProviderRegistry,
  responsesApiProvider,
  runJob,
  Secret,
} from '../src/index.ts';
import type { AttemptRequest, ModelProfile, Transport } from '../src/index.ts';
import { config } from './support/fixtures.ts';
import { exercise, google, reply as googleReply } from './support/google.ts';
import { context, job, LIMITS, openaiFallback, openaiPrimary } from './support/jobs.ts';
import {
  call,
  counted,
  eventStream,
  message,
  reasoning,
  response,
  transport,
  usage,
} from './support/openai.ts';
import { personalHost } from './support/personal-host.ts';
import { releaseFor } from './support/view.ts';

const MINUTE = 60_000;
type Reply = (init: RequestInit) => Response;

const whole = (output: readonly unknown[], fields = {}) =>
  response(openaiPrimary.model, output, { effort: openaiPrimary.effort, ...fields });
const answer = whole([reasoning, message('VERDICT: APPROVE')]);
const asking = whole([reasoning, call('call-1', 'read_file', '{"path":"src/example.ts"}')]);
const event = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}`;
const finished = (body: unknown = answer) => event('response.completed', { response: body });
const delta = event('response.output_text.delta', { delta: 'VERDICT: APPROVE' });
const ALIVE = event('keepalive', { sequence_number: 1 });

/** One attempt of the adapter itself, without a job. `replies` answer its response requests in order. */
async function attempt(
  replies: readonly Reply[],
  fields: Partial<AttemptRequest> = {},
  options: { readonly clock?: () => number; readonly limits?: { readonly turnMs: number } } = {},
) {
  const queue = [...replies];
  const signals: AbortSignal[] = [];
  let init: RequestInit = {};
  const { requests, handler } = transport(() => {
    signals.push(init.signal!);
    return queue.shift()!(init);
  });
  const adapter = responsesApiProvider({
    transport: (url, sent) => {
      init = sent;
      return handler(url, sent);
    },
    ...options,
  });
  const { model, effort } = openaiPrimary;
  const report = await adapter.attempt({
    operation: 'review',
    model,
    effort,
    prompt: 'Review.',
    credential: new Secret('invented'),
    release: releaseFor('.'),
    ...fields,
  });
  const bodies = requests
    .filter(({ url }) => url.endsWith('/responses'))
    .map(({ body }) => body as Record<string, unknown>);
  return { ...report, bodies, signals };
}
// What is left of a budget, at 2 US dollars per million input tokens and 10 for output.
const left = (remainingUsd: number) => ({
  spend: { remainingUsd, inputPerMillion: 2, outputPerMillion: 10 },
});

/** One review over the API alone. `replies` answer its response requests in order. */
async function review(
  replies: readonly Reply[],
  options: {
    readonly budgetUsd?: number;
    readonly jobTimeoutMs?: number;
    readonly clock?: () => number;
    readonly signal?: AbortSignal;
    readonly profiles?: readonly ModelProfile[];
  } = {},
) {
  const queue = [...replies];
  const bodies: Record<string, unknown>[] = [];
  const answered: Transport = async (url, init) => {
    if (url.endsWith('/input_tokens')) return counted(1_000);
    bodies.push(JSON.parse(String(init.body)));
    return queue.shift()!(init);
  };
  const clock = options.clock ? { clock: options.clock } : {};
  const { result, text } = await runJob(
    job({
      operation: 'review',
      limits: {
        ...LIMITS,
        limits: { ...LIMITS.limits, jobTimeoutMs: options.jobTimeoutMs ?? 30 * MINUTE },
        budgetUsd: { job: options.budgetUsd ?? LIMITS.budgetUsd.job },
      },
      signal: options.signal,
      ...(options.profiles ? { profiles: options.profiles } : {}),
    }),
    context(new ProviderRegistry([responsesApiProvider({ transport: answered, ...clock })]), clock),
  );
  return {
    text,
    bodies,
    cause: result.status === 'blocked' ? result.cause : null,
    attempt: result.attempts[0]!,
  };
}

/**
 * A provider that thinks for some minutes on a planted clock, seen through a client like Node's
 * `fetch`: it ends a request when nothing arrives for five minutes, before the headers or between two
 * pieces of the body. A stream shows life every `alive` minutes, any other answer comes at the end.
 */
function slow() {
  let now = 0;
  const wait = (minutes: number) => {
    now += Math.min(minutes, 5) * MINUTE;
    if (minutes > 5) throw new TypeError('fetch failed');
  };
  const thinking =
    (minutes: number, body: unknown = answer, alive = 1): Reply =>
    (init) => {
      if (JSON.parse(String(init.body)).stream !== true) {
        wait(minutes);
        return Response.json(body);
      }
      const pieces = [...Array(Math.floor(minutes / alive)).fill(ALIVE), finished(body)];
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const piece = pieces.shift();
            if (piece === undefined) return controller.close();
            if (pieces.length > 0) wait(alive);
            controller.enqueue(new TextEncoder().encode(`${piece}\n\n`));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
  return { thinking, clock: () => now };
}

test('openai-agents-api: an answer that takes longer than five minutes arrives', async () => {
  const { thinking, clock } = slow();
  const long = await review([thinking(25)], { clock });
  assert.equal(long.cause, null);
  assert.equal(long.text, 'VERDICT: APPROVE');
  assert.equal(clock(), 25 * MINUTE);
  assert.ok(long.attempt.apiEquivalentCostUsd! > 0);
  // Twin: a provider that shows no life for longer than that is lost. What it cost is unknown, not zero.
  const silent = slow();
  const lost = await review([silent.thinking(25, answer, 6)], { clock: silent.clock });
  assert.equal(lost.cause, 'unavailable');
  assert.equal(lost.attempt.usage, null);
  assert.equal(lost.attempt.apiEquivalentCostUsd, null);
});

// The first response costs what its usage says. The second is lost and counts at its worst case, 1.282 of
// the budget (see the test on the output limits), so the next profile starts only when more is left.
test('openai-agents-api: an answer lost on its way makes the cost of the attempt unknown and is held against the budget', async () => {
  const lost: Reply = () => eventStream([ALIVE]);
  const other = { ...answer, model: openaiFallback.model };
  for (const [budgetUsd, cause] of [
    [1.7, null],
    [1.5, 'budget_exceeded'],
  ] as const) {
    const run = await review(
      [() => eventStream([finished(asking)]), lost, () => eventStream([finished(other)])],
      { budgetUsd, profiles: [openaiPrimary, openaiFallback] },
    );
    assert.equal(run.cause, cause);
    assert.equal(run.attempt.outcome, 'unavailable');
    assert.equal(run.attempt.usage, null);
    assert.equal(run.attempt.apiEquivalentCostUsd, null);
    assert.equal(run.attempt.amountPaidUsd, null);
    assert.equal(run.bodies.length, cause === null ? 3 : 2);
  }
});

// The first response costs 0.004 (1,000 input, 200 output). The lost one counts at the worst case of the
// limit its request named: 1.282 at 128,000 output tokens, 0.322 at 32,000.
test('openai-agents-api: an answer lost on its way counts at the worst case of its own request', async () => {
  const failure = event('error', { code: 'server_error' });
  for (const [remainingUsd, limit, spentUsd] of [
    [3, 128_000, 1.286],
    [1, 32_000, 0.326],
  ] as const)
    for (const last of [[ALIVE], [ALIVE, failure]]) {
      const run = await attempt(
        [() => eventStream([finished(asking)]), () => eventStream(last)],
        left(remainingUsd),
      );
      assert.equal(run.outcome, 'unavailable');
      assert.deepEqual(
        run.bodies.map((body) => body.max_output_tokens),
        [limit, limit],
      );
      assert.ok(Math.abs(run.spentUsd! - spentUsd) < 1e-9, String(run.spentUsd));
      assert.equal(run.usage, null);
    }
});

test('openai-agents-api: the deadline of the job is the only limit of its time', async () => {
  // A read function is answered after 100 minutes, and the attempt goes on.
  const { thinking, clock } = slow();
  const patient = await attempt(
    [thinking(100, asking), thinking(5)],
    { deadline: 120 * MINUTE },
    { clock },
  );
  assert.equal(patient.outcome, 'completed');
  assert.equal(clock(), 105 * MINUTE);
  const within = async (jobTimeoutMs: number) => {
    const { thinking, clock } = slow();
    return review([thinking(50, asking), thinking(50)], { clock, jobTimeoutMs });
  };
  assert.equal((await within(120 * MINUTE)).cause, null);
  const late = await within(40 * MINUTE);
  assert.equal(late.cause, 'time_limit_exceeded');
  assert.equal(late.bodies.length, 1);
  // The limit for an attempt without a deadline ends none that has one, on the real clock either: the
  // stream alone takes longer than that limit.
  const lasting: Reply = ({ signal }) => {
    const pieces = [ALIVE, finished()];
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const piece = pieces.shift();
          if (piece === undefined) return controller.close();
          await setTimeout(60, undefined, { signal: signal! });
          controller.enqueue(new TextEncoder().encode(`${piece}\n\n`));
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  const limits = { turnMs: 20 };
  const deadline = Date.now() + 10 * MINUTE;
  assert.equal((await attempt([lasting], { deadline }, { limits })).outcome, 'completed');
  // An attempt that no job started has no deadline and ends after 45 minutes.
  for (const [minutes, outcome] of [
    [44, 'completed'],
    [46, 'limit_exceeded'],
  ] as const) {
    const { thinking, clock } = slow();
    const run = await attempt([thinking(minutes, asking), thinking(0)], {}, { clock });
    assert.equal(run.outcome, outcome);
  }
});

// The client ends the body of its request when the signal aborts, as `fetch` does. Only the abort ends
// this stream, after its sign of life was read. The planted clock stands still, so the real timer of the
// deadline cannot pass before the request is sent, on a slow computer either.
test('openai-agents-api: the deadline and the user end a stream that is still running', async () => {
  const endless =
    (onRead = () => {}): Reply =>
    ({ signal }) => {
      let isSent = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const end = () => controller.error(signal!.reason);
            if (signal!.aborted) end();
            else signal!.addEventListener('abort', end);
          },
          pull(controller) {
            if (isSent) return onRead();
            isSent = true;
            controller.enqueue(new TextEncoder().encode(`${ALIVE}\n\n`));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
  const user = new AbortController();
  for (const [run, outcome] of [
    [await attempt([endless()], { deadline: 30 }, { clock: () => 0 }), 'limit_exceeded'],
    [await attempt([endless(() => user.abort())], { signal: user.signal }), 'interrupted'],
  ] as const) {
    assert.equal(run.outcome, outcome);
    assert.equal(run.signals[0]!.aborted, true);
    assert.equal(run.usage, null);
    assert.equal(run.bodies.length, 1);
  }
  // The result of the job names the deadline and the user.
  assert.equal((await review([endless()], { jobTimeoutMs: 30 })).cause, 'time_limit_exceeded');
  const again = new AbortController();
  const stopped = await review([endless(() => again.abort())], { signal: again.signal });
  assert.equal(stopped.cause, 'interrupted');
});

test('openai-agents-api and gemini-api: a real-clock deadline never aborts early as limit_exceeded', async () => {
  const endlessOpenai =
    (onAbort: (at: number) => void): Reply =>
    ({ signal }) => {
      let isSent = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const end = () => {
              onAbort(Date.now());
              controller.error(signal!.reason);
            };
            if (signal!.aborted) end();
            else signal!.addEventListener('abort', end);
          },
          pull(controller) {
            if (isSent) return;
            isSent = true;
            controller.enqueue(new TextEncoder().encode(`${ALIVE}\n\n`));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
  const hangingGoogle =
    (onAbort: (at: number) => void): Transport =>
    async (url, init) => {
      if (url.endsWith(':countTokens')) return Response.json({ totalTokens: 100 });
      return await new Promise<Response>((_, reject) => {
        const end = () => {
          onAbort(Date.now());
          reject(init.signal!.reason);
        };
        if (init.signal?.aborted) end();
        else init.signal?.addEventListener('abort', end, { once: true });
      });
    };
  const googleKey = 'TEMRAX_TEST_GOOGLE';
  for (let round = 0; round < 5; round++) {
    let openaiAbortedAt = 0;
    const openaiStarted = Date.now();
    const openai = await review(
      [
        endlessOpenai((at) => {
          openaiAbortedAt = at;
        }),
      ],
      { jobTimeoutMs: 30 },
    );
    assert.equal(openai.cause, 'time_limit_exceeded');
    if (openaiAbortedAt !== 0) assert.ok(openaiAbortedAt >= openaiStarted + 30);

    let googleAbortedAt = 0;
    const googleStarted = Date.now();
    const { result } = await runJob(
      job({
        operation: 'review',
        profiles: [google()],
        limits: { ...LIMITS, limits: { ...LIMITS.limits, jobTimeoutMs: 30 } },
      }),
      {
        registry: new ProviderRegistry([
          geminiApiProvider({
            transport: hangingGoogle((at) => {
              googleAbortedAt = at;
            }),
          }),
        ]),
        config: { ...config, credentials: { names: [{ provider: 'google', name: googleKey }] } },
        credentials: environmentCredentials({ [googleKey]: 'invented-for-the-stub' }),
        priceCatalog: 'test-prices',
        personalHost: personalHost(['google']),
      },
    );
    assert.equal(result.status === 'blocked' ? result.cause : null, 'time_limit_exceeded');
    if (googleAbortedAt !== 0) assert.ok(googleAbortedAt >= googleStarted + 30);
  }
  // Matching valid case: a stream that completes before the real-clock deadline still finishes.
  const completed = await review([() => eventStream([finished()])], { jobTimeoutMs: 500 });
  assert.equal(completed.cause, null);
  assert.equal(completed.text, 'VERDICT: APPROVE');
});

test('openai-agents-api: a stream is read however its pieces are cut, and only to its final event', async () => {
  const text = 'Größe geprüft 🔍\nVERDICT: APPROVE';
  const events = [
    ': comment',
    ALIVE,
    event('response.in_progress'),
    event('response.invented'),
    'data: no json',
    finished(whole([message(text)])),
  ];
  const cut = (line: string, size: number): Reply => {
    const all = events.map((item) => `${item}\n\n`).join('');
    const bytes = new TextEncoder().encode(all.replaceAll('\n', line));
    const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
      bytes.slice(index * size, (index + 1) * size),
    );
    return () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
            controller.close();
          },
        }),
        { headers: { 'content-type': 'Text/Event-Stream; charset=utf-8' } },
      );
  };
  for (const [line, size] of [
    ['\n', 100_000],
    ['\r\n', 100_000],
    ['\n', 1],
    ['\r\n', 1],
    ['\r\n', 7],
  ] as const) {
    const run = await attempt([cut(line, size)]);
    assert.equal(run.outcome, 'completed');
    assert.equal(run.text, text);
    assert.deepEqual(run.usage, usage);
    assert.equal(run.bodies.length, 1);
  }
});

test('openai-agents-api: a text that already arrived is no answer until the final event does', async () => {
  const broken: Reply = () => {
    const pieces = [ALIVE, delta];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces.shift();
        if (piece === undefined) controller.error(new TypeError('terminated'));
        else controller.enqueue(new TextEncoder().encode(`${piece}\n\n`));
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  // The last of these holds the whole final event, but the stream ends before its closing empty line.
  for (const reply of [
    () => eventStream([ALIVE]),
    () => eventStream([ALIVE, delta]),
    broken,
    () => eventStream([finished()], '\n'),
  ]) {
    const run = await attempt([reply]);
    assert.equal(run.outcome, 'unavailable');
    assert.equal(run.text, null);
    assert.equal(run.usage, null);
  }
  assert.equal((await attempt([() => eventStream([finished()])])).outcome, 'completed');
  // Where the two differ, the final event is right.
  const refusal = finished(whole([message('VERDICT: REQUEST_CHANGES')]));
  const run = await attempt([() => eventStream([delta, refusal])]);
  assert.equal(run.outcome, 'completed');
  assert.equal(run.text, 'VERDICT: REQUEST_CHANGES');
});

// The provider's last word is read. What the connection does afterwards takes nothing of it back.
test(
  'openai-agents-api: a connection that fails or hangs after the final event loses nothing',
  { timeout: 30_000 },
  async () => {
    const failure = event('error', { code: 'credit_balance_exhausted' });
    for (const [last, outcome, text] of [
      [finished(), 'completed', 'VERDICT: APPROVE'],
      [failure, 'credit_exhausted', null],
    ] as const)
      for (const after of ['open', 'fails', 'hangs', 'the user ends']) {
        const user = new AbortController();
        let isClosed = false;
        const pieces = [ALIVE, last];
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            const piece = pieces.shift();
            if (piece !== undefined) controller.enqueue(new TextEncoder().encode(`${piece}\n\n`));
            else if (after === 'fails') controller.error(new TypeError('terminated'));
          },
          cancel() {
            isClosed = true;
            if (after === 'the user ends') user.abort();
            return after === 'hangs' ? new Promise(() => {}) : undefined;
          },
        });
        const headers = { 'content-type': 'text/event-stream' };
        const run = await attempt([() => new Response(stream, { headers })], {
          signal: user.signal,
        });
        assert.equal(run.outcome, outcome, after);
        assert.equal(run.text, text);
        assert.deepEqual(run.usage, last === failure ? null : usage);
        // The attempt keeps no connection. One that failed is closed already.
        assert.equal(isClosed, after !== 'fails');
      }
  },
);

test("openai-agents-api: a failure inside the stream ends by its code, as unavailable where it is the provider's own", async () => {
  for (const [failure, outcome] of [
    [{ code: 'credit_balance_exhausted' }, 'credit_exhausted'],
    [{ code: 'project_spend_limit_exceeded' }, 'spending_limit'],
    [{ code: 'server_error' }, 'unavailable'],
    [{ code: 'rate_limit_exceeded' }, 'rate_limited'],
    [{ code: 'invalid_prompt' }, 'interrupted'],
    [{ code: 'invented', message: 'insufficient_quota' }, 'interrupted'],
    [{ message: 'credit_balance_exhausted' }, 'interrupted'],
  ] as const)
    for (const last of [
      event('error', failure),
      event('error', { error: failure }),
      event('response.failed', {
        response: whole([], { status: 'failed', usage: null, extra: { error: failure } }),
      }),
    ]) {
      const run = await attempt([() => eventStream([ALIVE, delta, last, finished()])]);
      assert.equal(run.outcome, outcome, last);
      assert.equal(run.text, null);
      assert.equal(run.usage, null);
    }
});

// With 1,000 counted input tokens the worst case of 128,000 output tokens is 1.282 and of 32,000 it is
// 0.322.
test('openai-agents-api: an answer may use the whole output of the model where the budget covers it', async () => {
  for (const [budget, limit] of [
    [1.282, 128_000],
    [1.281, 32_000],
    [0.322, 32_000],
  ] as const) {
    const run = await attempt([() => eventStream([finished()])], left(budget));
    assert.equal(run.outcome, 'completed');
    assert.equal(run.bodies[0]!.max_output_tokens, limit, String(budget));
  }
  const none = await review([], { budgetUsd: 0.321 });
  assert.equal(none.cause, 'budget_exceeded');
  assert.equal(none.attempt.outcome, 'limit_exceeded');
  assert.equal(none.bodies.length, 0);
  // Each response gets what the rest covers: the first costs 0.022 (1,000 input, 2,000 output) or 0.003.
  for (const [budget, tokens, second] of [
    [1.3, 2_000, 32_000],
    [1.284, 100, 32_000],
    [1.285, 100, 128_000],
  ] as const) {
    const first = { ...asking, usage: { input_tokens: 1_000, output_tokens: tokens } };
    const run = await attempt(
      [() => eventStream([finished(first)]), () => eventStream([finished()])],
      left(budget),
    );
    assert.equal(run.outcome, 'completed');
    assert.equal(run.text, 'VERDICT: APPROVE');
    assert.deepEqual(
      run.bodies.map((body) => body.max_output_tokens),
      [128_000, second],
    );
  }
  // More than the model was allowed ends the attempt under either limit.
  for (const [budget, tokens, outcome] of [
    [5, 128_000, 'completed'],
    [5, 128_001, 'invalid_response'],
    [1, 32_001, 'invalid_response'],
  ] as const) {
    const usage = { input_tokens: 1_000, output_tokens: tokens };
    const body = whole([message('VERDICT: APPROVE')], { usage });
    const run = await attempt([() => eventStream([finished(body)])], left(budget));
    assert.equal(run.outcome, outcome, String(tokens));
  }
});

test('openai-agents-api: a final event counts only for the status it names, and a plain answer is read as before', async () => {
  for (const [type, body, outcome] of [
    ['response.completed', answer, 'completed'],
    ['response.failed', answer, 'invalid_response'],
    ['response.incomplete', answer, 'invalid_response'],
    ['response.completed', { ...answer, status: 'incomplete' }, 'invalid_response'],
    ['response.completed', undefined, 'invalid_response'],
  ] as const) {
    const run = await attempt([() => eventStream([event(type, { response: body })])]);
    assert.equal(run.outcome, outcome, type);
    assert.equal(run.bodies.length, 1);
  }
  assert.equal((await attempt([() => Response.json(answer)])).text, 'VERDICT: APPROVE');
  // An error status decides before the stream, whatever type the answer names.
  for (const [status, code, outcome] of [
    [401, 'invalid_api_key', 'authentication_failed'],
    [429, 'credit_balance_exhausted', 'credit_exhausted'],
  ] as const) {
    const body = JSON.stringify({ error: { code } });
    const headers = { 'content-type': 'text/event-stream' };
    const run = await attempt([() => new Response(body, { status, headers })]);
    assert.equal(run.outcome, outcome);
  }
});

test('an answer cut off at its output limit says so, and another limit does not', async () => {
  const incomplete = (reason: string) =>
    event('response.incomplete', {
      response: whole([reasoning], {
        status: 'incomplete',
        extra: { incomplete_details: { reason } },
      }),
    });
  const ended = async (reason: string) => review([() => eventStream([incomplete(reason)])]);
  const cut = await ended('max_output_tokens');
  assert.equal(cut.cause, 'output_limit_exceeded');
  assert.equal(cut.attempt.outcome, 'limit_exceeded');
  assert.equal((await ended('content_filter')).cause, 'content_rejected');
  for (const [finish, cause, outcome] of [
    ['MAX_TOKENS', 'output_limit_exceeded', 'limit_exceeded'],
    ['CONTINUATION', 'output_limit_exceeded', 'limit_exceeded'],
    ['SAFETY', 'model_refused', 'model_refused'],
  ] as const) {
    const { result } = await exercise([
      () => Response.json(googleReply([{ text: 'cut' }], finish)),
    ]);
    assert.equal(result.status === 'blocked' && result.cause, cause);
    assert.equal(result.attempts[0]!.outcome, outcome);
  }
});
