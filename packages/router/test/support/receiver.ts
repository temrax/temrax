// A test receiver for the data release: the four shipped adapters wired to stubs that record
// every byte that would leave the host. The API stub records every request body; the CLI stubs
// record arguments, environment, standard input and the checkout as the CLI sees it during the
// call. No network, no port, no real CLI.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  agentsApiProvider,
  claudeCliProvider,
  dispatch,
  ProviderRegistry,
  readFunctions,
  readProfiles,
} from '../../src/index.ts';
import type {
  DispatchRequest,
  DispatchResult,
  ProcessCommand,
  ProcessOutcome,
  ProfileProbe,
  ReviewView,
} from '../../src/index.ts';
import { json, noSleep, sse, usage } from './agents.ts';
import type { Recorded } from './agents.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  supervisedFixture,
  catalog,
  claudeStatus,
  claudeStream,
  codexStream,
  config,
  EXECUTABLE,
  keys,
  ran,
  SESSION,
} from './fixtures.ts';
import { checkoutRoot } from './view.ts';

export type ApiStep = 'complete' | 'unavailable' | 'credit';
export type CliStep = 'complete' | 'unavailable' | 'credit';

export interface ReceiverScript {
  readonly api?: ApiStep[];
  readonly codex?: CliStep[];
  readonly claudeApi?: CliStep[];
  readonly claudeSubscription?: CliStep[];
  readonly probe?: ProfileProbe;
  // Called during a CLI inference with the checkout the CLI reads, for example to change it.
  readonly duringInference?: (checkout: string) => void;
  readonly security?: typeof config.security;
}

export interface CliCall {
  readonly channel: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input: string;
  readonly cwd: string;
  // Every file below the working directory during the inference, path with "/" -> text.
  readonly files: Readonly<Record<string, string>>;
}

// The Agents API stub: a session request is answered by `create` with the requested model; every
// other request as the API would answer a finished session. Every request is recorded.
function recordingTransport(create: (model: string) => Response) {
  const requests: Recorded[] = [];
  const handler = async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({
      method: init.method ?? 'GET',
      url,
      headers: { ...(init.headers as Record<string, string>) },
      body,
    });
    const route = url.replace(/^https:\/\/[^/]+\/v1/u, '');
    if (init.method === 'POST' && route === '/agents/sessions')
      return create(String((body as { agent?: { model?: string } }).agent?.model));
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method === 'GET' && route === `/agents/sessions/${SESSION}`)
      return json({ status: 'completed', required_actions: [] });
    if (init.method === 'POST') return json({});
    return json({ usage });
  };
  return { requests, handler };
}

export function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) visit(child);
      else files[relative(root, child).split(sep).join('/')] = readFileSync(child, 'utf8');
    }
  };
  visit(root);
  return files;
}

// The function calls a stub model makes: every released file of both sides, every listing, the
// change list and every changed path's diff, so the whole view is asked for.
export function readEverything(view: ReviewView) {
  const calls: { name: string; arguments: string }[] = [];
  for (const side of ['base', 'candidate'] as const) {
    calls.push({ name: 'list_files', arguments: JSON.stringify({ prefix: '', commit: side }) });
    for (const file of view.files[side])
      calls.push({
        name: 'read_file',
        arguments: JSON.stringify({ path: file.path, commit: side }),
      });
  }
  calls.push({ name: 'read_diff', arguments: '{}' });
  for (const change of view.changes)
    calls.push({ name: 'read_diff', arguments: JSON.stringify({ path: change.path }) });
  return calls.map((call, index) => ({
    type: 'function_call',
    call_id: `call-${index}`,
    turn_id: 'turn-1',
    ...call,
  }));
}

export function receiver(view: ReviewView, script: ReceiverScript) {
  const apiSteps = [...(script.api ?? [])];
  const definitions = readFunctions(
    view,
    readProfiles((script.security ?? config.security).readProfile, []).functions,
  ).definitions;
  const api = recordingTransport((model) => {
    const step = apiSteps.shift();
    if (step === undefined) throw new Error('unexpected API session');
    if (step === 'unavailable') return json({ error: { code: 'server_error' } }, 503);
    if (step === 'credit')
      return json({ error: { code: 'credit_balance_exhausted', type: 'insufficient_quota' } }, 429);
    return sse([
      {
        type: 'agent.session.created',
        session: {
          id: SESSION,
          agent: { model, reasoning: { effort: 'high' }, tools: definitions },
          environment: { type: 'none' },
        },
      },
      {
        type: 'agent.session.requires_action',
        session: { required_actions: readEverything(view) },
      },
      { type: 'agent.session.turn.output_text.done', turn_id: 'turn-1', text: 'VERDICT: APPROVE' },
      { type: 'agent.session.turn.completed', turn_id: 'turn-1', usage },
    ]);
  });
  const cliCalls: CliCall[] = [];
  const launches: { channel: string; args: readonly string[] }[] = [];
  const cli = (
    channel: string,
    steps: CliStep[],
    login: () => ProcessOutcome,
    answer: (step: CliStep, args: readonly string[]) => ProcessOutcome,
  ) => {
    const queue = [...steps];
    return supervisedFixture(async (command: ProcessCommand): Promise<ProcessOutcome> => {
      launches.push({ channel, args: command.args });
      const inference = command.args[0] === 'exec' || command.args[0] === '--print';
      if (!inference) return login();
      const step = queue.shift();
      if (step === undefined) throw new Error(`unexpected ${channel} inference`);
      const files = snapshot(command.cwd);
      cliCalls.push({
        channel,
        args: command.args,
        env: command.env,
        input: command.input,
        cwd: command.cwd,
        files,
      });
      script.duringInference?.(command.cwd);
      return answer(step, command.args);
    });
  };
  const claudeAnswer = (step: CliStep, args: readonly string[]) => {
    const model = args[args.indexOf('--model') + 1]!;
    return step === 'complete'
      ? ran(claudeStream(model, 'success'))
      : ran(claudeStream(model, step === 'credit' ? 'credit' : 'server'), { code: 1 });
  };
  const environment = { PATH: '/usr/bin', HOME: '/home/example' };
  const registry = new ProviderRegistry([
    agentsApiProvider({
      transport: api.handler,
      sleep: noSleep,
      limits: { usagePolls: 1, usagePollMs: 0 },
    }),
    codexCliProvider({
      executable: EXECUTABLE,
      environment,
      launch: cli(
        'codex-cli',
        script.codex ?? [],
        () => ran('Logged in using ChatGPT'),
        (step) =>
          step === 'complete'
            ? ran(codexStream('success'))
            : ran(codexStream('no-thread'), { code: 1 }),
      ),
      modelEvidence: async () => ({ model: 'example-gpt-large', effort: 'high' }),
    }),
    claudeCliProvider({
      billing: 'api',
      executable: EXECUTABLE,
      environment,
      launch: cli(
        'claude-cli/api',
        script.claudeApi ?? [],
        () => ran(JSON.stringify(claudeStatus.api)),
        claudeAnswer,
      ),
      maxBudgetUsd: 5,
    }),
    claudeCliProvider({
      billing: 'subscription',
      executable: EXECUTABLE,
      environment,
      launch: cli(
        'claude-cli/subscription',
        script.claudeSubscription ?? [],
        () => ran(JSON.stringify(claudeStatus.subscription)),
        claudeAnswer,
      ),
      maxBudgetUsd: 5,
    }),
  ]);
  const probes: string[] = [];
  const probe: ProfileProbe = async (input) => {
    probes.push(`${input.adapter}/${input.billing}`);
    return script.probe ? script.probe(input) : true;
  };
  const run = (request: DispatchRequest): Promise<DispatchResult> =>
    dispatch(request, {
      registry,
      credentials: { read: (name) => (keys as Record<string, string>)[name] },
      config: { ...config, security: script.security ?? config.security },
      catalog,
      cli: { checkoutRoot: checkoutRoot(), probe },
    });
  return {
    run,
    probes,
    launches,
    cliCalls,
    apiRequests: api.requests,
    // The tool results the API adapter sent back: one per function call, in call order.
    toolResults: () =>
      api.requests.flatMap((request) =>
        ((request.body as { events?: { output?: string }[] } | undefined)?.events ?? []).flatMap(
          (event) => (typeof event.output === 'string' ? [event.output] : []),
        ),
      ),
    // Every byte that left through any stub, as one text to search.
    everything: () =>
      [
        ...api.requests.map(
          (request) =>
            `${request.url}\n${JSON.stringify(request.headers)}\n${JSON.stringify(request.body)}`,
        ),
        ...cliCalls.map((call) =>
          [
            call.args.join('\n'),
            JSON.stringify(call.env),
            call.input,
            ...Object.entries(call.files).flat(),
          ].join('\n'),
        ),
      ].join('\n'),
  };
}
