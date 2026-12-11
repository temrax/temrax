// The four shipped adapters wired to stub transports and stub CLIs, with counters for every call
// that could bill the API and every subscription launch.
import {
  claudeCliProvider,
  dispatch,
  ProviderRegistry,
  responsesApiProvider,
} from '../../src/index.ts';
import type {
  CredentialSource,
  DispatchRequest,
  PersonalHostAllowance,
  DispatchResult,
  ProcessOutcome,
  ProfileProbe,
  WorkspaceGuard,
  ProviderAdapter,
} from '../../src/index.ts';
import { transport } from './openai.ts';
import { personalHost } from './personal-host.ts';
import { bound, checkoutRoot } from './view.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  catalog,
  claudeStatus,
  config,
  EXECUTABLE,
  keys,
  launcher,
  ran,
  readIn,
  supervisedFixture,
  WORKDIR,
} from './fixtures.ts';

export interface WorldScript {
  // Answers to each response request of the Responses API, in order.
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
  // The host's allowance dispatch is given; a host marked for both providers unless a test gives
  // another. The adapters are built on a marked host either way, as a caller may register them.
  readonly personalHost?: PersonalHostAllowance | null;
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
    if (!next) throw new Error('unexpected API response request');
    return next();
  });
  const interleave = (runs: ProcessOutcome[], status: unknown) =>
    runs.flatMap((run) => [ran(JSON.stringify(status)), run]);
  // The folder the last Codex inference call ran in: the reviewer read its checkout there.
  let codexFolder: string | undefined;
  const hooked = (channel: string, launch: ReturnType<typeof launcher>['launch']) =>
    supervisedFixture(async (command) => {
      if (['exec', '--print'].includes(command.args[0] ?? '')) script.onInference?.(channel);
      if (channel === 'codex-cli' && command.args[0] === 'exec') codexFolder = command.cwd;
      return launch(command);
    });
  const codex = launcher(
    (script.codex ?? []).flatMap((run) => [ran('Logged in using ChatGPT'), run]),
  );
  const claudeApi = launcher(interleave(script.claudeApi ?? [], claudeStatus.api));
  const claudeSubscription = launcher(
    interleave(script.claudeSubscription ?? [], claudeStatus.subscription),
  );
  const base = { PATH: '/usr/bin', HOME: '/home/example' };
  // These transports simulate the trusted execution boundary for billing-only tests.
  const simulated = (adapter: ProviderAdapter): ProviderAdapter => ({
    ...adapter,
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: 'fixture-workspace' },
      providerSession: 'custom',
      confirmedEnd: true,
    },
  });
  const registry = new ProviderRegistry([
    responsesApiProvider({ transport: api.handler }),
    codexCliProvider({
      executable: EXECUTABLE,
      environment: base,
      launch: hooked('codex-cli', codex.launch),
      modelEvidence: async () =>
        evidence.codex === null ? null : { ...evidence.codex, commands: readIn(codexFolder) },
    }),
    simulated(
      claudeCliProvider({
        billing: 'api',
        executable: EXECUTABLE,
        environment: base,
        launch: hooked('claude-cli/api', claudeApi.launch),
        maxBudgetUsd: 5,
      }),
    ),
    simulated(
      claudeCliProvider({
        billing: 'subscription',
        executable: EXECUTABLE,
        environment: base,
        launch: hooked('claude-cli/subscription', claudeSubscription.launch),
        maxBudgetUsd: 5,
        personalHost: personalHost(),
      }),
    ),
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
      personalHost: script.personalHost === undefined ? personalHost() : script.personalHost,
      ...(clock ? { clock } : {}),
    });
  return {
    run,
    evidence,
    reads,
    // Requests that reach the API (response requests and input counts).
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
