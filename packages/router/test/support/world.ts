// The four shipped adapters wired to stub transports and stub CLIs, with counters for every call
// that could bill the API and every subscription launch.
import {
  agentsApiProvider,
  claudeCliProvider,
  codexCliProvider,
  dispatch,
  ProviderRegistry,
} from '../../src/index.ts';
import type {
  CredentialSource,
  DispatchRequest,
  DispatchResult,
  ProcessOutcome,
  ProfileProbe,
  WorkspaceGuard,
} from '../../src/index.ts';
import { noSleep, transport } from './agents.ts';
import { catalog, claudeStatus, config, EXECUTABLE, keys, launcher, ran } from './fixtures.ts';
import { bound, checkoutRoot } from './view.ts';

export interface WorldScript {
  // Answers to each session request of the Agents API, in order.
  readonly api?: (() => Response)[];
  // Inference outputs of the Codex CLI, in order (the login check always passes).
  readonly codex?: ProcessOutcome[];
  // Inference outputs of the Claude CLI under API billing and under the subscription.
  readonly claudeApi?: ProcessOutcome[];
  readonly claudeSubscription?: ProcessOutcome[];
  readonly keys?: Record<string, string>;
  // Called when an inference starts, for example to change a writing job's workspace.
  readonly onInference?: (channel: string) => void;
  // The profile probe; every probe passes unless a test gives another.
  readonly probe?: ProfileProbe;
}

// A dispatch request of the billing and fallback tests: the prompt is bound to the standard view.
export type PlainRequest = Omit<DispatchRequest, 'bound'> & { readonly prompt: string };

export function boundRequest(request: PlainRequest): DispatchRequest {
  const { prompt, ...rest } = request;
  return { ...rest, bound: bound(request.operation, prompt) };
}

export function world(script: WorldScript) {
  const creates = [...(script.api ?? [])];
  const api = transport(() => {
    script.onInference?.('openai-agents-api');
    const next = creates.shift();
    if (!next) throw new Error('unexpected API session');
    return next();
  });
  const interleave = (runs: ProcessOutcome[], status: unknown) =>
    runs.flatMap((run) => [ran(JSON.stringify(status)), run]);
  const hooked = (channel: string, launch: ReturnType<typeof launcher>['launch']) =>
    (async (command) => {
      if (['exec', '--print'].includes(command.args[0] ?? '')) script.onInference?.(channel);
      return launch(command);
    }) as ReturnType<typeof launcher>['launch'];
  const codex = launcher(
    (script.codex ?? []).flatMap((run) => [ran('Logged in using ChatGPT'), run]),
  );
  const claudeApi = launcher(interleave(script.claudeApi ?? [], claudeStatus.api));
  const claudeSubscription = launcher(
    interleave(script.claudeSubscription ?? [], claudeStatus.subscription),
  );
  const base = { PATH: '/usr/bin', HOME: '/home/example' };
  const registry = new ProviderRegistry([
    agentsApiProvider({
      transport: api.handler,
      sleep: noSleep,
      limits: { usagePolls: 1, usagePollMs: 0 },
    }),
    codexCliProvider({
      executable: EXECUTABLE,
      environment: base,
      launch: hooked('codex-cli', codex.launch),
      modelEvidence: async () => evidence.codex,
    }),
    claudeCliProvider({
      billing: 'api',
      executable: EXECUTABLE,
      environment: base,
      launch: hooked('claude-cli/api', claudeApi.launch),
      maxBudgetUsd: 5,
    }),
    claudeCliProvider({
      billing: 'subscription',
      executable: EXECUTABLE,
      environment: base,
      launch: hooked('claude-cli/subscription', claudeSubscription.launch),
      maxBudgetUsd: 5,
    }),
  ]);
  const evidence = {
    codex: { model: 'example-gpt-large', effort: 'high' } as {
      model: string;
      effort: string;
    } | null,
  };
  const reads: string[] = [];
  const available: Record<string, string> = script.keys ?? keys;
  const credentials: CredentialSource = {
    read: (name) => {
      reads.push(name);
      return available[name];
    },
  };
  const cli = { checkoutRoot: checkoutRoot(), probe: script.probe ?? (async () => true) };
  const run = (request: PlainRequest, clock?: () => number): Promise<DispatchResult> =>
    dispatch(boundRequest(request), {
      registry,
      credentials,
      config,
      catalog,
      cli,
      ...(clock ? { clock } : {}),
    });
  return {
    run,
    evidence,
    reads,
    // Requests that reach the API (session requests and every later call of a session).
    apiRequests: api.requests,
    // Launches of the Claude CLI under API billing: status checks and inferences.
    claudeApiLaunches: claudeApi.commands,
    claudeSubscriptionLaunches: claudeSubscription.commands,
    codexLaunches: codex.commands,
    apiCalls: () =>
      api.requests.length +
      claudeApi.commands.filter((command) => command.args[0] === '--print').length,
    subscriptionCalls: () =>
      [...codex.commands, ...claudeSubscription.commands].filter(
        (command) => command.args[0] === 'exec' || command.args[0] === '--print',
      ).length,
  };
}

// A writing job's workspace: one file that attempts change, a log of guard calls.
export function workspace() {
  const log: string[] = [];
  let state = 'initial';
  let saved: string | null = null;
  const guard: WorkspaceGuard = {
    save: () => {
      log.push('save');
      saved = state;
    },
    restore: () => {
      log.push('restore');
      if (saved === null) throw new Error('nothing saved');
      state = saved;
    },
  };
  return {
    guard,
    log,
    write: (value: string) => {
      log.push(`write ${value}`);
      state = value;
    },
    state: () => state,
  };
}
