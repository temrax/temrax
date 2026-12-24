// A stub of the OpenAI Responses API transport: no network, no port. A response request is answered
// by `answer`, an input count by `count`; every request is recorded.
import type { ReadFunctions, Transport } from '../../src/index.ts';
import { standardFunctions } from './view.ts';

export interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

// The read functions of the standard view; a response must run exactly these.
export const functions: ReadFunctions = standardFunctions;

export const usage = {
  input_tokens: 1000,
  output_tokens: 200,
  input_tokens_details: {
    cached_tokens: 0,
    cache_write_tokens: 0,
    cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
  },
  output_tokens_details: { reasoning_tokens: 50 },
};

export const message = (text: string) => ({
  type: 'message',
  id: 'msg-example',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

export const reasoning = {
  type: 'reasoning',
  id: 'rs-example',
  summary: [],
  encrypted_content: 'example-encrypted-reasoning',
};

export const call = (id: string, name: string, args: string) => ({
  type: 'function_call',
  id: `fc-${id}`,
  call_id: id,
  name,
  arguments: args,
  status: 'completed',
});

export interface ResponseFields {
  readonly effort?: string;
  readonly tools?: readonly unknown[];
  readonly status?: string;
  readonly store?: unknown;
  readonly usage?: unknown;
  readonly extra?: Record<string, unknown>;
}

// A response object as the API returns it for a request with the read functions, unstored.
export function response(model: string, output: readonly unknown[], fields: ResponseFields = {}) {
  return {
    id: 'resp-example',
    object: 'response',
    model,
    status: fields.status ?? 'completed',
    reasoning: { effort: fields.effort ?? 'high' },
    tools: fields.tools ?? functions.definitions,
    store: 'store' in fields ? fields.store : false,
    output,
    usage: 'usage' in fields ? fields.usage : usage,
    ...fields.extra,
  };
}

// A completed final answer of the given model.
export const completed = (model: string, effort = 'high') =>
  json(response(model, [reasoning, message('VERDICT: APPROVE')], { effort }));

export const counted = (tokens: number) =>
  json({ object: 'response.input_tokens', input_tokens: tokens });

// The answer as the API streams it when the request asks for that: events that show life, then the whole
// response in the final event. An error status and an unreadable body stay as they are.
export async function streamed(answer: Response): Promise<Response> {
  const raw = await answer.text();
  let status: unknown;
  try {
    status = (JSON.parse(raw) as { status?: unknown }).status;
  } catch {
    // stays unreadable
  }
  if (!answer.ok || typeof status !== 'string') return new Response(raw, { status: answer.status });
  const type = ['incomplete', 'failed'].includes(status) ? status : 'completed';
  return eventStream([
    'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}',
    ': comment',
    'event: keepalive\ndata: {"type":"keepalive","sequence_number":1}',
    `event: response.${type}\ndata: {"type":"response.${type}","response":${raw}}`,
  ]);
}

export const eventStream = (events: readonly string[], ending = '\n\n') =>
  new Response(events.map((event) => event + ending).join(''), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });

export function transport(
  answer: (body: Record<string, unknown>) => Response,
  count: (body: Record<string, unknown>) => Response = () => counted(1000),
) {
  const requests: Recorded[] = [];
  const handler: Transport = async (url, init) => {
    const headers = { ...(init.headers as Record<string, string>) };
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method ?? 'GET', url, headers, body });
    const route = url.replace(/^https:\/\/[^/]+\/v1/u, '');
    if (init.method === 'POST' && route === '/responses/input_tokens') return count(body);
    if (init.method === 'POST' && route === '/responses')
      return body.stream === true ? streamed(answer(body)) : answer(body);
    return json({ error: { code: 'not_found' } }, 404);
  };
  return { requests, handler };
}

// The response requests among the recorded ones, without the input counts.
export const responseRequests = (requests: readonly Recorded[]) =>
  requests.filter((request) => request.url.endsWith('/responses'));

// The function results the adapter sent back, one per call id in the order first sent.
export function functionResults(requests: readonly Recorded[]): string[] {
  const seen = new Map<string, string>();
  for (const request of responseRequests(requests)) {
    const input = (request.body as { input?: unknown[] } | undefined)?.input ?? [];
    for (const item of input) {
      const entry = item as { type?: unknown; call_id?: unknown; output?: unknown };
      if (
        entry.type === 'function_call_output' &&
        typeof entry.call_id === 'string' &&
        typeof entry.output === 'string' &&
        !seen.has(entry.call_id)
      )
        seen.set(entry.call_id, entry.output);
    }
  }
  return [...seen.values()];
}
