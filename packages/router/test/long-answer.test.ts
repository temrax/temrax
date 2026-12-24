import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProviderRegistry, responsesApiProvider, runJob } from '../src/index.ts';
import type { ModelProfile, Transport } from '../src/index.ts';
import { exercise, reply as googleReply } from './support/google.ts';
import { context, job, LIMITS, openaiFallback, openaiPrimary } from './support/jobs.ts';
import { call, counted, eventStream, message, reasoning, response } from './support/openai.ts';

const MINUTE = 60_000;
type Reply = (init: RequestInit) => Response;

const whole = (output: readonly unknown[], fields = {}) =>
  response(openaiPrimary.model, output, { effort: openaiPrimary.effort, ...fields });
const answer = whole([reasoning, message('VERDICT: APPROVE')]);
const asking = whole([reasoning, call('call-1', 'read_file', '{"path":"src/example.ts"}')]);
const event = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}`;
const finished = (body: unknown = answer) => event('response.completed', { response: body });
const ALIVE = event('keepalive', { sequence_number: 1 });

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
  const transport: Transport = async (url, init) => {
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
    context(new ProviderRegistry([responsesApiProvider({ transport, ...clock })]), clock),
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
  const lost: Reply = () => {
    throw new TypeError('terminated');
  };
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
    assert.equal(run.bodies.length, cause === null ? 3 : 2);
  }
});

test('openai-agents-api: the deadline of the job is the only limit of its time', async () => {
  const within = async (jobTimeoutMs: number) => {
    const { thinking, clock } = slow();
    return review([thinking(50, asking), thinking(50)], { clock, jobTimeoutMs });
  };
  assert.equal((await within(120 * MINUTE)).cause, null);
  const late = await within(40 * MINUTE);
  assert.equal(late.cause, 'time_limit_exceeded');
  assert.equal(late.bodies.length, 1);
});

test('openai-agents-api: the deadline and the user end a stream that is still running', async () => {
  for (const [byUser, cause] of [
    [false, 'time_limit_exceeded'],
    [true, 'interrupted'],
  ] as const) {
    const user = new AbortController();
    let isEnded = false;
    const endless: Reply = ({ signal }) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${ALIVE}\n\n`));
          signal!.addEventListener('abort', () => {
            isEnded = true;
            controller.error(signal!.reason);
          });
          if (byUser) setImmediate(() => user.abort());
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    };
    const run = await review([endless], {
      signal: user.signal,
      jobTimeoutMs: byUser ? 10 * MINUTE : 30,
    });
    assert.equal(run.cause, cause);
    assert.ok(isEnded);
    assert.equal(run.attempt.usage, null);
  }
});

test('openai-agents-api: a stream is read however its pieces are cut, and only to its final event', async () => {
  const umlaut = whole([message('Größe geprüft\nVERDICT: APPROVE')]);
  const events = [event('response.created'), ': comment', 'data: no json', ALIVE, finished(umlaut)];
  const cut = (ending: string, size: number): Reply => {
    const bytes = new TextEncoder().encode(events.map((item) => item + ending).join(''));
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
  for (const [ending, size] of [
    ['\n\n', 1],
    ['\r\n\r\n', 7],
    ['\n\n', 100_000],
  ] as const)
    assert.equal((await review([cut(ending, size)])).text, 'Größe geprüft\nVERDICT: APPROVE');
  // A text that already arrived is no answer until the final event does, and one cut in half is none.
  const delta = event('response.output_text.delta', { delta: 'VERDICT: APPROVE' });
  for (const [pieces, ending] of [
    [[delta], '\n\n'],
    [[ALIVE, finished()], '\n'],
  ] as const) {
    const run = await review([() => eventStream(pieces, ending)]);
    assert.equal(run.cause, 'unavailable');
    assert.equal(run.text, null);
    assert.equal(run.attempt.usage, null);
  }
});

test("openai-agents-api: a failure inside the stream ends by its code, as unavailable where it is the provider's own", async () => {
  for (const [failure, cause] of [
    [{ code: 'credit_balance_exhausted' }, 'credit_exhausted'],
    [{ code: 'project_spend_limit_exceeded' }, 'spending_limit'],
    [{ code: 'server_error' }, 'unavailable'],
    [{ code: 'rate_limit_exceeded' }, 'rate_limited'],
    [{ code: 'invalid_prompt' }, 'interrupted'],
    [{ message: 'credit_balance_exhausted' }, 'interrupted'],
  ] as const)
    for (const last of [
      event('error', failure),
      event('error', { error: failure }),
      event('response.failed', {
        response: whole([], { status: 'failed', usage: null, extra: { error: failure } }),
      }),
    ]) {
      const run = await review([() => eventStream([ALIVE, last, finished()])]);
      assert.equal(run.cause, cause, last);
      assert.equal(run.attempt.apiEquivalentCostUsd, null);
    }
});

// The invented rates of the catalog are 2 US dollars per million input tokens and 10 for output. With
// 1,000 counted input tokens the worst case of 128,000 output tokens is 1.282 and of 32,000 it is 0.322.
test('openai-agents-api: an answer may use the whole output of the model where the budget covers it', async () => {
  for (const [budget, limit] of [
    [1.282, 128_000],
    [1.281, 32_000],
    [0.322, 32_000],
  ] as const) {
    const run = await review([() => eventStream([finished()])], {
      budgetUsd: budget,
    });
    assert.equal(run.cause, null);
    assert.equal(run.bodies[0]!.max_output_tokens, limit, String(budget));
  }
  const none = await review([], { budgetUsd: 0.321 });
  assert.equal(none.cause, 'budget_exceeded');
  // More than the model was allowed ends the attempt under either limit.
  for (const [budget, tokens, cause] of [
    [5, 128_000, null],
    [5, 128_001, 'invalid_response'],
    [1, 32_001, 'invalid_response'],
  ] as const) {
    const usage = { input_tokens: 1_000, output_tokens: tokens };
    const body = whole([message('VERDICT: APPROVE')], { usage });
    const run = await review([() => eventStream([finished(body)])], {
      budgetUsd: budget,
    });
    assert.equal(run.cause, cause, String(tokens));
  }
});

test('openai-agents-api: a final event counts only for the status it names, and a plain answer is read as before', async () => {
  for (const [type, body, cause] of [
    ['response.completed', answer, null],
    ['response.failed', answer, 'invalid_response'],
    ['response.incomplete', answer, 'invalid_response'],
    ['response.completed', { ...answer, status: 'in_progress' }, 'invalid_response'],
    ['response.completed', undefined, 'invalid_response'],
  ] as const) {
    const run = await review([() => eventStream([event(type, { response: body })])]);
    assert.equal(run.cause, cause, type);
  }
  assert.equal((await review([() => Response.json(answer)])).text, 'VERDICT: APPROVE');
});

test('an answer cut off at its output limit says so, and another limit does not', async () => {
  const incomplete = (reason: string) =>
    event('response.incomplete', {
      response: whole([reasoning], {
        status: 'incomplete',
        extra: { incomplete_details: { reason } },
      }),
    });
  const ended = async (reason: string) =>
    (await review([() => eventStream([incomplete(reason)])])).cause;
  assert.equal(await ended('max_output_tokens'), 'output_limit_exceeded');
  assert.equal(await ended('content_filter'), 'content_rejected');
  const google = await exercise([
    () => Response.json(googleReply([{ text: 'cut' }], 'MAX_TOKENS')),
  ]);
  assert.equal(google.result.status === 'blocked' && google.result.cause, 'output_limit_exceeded');
});
