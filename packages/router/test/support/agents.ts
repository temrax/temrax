// A stub of the Agents API transport: no network, no port. Each request is answered by the first
// matching rule; every request is recorded.
import type { ReadFunctions, Transport } from '../../src/index.ts';
import { SESSION } from './fixtures.ts';

export interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export const sse = (events: readonly unknown[], status = 200) =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });

export const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

export const functions: ReadFunctions = {
  definitions: [
    { type: 'function', name: 'list_files' },
    { type: 'function', name: 'read_file' },
  ],
  call: (name) => `stub output of ${name}`,
};

export function created(model: string, effort = 'high', tools = functions.definitions) {
  return {
    type: 'agent.session.created',
    session: {
      id: SESSION,
      agent: { model, reasoning: { effort }, tools },
      environment: { type: 'none' },
    },
  };
}

export const usage = {
  input_tokens: 1000,
  output_tokens: 200,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 50 },
};

export function completedTurn(model: string, effort = 'high') {
  return [
    created(model, effort),
    { type: 'agent.session.turn.output_text.done', turn_id: 'turn-1', text: 'VERDICT: APPROVE' },
    { type: 'agent.session.turn.completed', turn_id: 'turn-1', usage },
  ];
}

export function transport(create: () => Response) {
  const requests: Recorded[] = [];
  const handler: Transport = async (url, init) => {
    const headers = { ...(init.headers as Record<string, string>) };
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method ?? 'GET', url, headers, body });
    const route = url.replace(/^https:\/\/[^/]+\/v1/u, '');
    if (init.method === 'POST' && route === '/agents/sessions') return create();
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method === 'GET' && route === `/agents/sessions/${SESSION}`)
      return json({ status: 'completed', required_actions: [] });
    if (init.method === 'POST') return json({});
    return json({ usage });
  };
  return { requests, handler };
}

export const noSleep = async () => {};
