import { randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import type { Usage } from '@temrax/pricing';
import { boundUsd, highestRates, stepRates } from '../spend.ts';
import type { SpendRates } from '../types.ts';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type { AttemptReport, AttemptRequest, Outcome, ProviderAdapter } from '../types.ts';
import { field, text } from './process.ts';

export const OPENAI_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
// The router's own instructions; the job's text goes in the bound request only, so nothing
// reaches the session that the data release did not check.
export const INSTRUCTIONS =
  'Answer the request. Read the review view only through the read functions; they hold everything released.';

// The HTTP transport, `fetch` in production and a stub in tests.
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

// The read-only functions bound to the review view. The router answers each call of the model
// with `call`; dispatch hands every attempt the functions of its bound view.
export interface ReadFunctions {
  readonly definitions: readonly { readonly type: 'function'; readonly name: string }[];
  call(name: string, args: string): string;
}

export interface AgentsApiLimits {
  readonly turnMs: number;
  readonly functionCalls: number;
  readonly reconnects: number;
  readonly usagePolls: number;
  readonly usagePollMs: number;
  // The bound of each cleanup request (cancel, wait, usage, delete).
  readonly cleanupMs: number;
}

export const DEFAULT_LIMITS: AgentsApiLimits = {
  turnMs: 45 * 60 * 1000,
  functionCalls: 300,
  reconnects: 3,
  usagePolls: 20,
  usagePollMs: 15 * 1000,
  cleanupMs: 60 * 1000,
};

export interface AgentsApiOptions {
  readonly transport: Transport;
  readonly baseUrl?: string;
  readonly limits?: Partial<AgentsApiLimits>;
  readonly sleep?: (ms: number) => Promise<void>;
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

export async function* serverEvents(response: Response): AsyncGenerator<Json> {
  if (!response.body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.search(/\r?\n\r?\n/u)) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index).replace(/^\r?\n\r?\n/u, '');
      const data = block
        .split(/\r?\n/u)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      const value: unknown = JSON.parse(data);
      if (value && typeof value === 'object' && !Array.isArray(value)) yield value as Json;
    }
  }
}

export function agentsUsage(native: unknown): Usage | null {
  const input = count(field(native, 'input_tokens'));
  const output = count(field(native, 'output_tokens'));
  if (input === undefined || output === undefined) return null;
  const cached = count(field(field(native, 'input_tokens_details'), 'cached_tokens'));
  const reasoning = count(field(field(native, 'output_tokens_details'), 'reasoning_tokens'));
  return {
    input_tokens: input,
    output_tokens: output,
    ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }),
    ...(reasoning === undefined ? {} : { output_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

// Under a spend limit the turn's cost is bounded without the provider's usage, which arrives only
// at its end. A token is at least one UTF-8 byte, so the bytes of everything the model reads bound
// its input tokens; every model step reads the whole context again; a step writes the output it
// shows plus at most this many tokens it does not show. No step starts whose bound would pass the
// remaining budget.
export const STEP_OUTPUT_ALLOWANCE = 4096;

const utf8 = (value: string) => Buffer.byteLength(value, 'utf8');

const TERMINAL = /^agent\.session\.turn\.(completed|failed|cancelled)$/u;

// A structured refusal of the model: a refusal event, a refusal content part or output item, or a
// `refusal` stop reason. No text is compared. A refusal goes to no other model.
export function refusalEvent(event: Record<string, unknown>): boolean {
  const type = text(event.type) ?? '';
  if (/(^|[._])refusal([._]|$)/u.test(type)) return true;
  const parts = [event.part, event.item, event.turn, event];
  const content = field(event.item, 'content');
  if (Array.isArray(content)) parts.push(...content);
  return parts.some(
    (part) =>
      field(part, 'type') === 'refusal' ||
      field(part, 'stop_reason') === 'refusal' ||
      field(part, 'finish_reason') === 'refusal',
  );
}

// One review or role call over the OpenAI Agents API: a session without environment and with only
// the read functions, every call of the model answered once, the session cancelled if its turn
// did not end and deleted in every case.
async function runSession(
  options: AgentsApiOptions,
  request: AttemptRequest,
): Promise<AttemptReport> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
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
  let context =
    utf8(INSTRUCTIONS) + utf8(JSON.stringify(functions.definitions)) + utf8(request.prompt);
  // The bound in US dollars of every admitted step and everything shown so far, and the rates of the
  // step that runs now.
  let bound = 0;
  let rates: SpendRates | null = null;
  let budgetReached = false;
  // The model answers its function calls in responses: one response may make several calls, and the
  // provider runs the next response only once every call has its result. It announces each
  // response it starts with `agent.session.in_progress`. When it announced the first response
  // before the first function call, one reservation stands for one response: `waiting` holds the
  // reservation, in US dollars, of the response that has not started yet, and the announcement of
  // a response starts it. Without that first announcement every function result reserves a step
  // of its own.
  let waiting: number | null = null;
  let announced = false;
  let perResponse = false;
  let decided = false;
  const announce = (type: string) => {
    if (type !== 'agent.session.in_progress') return;
    if (!decided) announced = true;
    waiting = null;
  };
  const decide = () => {
    if (decided) return;
    decided = true;
    perResponse = announced;
  };
  const shownOutput = (size: number) => {
    if (rates !== null) bound += boundUsd(rates, 0, size);
  };
  // Usage the provider reports with a new function call, while the model waits for its result,
  // counts every token of the finished steps, in tiers it does not split. Priced at the highest
  // rates, with one more output allowance as margin, it replaces the estimate of those steps when
  // it is lower. It counts only once, before the next step is admitted, and only when it grew: a
  // repeated event or an older report never takes back the reservation of an admitted step.
  let lastReported = -1;
  const reported = (native: unknown, actions: unknown) => {
    if (spend === undefined) return;
    const fresh =
      Array.isArray(actions) &&
      actions.some((action) => {
        const id = text(field(action, 'call_id'));
        return field(action, 'type') === 'function_call' && id !== null && !answered.has(id);
      });
    if (!fresh) return;
    const counted = agentsUsage(native);
    const input = counted?.input_tokens;
    const output = counted?.output_tokens;
    if (input === undefined || output === undefined) return;
    if (!(input + output > lastReported)) return;
    lastReported = input + output;
    const top = highestRates(spend);
    const exact = boundUsd(top, input, output) + boundUsd(top, 0, STEP_OUTPUT_ALLOWANCE);
    // A response that has not started is no finished step: its reservation stays.
    const pending = perResponse && waiting !== null ? waiting : 0;
    bound = Math.min(bound, exact + pending);
  };
  // Text the model shows is output of its step and context of the next one. Every text delta and
  // every finished text counts in full, so a text sent both ways counts twice: the bound only gets
  // stricter, and no text depends on matching its pieces.
  const shownText = (type: string, event: Json) => {
    let size = 0;
    if (type.endsWith('.delta') && typeof event.delta === 'string') size = utf8(event.delta);
    else if (type.endsWith('.done') && typeof event.text === 'string') size = utf8(event.text);
    shownOutput(size);
    context += size;
  };
  // Admits the next model step, or refuses it when its bound would pass the remaining budget. While
  // reservations stand for whole responses, a response that has not started yet holds one
  // reservation: a later function result of the same response raises it to the grown context
  // instead of adding a step. The context only grows and the upper tier keeps every lower rate, so
  // a raised reservation never holds less than before.
  const admitStep = (): boolean => {
    if (spend === undefined) return true;
    const next = stepRates(spend, context);
    const step = boundUsd(next, context, STEP_OUTPUT_ALLOWANCE);
    const held = perResponse && waiting !== null ? waiting : 0;
    if (!(bound - held + step <= spend.remainingUsd)) {
      budgetReached = true;
      return false;
    }
    bound += step - held;
    rates = next;
    waiting = step;
    return true;
  };
  if (!admitStep())
    return report('limit_exceeded', {
      detail: 'the budget allows no model step',
      budgetReached: true,
    });

  // The turn ends at its limit or the request deadline even when the stream or a request hangs:
  // the timer aborts every request of the turn. Cleanup requests have their own bound.
  const controller = new AbortController();
  const stopOnCaller = () => controller.abort();
  if (request.signal?.aborted) controller.abort();
  request.signal?.addEventListener('abort', stopOnCaller);
  const started = clock();
  const budget = Math.min(
    limits.turnMs,
    request.deadline === undefined ? Number.POSITIVE_INFINITY : request.deadline - started,
  );
  const timer = setTimeout(() => controller.abort(), Math.max(0, Math.min(budget, 2147483647)));
  const expiry = () =>
    request.signal?.aborted
      ? report('interrupted', { detail: 'aborted' })
      : report('limit_exceeded', { detail: 'turn limit or deadline reached' });
  const expired = () =>
    clock() - started > limits.turnMs ||
    (request.deadline !== undefined && clock() >= request.deadline);

  const call = async (
    method: string,
    route: string,
    {
      body,
      stream = false,
      idempotent = false,
      cleanup = false,
    }: { body?: unknown; stream?: boolean; idempotent?: boolean; cleanup?: boolean } = {},
  ) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key.reveal()}`,
      'OpenAI-Beta': 'agents=v1',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotent) headers['Idempotency-Key'] = randomUUID();
    const response = await options.transport(`${base}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: cleanup ? AbortSignal.timeout(limits.cleanupMs) : controller.signal,
    });
    if (stream && response.ok) return { status: response.status, response, json: undefined };
    const raw = await response.text();
    let json: unknown;
    try {
      json = raw ? JSON.parse(raw) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, response: undefined, json };
  };

  let session: string | null = null;
  let verified = false;
  let stop: AttemptReport | null = null;
  let terminal: { type: string; error: unknown } | null = null;
  let answer: string | null = null;
  let refused = false;
  let usage: Usage | null = null;
  let evidencedModel: string | null = null;
  let turn: string | null = null;
  const answered = new Set<string>();
  const halt = (outcome: Outcome, detail: string) => {
    stop ??= report(outcome, { detail });
    return 'stop' as const;
  };

  const verify = (created: unknown): boolean => {
    const agent = field(created, 'agent');
    evidencedModel = text(field(agent, 'model'));
    if (
      evidencedModel !== request.model ||
      field(field(agent, 'reasoning'), 'effort') !== request.effort
    ) {
      halt('model_mismatch', 'the session runs another model or effort');
      return false;
    }
    const tools = field(agent, 'tools');
    const list = Array.isArray(tools) ? tools : [];
    if (
      list.length !== names.length ||
      list.some((tool) => field(tool, 'type') !== 'function') ||
      list
        .map((tool) => String(field(tool, 'name')))
        .sort()
        .join('\n') !== names.join('\n') ||
      field(field(created, 'environment'), 'type') !== 'none'
    ) {
      halt('invalid_response', 'the session does not have exactly the read functions');
      return false;
    }
    return true;
  };

  const respond = async (actions: unknown) => {
    for (const action of Array.isArray(actions) ? actions : []) {
      const id = text(field(action, 'call_id'));
      if (field(action, 'type') !== 'function_call' || id === null || answered.has(id)) continue;
      if (!verified) return halt('invalid_response', 'a function call before the session check');
      answered.add(id);
      if (answered.size > limits.functionCalls || expired())
        return halt('limit_exceeded', 'turn limit reached');
      turn ??= text(field(action, 'turn_id'));
      // The Agents API sends a call's arguments as a JSON object; JSON text is read as well. The
      // read function checks either form, so a value of another shape is refused there. A value
      // too deeply nested to write as text is refused as this call's arguments (`null` is no
      // argument record), not as a failure of the whole attempt.
      const given = field(action, 'arguments') ?? '';
      let argumentText = 'null';
      try {
        argumentText = typeof given === 'string' ? given : JSON.stringify(given);
      } catch {
        // stays `null`
      }
      const name = String(field(action, 'name'));
      let output: string;
      try {
        output = functions.call(name, argumentText);
      } catch {
        return halt('invalid_response', 'a read function failed');
      }
      // The call is output the model showed; call and result are context of the next step,
      // which starts only when its bound stays within the budget.
      const shown = utf8(name) + utf8(argumentText);
      shownOutput(shown);
      context += shown + utf8(output);
      if (!admitStep()) return halt('limit_exceeded', 'the budget allows no further model step');
      let sent;
      try {
        sent = await call('POST', `/agents/sessions/${session}/events`, {
          idempotent: true,
          body: {
            events: [
              {
                type: 'agent.session.input.tool_result',
                turn_id: field(action, 'turn_id'),
                call_id: id,
                success: true,
                output,
              },
            ],
          },
        });
      } catch {
        // A request the turn's own timer or the caller aborted is a limit or an interruption;
        // only a request that failed by itself is unavailability.
        if (controller.signal.aborted) {
          const halted = expiry();
          return halt(halted.outcome, halted.detail ?? 'aborted');
        }
        return halt('unavailable', 'no answer to a function result');
      }
      if (sent.status >= 300)
        return halt(
          statusOutcome(sent.status, field(sent.json, 'error')),
          `function result answered ${sent.status}`,
        );
    }
    return undefined;
  };

  const consume = async (response: Response): Promise<'terminal' | 'stop' | 'eof'> => {
    try {
      for await (const event of serverEvents(response)) {
        const type = text(event.type) ?? '';
        // The session id is taken first, so even an expired turn is cancelled and deleted.
        if (type === 'agent.session.created') session = text(field(event.session, 'id'));
        session ??= text(event.session_id);
        turn ??= text(event.turn_id);
        if (expired()) return halt('limit_exceeded', 'turn limit reached');
        if (type === 'agent.session.created') {
          if (!verify(event.session)) return 'stop';
          verified = true;
        }
        announce(type);
        if (type === 'agent.session.requires_action') {
          decide();
          reported(field(event.session, 'usage'), field(event.session, 'required_actions'));
          const required = field(event.session, 'required_actions');
          if (Array.isArray(required)) await respond(required);
          else {
            const state = await call('GET', `/agents/sessions/${session}`);
            if (state.status >= 300)
              return halt(
                statusOutcome(state.status, field(state.json, 'error')),
                `the session state answered ${state.status}`,
              );
            await respond(field(state.json, 'required_actions'));
          }
          if (stop) return 'stop';
        }
        if (type.endsWith('.delta') || type.endsWith('.done')) shownText(type, event);
        if (type === 'agent.session.turn.output_text.done') answer = text(event.text);
        if (refusalEvent(event)) refused = true;
        if (TERMINAL.test(type)) {
          if (!verified) return halt('invalid_response', 'a turn ended before the session check');
          terminal = { type, error: field(event.turn, 'error') ?? event.error ?? null };
          turn = text(event.turn_id) ?? turn;
          usage = agentsUsage(event.usage ?? field(event.turn, 'usage'));
          return 'terminal';
        }
        if (type === 'agent.session.failed' || type === 'error') {
          const limit = limitOutcome(event.error ?? field(event.session, 'error'));
          return halt(limit ?? 'interrupted', 'the session failed');
        }
      }
    } catch (error) {
      // An unreadable event is an invalid answer, never unavailability.
      if (error instanceof SyntaxError) return halt('invalid_response', 'malformed event');
      // A broken stream counts as ended; the bounded reconnect decides.
    }
    if (controller.signal.aborted) {
      const halted = expiry();
      return halt(halted.outcome, halted.detail ?? 'aborted');
    }
    return 'eof';
  };

  try {
    let created;
    try {
      created = await call('POST', '/agents/sessions', {
        stream: true,
        body: {
          agent: {
            model: request.model,
            reasoning: { effort: request.effort },
            instructions: INSTRUCTIONS,
            tools: functions.definitions,
          },
          environment: { type: 'none' },
          input: request.prompt,
          stream: true,
        },
      });
    } catch {
      return controller.signal.aborted
        ? expiry()
        : report('unavailable', { detail: 'no answer to the session request' });
    }
    if (!created.response)
      return report(statusOutcome(created.status, field(created.json, 'error')), {
        detail: `the session request answered ${created.status}`,
      });
    let state = await consume(created.response);
    let reconnects = 0;
    // Under a spend limit the bound needs every event of the turn; after a lost stream no event
    // stream or session state proves what the model showed meanwhile, so the attempt stops.
    if (state === 'eof' && spend !== undefined) {
      budgetReached = true;
      halt('limit_exceeded', 'the event stream was lost; the bound cannot be kept');
    }
    while (state === 'eof' && spend === undefined) {
      if (session === null || reconnects >= limits.reconnects) {
        halt('unavailable', 'the event stream ended without a terminal event');
        break;
      }
      reconnects += 1;
      try {
        // An error answer during the reconnect is classified like any other: only a server-side
        // failure is unavailability; authentication, rate limits and refusals stop.
        const current = await call('GET', `/agents/sessions/${session}`);
        if (current.status >= 300) {
          halt(
            statusOutcome(current.status, field(current.json, 'error')),
            `the session state answered ${current.status}`,
          );
          break;
        }
        await respond(field(current.json, 'required_actions'));
        if (stop) break;
        const reopened = await call('GET', `/agents/sessions/${session}/events?stream=true`, {
          stream: true,
        });
        if (!reopened.response) {
          halt(
            statusOutcome(reopened.status, field(reopened.json, 'error')),
            `the reopened stream answered ${reopened.status}`,
          );
          break;
        }
        state = await consume(reopened.response);
      } catch {
        if (controller.signal.aborted) {
          const halted = expiry();
          halt(halted.outcome, halted.detail ?? 'aborted');
          break;
        }
        state = 'eof';
      }
    }
    if (session !== null && terminal === null) {
      try {
        await call('POST', `/agents/sessions/${session}/events`, {
          idempotent: true,
          cleanup: true,
          body: { events: [{ type: 'agent.session.input.cancel' }] },
        });
        for (let poll = 0; poll < 10; poll++) {
          const current = await call('GET', `/agents/sessions/${session}`, { cleanup: true });
          if (field(current.json, 'status') !== 'in_progress') break;
          await sleep(3000);
        }
      } catch {
        // The deletion below still runs.
      }
    }
    // Usage may arrive late; missing usage is never 0.
    for (let poll = 1; session !== null && usage === null && poll <= limits.usagePolls; poll++) {
      await sleep(limits.usagePollMs);
      try {
        const read = await call(
          'GET',
          turn ? `/agents/sessions/${session}/turns/${turn}` : `/agents/sessions/${session}`,
          { cleanup: true },
        );
        usage = agentsUsage(field(read.json, 'usage'));
      } catch {
        usage = null;
      }
    }
    const known = { evidencedModel, usage };
    // A refusal outranks every other end, as with the Claude CLI; a budget stop keeps its signal.
    if (refused)
      return report('model_refused', { ...known, detail: 'the model refused', budgetReached });
    const ended = terminal as { type: string; error: unknown } | null;
    const halted = stop as AttemptReport | null;
    if (halted) return { ...halted, ...known, ...(budgetReached ? { budgetReached: true } : {}) };
    if (ended?.type === 'agent.session.turn.completed')
      return report('completed', { ...known, text: answer });
    if (ended?.type === 'agent.session.turn.failed')
      return report(limitOutcome(ended.error) ?? 'interrupted', {
        ...known,
        detail: 'the turn failed',
      });
    return report('interrupted', { ...known, detail: 'the turn was cancelled' });
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', stopOnCaller);
    if (session !== null) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const removed = await call('DELETE', `/agents/sessions/${session}`, {
          cleanup: true,
        }).catch(() => ({
          status: 0,
        }));
        if ((removed.status >= 200 && removed.status < 300) || removed.status === 404) break;
        if ((removed.status !== 409 && removed.status !== 0) || attempt === 3) break;
        await sleep(5000 * attempt);
      }
    }
  }
}

// The OpenAI Agents API under API billing. A review may switch to the subscription on exhausted
// credit, a reached spending limit or unavailability; a role call runs on the API only.
export function agentsApiProvider(options: AgentsApiOptions): ProviderAdapter {
  const url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new TypeError('openai-agents-api: the base URL must be https without credentials');
  return {
    execution: {
      read: true,
      write: false,
      workLocation: { kind: 'remote', path: null },
      providerSession: 'agents-session',
      confirmedEnd: false,
    },
    id: 'openai-agents-api',
    provider: 'openai',
    billing: 'api',
    operations: ['review', 'role'],
    usageFormat: 'openai-agents-session',
    readsView: 'functions',
    endpoint: url.href,
    switchReasons: { review: ['credit_exhausted', 'spending_limit', 'unavailable'] },
    attempt: (request) => runSession(options, request),
  };
}
