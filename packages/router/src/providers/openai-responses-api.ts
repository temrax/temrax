import { clearTimeout, setTimeout } from 'node:timers';
import type { Usage } from '@temrax/pricing';
import { responseBoundUsd, responseUsd } from '../spend.ts';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type { AttemptReport, AttemptRequest, Outcome, ProviderAdapter } from '../types.ts';
import { eventData, isEventStream } from './event-stream.ts';
import { field, text } from './process.ts';

export const OPENAI_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
// The router's own instructions; the job's text goes in the bound request only, so nothing
// reaches the provider that the data release did not check.
export const INSTRUCTIONS =
  'Answer the request. Read the review view only through the read functions; they hold everything released.';
export const PICTURE_INSTRUCTIONS =
  'Answer the request from the supplied pictures only. Do not use tools.';

// The most tokens one model response may generate, reasoning included (`max_output_tokens`): what
// every OpenAI model of the price catalog allows, because a high effort can think for long. Where the
// budget left does not cover that, a response gets the reduced limit. The worst case of a response the
// bound reserves is its limit plus its counted input.
export const MAX_OUTPUT_TOKENS = 128_000;
export const REDUCED_OUTPUT_TOKENS = 32_000;

// How the detail of an attempt over an API begins whose answer was cut off at its output limit.
export const OUTPUT_LIMIT = 'output_limit';

// The HTTP transport, `fetch` in production and a stub in tests.
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

// The read-only functions bound to the review view. The router answers each call of the model
// with `call`; dispatch hands every attempt the functions of its bound view.
export interface ReadFunctions {
  readonly definitions: readonly { readonly type: 'function'; readonly name: string }[];
  call(name: string, args: string): string;
}

export interface ResponsesApiLimits {
  // For OpenAI only the time of an attempt without a deadline. A job has one (`router.timeoutMs`).
  readonly turnMs: number;
  readonly functionCalls: number;
}

export const DEFAULT_LIMITS: ResponsesApiLimits = {
  turnMs: 45 * 60 * 1000,
  functionCalls: 300,
};

export interface ResponsesApiOptions {
  readonly transport: Transport;
  readonly baseUrl?: string;
  readonly limits?: Partial<ResponsesApiLimits>;
  readonly clock?: () => number;
}

type Json = Record<string, unknown>;

// The error codes that end API billing for a reason of money, not of availability. Only the code
// counts: an error type alone (for example a generic quota type) is no evidence and stops.
const LIMIT_CODES: Readonly<Record<string, Outcome>> = {
  credit_balance_exhausted: 'credit_exhausted',
  insufficient_quota: 'credit_exhausted',
  project_spend_limit_exceeded: 'spending_limit',
  organization_spend_limit_exceeded: 'spending_limit',
};

export function limitOutcome(error: unknown): Outcome | null {
  const code = text(field(error, 'code'));
  return code !== null && Object.hasOwn(LIMIT_CODES, code) ? LIMIT_CODES[code]! : null;
}

// An HTTP error answer. Only a model the API does not serve and a server-side failure count as
// unavailable; authentication, rate limits and refused requests stop.
export function statusOutcome(status: number, error: unknown): Outcome {
  if (status === 429) return limitOutcome(error) ?? 'rate_limited';
  if (status === 401 || status === 403) return 'authentication_failed';
  if (status === 404)
    return field(error, 'code') === 'model_not_found' ? 'unavailable' : 'invalid_response';
  if (status === 400 || status === 422) return 'content_rejected';
  if (status >= 500 && status <= 599) return 'unavailable';
  return 'invalid_response';
}

// A failure inside a stream that began with status 200. The code decides as the error status would have:
// the provider's own fault is unavailability. Any other failure of a response that ran stops.
export function streamOutcome(error: unknown): Outcome {
  const code = field(error, 'code');
  if (code === 'server_error') return 'unavailable';
  if (code === 'rate_limit_exceeded') return 'rate_limited';
  return limitOutcome(error) ?? 'interrupted';
}

// The usage of one response in the provider-neutral form: the input and output counts are
// required; the cached, cache-write and reasoning details are kept only where reported, so a
// missing detail is priced at the highest rate it may have, never as zero.
export function responsesUsage(native: unknown): Usage | null {
  const input = count(field(native, 'input_tokens'));
  const output = count(field(native, 'output_tokens'));
  if (input === undefined || output === undefined) return null;
  const inputDetails = field(native, 'input_tokens_details');
  const cached = count(field(inputDetails, 'cached_tokens'));
  const written = count(field(inputDetails, 'cache_write_tokens'));
  const split = field(inputDetails, 'cache_write_tokens_details');
  const ttl30m = count(field(split, 'ttl_30m_tokens'));
  const ttl12h = count(field(split, 'ttl_12h_tokens'));
  const reasoning = count(field(field(native, 'output_tokens_details'), 'reasoning_tokens'));
  const details = {
    ...(cached === undefined ? {} : { cached_tokens: cached }),
    ...(written === undefined ? {} : { cache_write_tokens: written }),
    ...(ttl30m === undefined || ttl12h === undefined
      ? {}
      : { cache_write_tokens_details: { ttl_30m_tokens: ttl30m, ttl_12h_tokens: ttl12h } }),
  };
  return {
    input_tokens: input,
    output_tokens: output,
    ...(Object.keys(details).length === 0 ? {} : { input_tokens_details: details }),
    ...(reasoning === undefined ? {} : { output_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

// The sum of the usages of an attempt's responses (undefined before the first); null as soon as
// one of them is unknown.
function addUsage(total: Usage | null | undefined, next: Usage | null): Usage | null {
  if (total === undefined) return next;
  if (total === null || next === null) return null;
  const sum = (a: number | undefined, b: number | undefined) =>
    a === undefined || b === undefined ? undefined : a + b;
  const a = total.input_tokens_details ?? {};
  const b = next.input_tokens_details ?? {};
  const cached = sum(a.cached_tokens, b.cached_tokens);
  const written = sum(a.cache_write_tokens, b.cache_write_tokens);
  const ttl30m = sum(
    a.cache_write_tokens_details?.ttl_30m_tokens,
    b.cache_write_tokens_details?.ttl_30m_tokens,
  );
  const ttl12h = sum(
    a.cache_write_tokens_details?.ttl_12h_tokens,
    b.cache_write_tokens_details?.ttl_12h_tokens,
  );
  const reasoning = sum(
    total.output_tokens_details?.reasoning_tokens,
    next.output_tokens_details?.reasoning_tokens,
  );
  const details = {
    ...(cached === undefined ? {} : { cached_tokens: cached }),
    ...(written === undefined ? {} : { cache_write_tokens: written }),
    ...(ttl30m === undefined || ttl12h === undefined
      ? {}
      : { cache_write_tokens_details: { ttl_30m_tokens: ttl30m, ttl_12h_tokens: ttl12h } }),
  };
  return {
    input_tokens: total.input_tokens! + next.input_tokens!,
    output_tokens: total.output_tokens! + next.output_tokens!,
    ...(Object.keys(details).length === 0 ? {} : { input_tokens_details: details }),
    ...(reasoning === undefined ? {} : { output_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

// A structured refusal of the model: a refusal content part of an output message. No text is
// compared. A refusal goes to no other model.
export function refusalItem(item: unknown): boolean {
  const content = field(item, 'content');
  return (
    field(item, 'type') === 'message' &&
    Array.isArray(content) &&
    content.some((part) => field(part, 'type') === 'refusal')
  );
}

// The output items a response may hold and the router sends back unchanged with the next request:
// the model's reasoning (encrypted by the provider), its messages and its calls of the read
// functions. Any other item stops the attempt.
const REPLAYED = ['reasoning', 'message', 'function_call'];

// The events that end a streamed response. Each holds the whole response, whose status it names.
const FINAL_EVENTS = ['response.completed', 'response.incomplete', 'response.failed'];

// One review or role call over the OpenAI Responses API. Each model response is one stateless
// request (`store: false`): the router sends the bound request, the read functions and every
// earlier output item and function result again, answers every function call of a response once
// with its read function, and keeps the job budget with the usage the provider reports for each
// response.
async function runResponses(
  options: ResponsesApiOptions,
  request: AttemptRequest,
): Promise<AttemptReport> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const clock = options.clock ?? Date.now;
  const base = options.baseUrl ?? DEFAULT_BASE_URL;
  const key = request.credential;
  if (key === null) return report('authentication_failed', { detail: 'API billing without key' });
  if (!MODEL_PATTERN.test(request.model) || !OPENAI_EFFORTS.includes(request.effort))
    return report('invalid_response', { detail: 'model or effort outside the allowed form' });
  const functions = request.release?.functions;
  if (!functions) return report('invalid_response', { detail: 'no released view' });
  const names = functions.definitions.map((definition) => definition.name).sort();
  const spend = request.spend;

  // The turn ends at its limit or the request deadline even when a request hangs: the timer aborts
  // every request of the turn.
  const controller = new AbortController();
  const stopOnCaller = () => controller.abort();
  if (request.signal?.aborted) controller.abort();
  request.signal?.addEventListener('abort', stopOnCaller);
  const started = clock();
  const deadline = request.deadline ?? started + limits.turnMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // With the real clock, `setTimeout` can wake before `Date.now()` reaches `deadline` when the
  // event loop's cached tick lags behind wall time; re-arm until the clock reaches `deadline` so
  // the job does not report an early abort as a non-time limit.
  const arm = () => {
    if (controller.signal.aborted) return;
    const left = deadline - clock();
    if (left <= 0) {
      controller.abort();
      return;
    }
    timer = setTimeout(
      options.clock ? () => controller.abort() : arm,
      Math.min(Math.ceil(left), 2_147_483_647),
    );
  };
  arm();
  const expiry = () =>
    request.signal?.aborted
      ? report('interrupted', { detail: 'aborted' })
      : report('limit_exceeded', { detail: 'turn limit or deadline reached' });
  const expired = () => clock() >= deadline;

  // A request body as JSON text, or null when a value is too deeply nested to write.
  const write = (body: unknown): string | null => {
    try {
      return JSON.stringify(body);
    } catch {
      return null;
    }
  };
  const post = async (route: string, payload: string) => {
    const response = await options.transport(`${base}${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key.reveal()}`,
        'Content-Type': 'application/json',
      },
      body: payload,
      signal: controller.signal,
    });
    // A response is streamed: Node ends a request that stays silent for five minutes, and a model can
    // think for longer. The provider shows life in between, and the last event holds the response.
    if (response.ok && response.body !== null && isEventStream(response)) {
      for await (const event of eventData(response.body)) {
        const type = text(field(event, 'type'));
        if (type !== null && FINAL_EVENTS.includes(type)) {
          const json = field(event, 'response');
          const isNamed = type === `response.${text(field(json, 'status'))}`;
          return { status: response.status, json: isNamed ? json : undefined, isStream: true };
        }
        if (type === 'error')
          return {
            status: response.status,
            json: undefined,
            isStream: true,
            error: field(event, 'error') ?? event,
          };
      }
      throw new Error('the stream ended without its final event');
    }
    const raw = await response.text();
    let json: unknown;
    try {
      json = raw ? JSON.parse(raw) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, json, isStream: false };
  };

  // What the attempt has spent by its own account, in US dollars: each finished response priced
  // from the usage it reported at the tier that applied, a response without usable usage at its
  // worst case.
  let spentUsd = 0;
  let budgetReached = false;
  let usage: Usage | null | undefined;
  let evidencedModel: string | null = null;
  let refused = false;
  let answer: string | null = null;
  let stop: AttemptReport | null = null;
  const answered = new Set<string>();
  const halt = (outcome: Outcome, detail: string) => {
    stop ??= report(outcome, { detail });
  };
  // A request that failed: one the turn's own timer or the caller aborted is a limit or an
  // interruption; only a request that failed by itself is unavailability.
  const failed = (detail: string) => {
    if (controller.signal.aborted) {
      const halted = expiry();
      halt(halted.outcome, halted.detail ?? 'aborted');
    } else halt('unavailable', detail);
  };

  // Every response reads the bound request, the router's instructions and the read functions, and
  // each earlier output item and function result: the request below holds nothing else.
  const pictureOnly = Boolean(request.pictures?.length);
  const expectedNames = pictureOnly ? [] : names;
  const content = request.pictures
    ? [
        { type: 'input_text', text: request.prompt },
        ...request.pictures.map((picture) => ({
          type: 'input_image',
          image_url: `data:${picture.type};base64,${picture.base64}`,
        })),
      ]
    : request.prompt;
  const input: unknown[] = [{ type: 'message', role: 'user', content }];
  const shape = () => ({
    model: request.model,
    instructions: pictureOnly ? PICTURE_INSTRUCTIONS : INSTRUCTIONS,
    input,
    tools: pictureOnly ? [] : functions.definitions,
    ...(pictureOnly ? {} : { tool_choice: 'auto', parallel_tool_calls: true }),
    reasoning: { effort: request.effort },
    truncation: 'disabled',
  });

  // Checks what the provider says it ran: the requested model and effort, exactly the expected
  // read functions as tools (none for picture checks), and no stored response.
  const verify = (response: unknown): boolean => {
    evidencedModel = text(field(response, 'model'));
    if (
      evidencedModel !== request.model ||
      field(field(response, 'reasoning'), 'effort') !== request.effort
    ) {
      halt('model_mismatch', 'the response names another model or effort');
      return false;
    }
    const tools = field(response, 'tools');
    const list = Array.isArray(tools) ? tools : [];
    if (
      list.length !== expectedNames.length ||
      list.some((tool) => field(tool, 'type') !== 'function') ||
      list
        .map((tool) => String(field(tool, 'name')))
        .sort()
        .join('\n') !== expectedNames.join('\n') ||
      field(response, 'store') !== false
    ) {
      halt('invalid_response', 'the response does not run exactly the read functions unstored');
      return false;
    }
    return true;
  };

  try {
    let first = true;
    for (;;) {
      if (expired()) {
        halt('limit_exceeded', 'turn limit reached');
        break;
      }
      // Under a budget the provider counts the input of the next response before it runs; the
      // response starts only when the spend so far and its worst case stay within the budget.
      let worst = 0;
      let outputLimit = MAX_OUTPUT_TOKENS;
      let counted: number | null = null;
      const counting = write(shape());
      if (counting === null) {
        halt('invalid_response', 'the next request cannot be written');
        break;
      }
      if (spend !== undefined) {
        let reply;
        try {
          reply = await post('/responses/input_tokens', counting);
        } catch {
          failed('no answer to the input count');
          break;
        }
        if (reply.status >= 300) {
          halt(
            statusOutcome(reply.status, field(reply.json, 'error')),
            `the input count answered ${reply.status}`,
          );
          break;
        }
        counted = count(field(reply.json, 'input_tokens')) ?? null;
        if (counted === null) {
          halt('invalid_response', 'the input count has no token count');
          break;
        }
        worst = responseBoundUsd(spend, counted, outputLimit);
        if (!(spentUsd + worst <= spend.remainingUsd)) {
          outputLimit = REDUCED_OUTPUT_TOKENS;
          worst = responseBoundUsd(spend, counted, outputLimit);
        }
        if (!(spentUsd + worst <= spend.remainingUsd)) {
          budgetReached = true;
          halt(
            'limit_exceeded',
            first
              ? 'the budget allows no model response'
              : 'the budget allows no further model response',
          );
          break;
        }
      }
      first = false;
      const creating = write({
        ...shape(),
        max_output_tokens: outputLimit,
        store: false,
        include: ['reasoning.encrypted_content'],
        stream: true,
      })!;
      let reply;
      try {
        reply = await post('/responses', creating);
      } catch {
        // A response that may have run but reported nothing counts at its worst case.
        spentUsd += worst;
        usage = null;
        failed('no answer to the response request');
        break;
      }
      const response = reply.json;
      const native = reply.status < 300 ? field(response, 'usage') : undefined;
      const reported = native === undefined ? null : responsesUsage(native);
      const status = reply.status < 300 ? text(field(response, 'status')) : null;
      // Each count the provider reports, read on its own: a count that is no count, or more input
      // than was counted, or more output than the request allowed, shows that the worst case did
      // not hold, even when the rest of the usage is missing.
      const reportedInput = field(native, 'input_tokens');
      const reportedOutput = field(native, 'output_tokens');
      const beyond = (value: unknown, limit: number | null) => {
        if (value === undefined || value === null) return false;
        const tokens = count(value);
        return tokens === undefined || (limit !== null && tokens > limit);
      };
      const exceeded = beyond(reportedInput, counted) || beyond(reportedOutput, outputLimit);
      if (spend !== undefined) {
        // A completed response within its worst case costs what its usage says. Any other response
        // counts at least at its worst case; one beyond it at the bound of what it reported.
        const priced = reported === null ? null : responseUsd(spend, reported);
        let charge =
          priced !== null && status === 'completed' && !exceeded
            ? priced
            : Math.max(priced ?? 0, worst);
        if (exceeded)
          charge = Math.max(
            charge,
            responseBoundUsd(
              spend,
              Math.max(count(reportedInput) ?? 0, counted ?? 0),
              Math.max(count(reportedOutput) ?? 0, outputLimit),
            ),
          );
        spentUsd += charge;
      }
      usage = addUsage(usage, reported);
      if (reply.status >= 300) {
        halt(
          statusOutcome(reply.status, field(response, 'error')),
          `the response request answered ${reply.status}`,
        );
        break;
      }
      if (reply.error !== undefined) {
        halt(streamOutcome(reply.error), 'the response ended with an error');
        break;
      }
      if (!response || typeof response !== 'object' || Array.isArray(response)) {
        halt('invalid_response', 'the response is not readable');
        break;
      }
      if (!verify(response)) break;
      if (exceeded) {
        halt('invalid_response', 'the response used more tokens than its worst case allowed');
        break;
      }
      const output = field(response, 'output');
      const items = Array.isArray(output) ? output : [];
      if (items.some(refusalItem)) {
        refused = true;
        break;
      }
      if (status === 'incomplete') {
        const reason = field(field(response, 'incomplete_details'), 'reason');
        if (reason === 'max_output_tokens')
          halt('limit_exceeded', `${OUTPUT_LIMIT}: the response was cut off`);
        else if (reason === 'content_filter') halt('content_rejected', 'the response was filtered');
        else halt('interrupted', 'the response ended incomplete');
        break;
      }
      if (status === 'failed') {
        const error = field(response, 'error');
        halt(
          reply.isStream ? streamOutcome(error) : (limitOutcome(error) ?? 'interrupted'),
          'the response failed',
        );
        break;
      }
      if (
        status !== 'completed' ||
        items.some((item) => !REPLAYED.includes(String(field(item, 'type'))))
      ) {
        halt('invalid_response', 'the response is not a completed answer of known items');
        break;
      }
      const calls = items.filter((item) => field(item, 'type') === 'function_call');
      if (pictureOnly && calls.length > 0) {
        halt('invalid_response', 'a picture check does not allow function calls');
        break;
      }
      if (calls.length === 0) {
        answer = items
          .filter((item) => field(item, 'type') === 'message')
          .flatMap((item) => {
            const content = field(item, 'content');
            return Array.isArray(content) ? content : [];
          })
          .filter((part) => field(part, 'type') === 'output_text')
          .map((part) => text(field(part, 'text')) ?? '')
          .join('\n');
        break;
      }
      // The output goes back unchanged, except that each call carries its arguments as the JSON
      // text the router read: the documented form, and never a value too deep to write.
      const read = new Map<unknown, string>();
      const results: Json[] = [];
      for (const call of calls) {
        const id = text(field(call, 'call_id'));
        if (id === null || answered.has(id)) {
          halt('invalid_response', 'a function call without a new call id');
          break;
        }
        answered.add(id);
        if (answered.size > limits.functionCalls || expired()) {
          halt('limit_exceeded', 'turn limit reached');
          break;
        }
        // The Responses API sends a call's arguments as JSON text; a JSON object is read as well.
        // The read function checks either form, so a value of another shape is refused there. A
        // value too deeply nested to write as text is refused as this call's arguments (`null` is
        // no argument record), not as a failure of the whole attempt.
        const given = field(call, 'arguments') ?? '';
        let argumentText = 'null';
        try {
          argumentText = typeof given === 'string' ? given : JSON.stringify(given);
        } catch {
          // stays `null`
        }
        let result: string;
        try {
          result = functions.call(String(field(call, 'name')), argumentText);
        } catch {
          halt('invalid_response', 'a read function failed');
          break;
        }
        read.set(call, argumentText);
        results.push({ type: 'function_call_output', call_id: id, output: result });
      }
      if (stop) break;
      input.push(
        ...items.map((item) =>
          read.has(item) ? { ...(item as Json), arguments: read.get(item) } : item,
        ),
        ...results,
      );
    }
    const known = {
      evidencedModel,
      usage: usage ?? null,
      ...(spend === undefined ? {} : { spentUsd }),
    };
    // A refusal outranks every other end, as with the Claude CLI; a budget stop keeps its signal.
    if (refused)
      return report('model_refused', { ...known, detail: 'the model refused', budgetReached });
    const halted = stop as AttemptReport | null;
    if (halted) return { ...halted, ...known, ...(budgetReached ? { budgetReached: true } : {}) };
    return report('completed', { ...known, text: answer });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener('abort', stopOnCaller);
  }
}

// The OpenAI Responses API under API billing. The channel keeps the name the result schema
// (version 1) gives the OpenAI API channel. A review may switch to the subscription on exhausted
// credit, a reached spending limit or unavailability; a role call runs on the API only.
export function responsesApiProvider(options: ResponsesApiOptions): ProviderAdapter {
  const url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new TypeError('openai-agents-api: the base URL must be https without credentials');
  return {
    execution: {
      read: true,
      write: false,
      workLocation: { kind: 'remote', path: null },
      providerSession: 'custom',
      confirmedEnd: false,
    },
    id: 'openai-agents-api',
    provider: 'openai',
    billing: 'api',
    operations: ['review', 'role'],
    usageFormat: 'openai-responses',
    readsView: 'functions',
    endpoint: url.href,
    switchReasons: { review: ['credit_exhausted', 'spending_limit', 'unavailable'] },
    attempt: (request) => runResponses(options, request),
  };
}
