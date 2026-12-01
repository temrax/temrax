import { isSupervised } from '@temrax/supervisor/execution';
import { launcherBinding } from '../launchers/index.ts';
import { isAbsolute } from 'node:path';
import type { Usage } from '@temrax/pricing';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type {
  AttemptReport,
  AttemptRequest,
  Billing,
  Operation,
  ProviderAdapter,
} from '../types.ts';
import { claudeRules } from '../view/read-profile.ts';
import { childEnvironment, field, jsonLines, text } from './process.ts';
import type { ProcessLauncher, ProcessOutcome } from './process.ts';

export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface ClaudeCliOptions {
  readonly billing: Billing;
  readonly executable: string;
  // The launcher's base environment; account and key variables are always removed from it.
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launch: ProcessLauncher;
  readonly maxBudgetUsd: number;
  readonly operations?: readonly Operation[];
}

// Host-session variables of a calling Claude Code session: the nested call must run as a plain
// CLI, or it may take over the host's own authentication.
const HOST_SESSION =
  /^(CLAUDECODE|CLAUDE_CODE_[A-Z0-9_]*|CLAUDE_AGENT_SDK_[A-Z0-9_]*|CLAUDE_PID)$/iu;
const CACHE_DISABLE = /^DISABLE_PROMPT_CACHING(?:_[A-Z0-9_]+)?$/iu;
// The caller environment names another endpoint or extra headers: the key could go elsewhere.
const FIRST_PARTY = /^https:\/\/api\.anthropic\.com\/?$/u;

type Event = Record<string, unknown>;

// The structured error code Claude Code sets on its synthetic API-error message. No message text
// is compared: wording changes between versions, and the model cannot set this field.
const ERROR_OUTCOMES = {
  billing_error: 'credit_exhausted',
  server_error: 'unavailable',
  rate_limit: 'rate_limited',
  authentication_failed: 'authentication_failed',
  invalid_request: 'content_rejected',
} as const;

// A refusal by the model: stop_reason "refusal" on the result, an assistant message or a streamed
// delta. No other model may answer that input, so it is never unavailability.
export function modelRefused(events: readonly Event[]): boolean {
  return events.some((event) => {
    const stops =
      event.type === 'result'
        ? [event]
        : event.type === 'assistant'
          ? [event, field(event, 'message')]
          : event.type === 'stream_event'
            ? [field(field(event, 'event'), 'delta')]
            : [];
    return stops.some((stop) => field(stop, 'stop_reason') === 'refusal');
  });
}

// Claude counts cache reads and writes beside input_tokens; the neutral form holds all input.
// The five-minute writes go to the shorter tier, the one-hour writes to the longer one.
export function claudeUsage(native: unknown): Usage | null {
  const input = count(field(native, 'input_tokens'));
  const output = count(field(native, 'output_tokens'));
  if (input === undefined || output === undefined) return null;
  const read = count(field(native, 'cache_read_input_tokens'));
  const write = count(field(native, 'cache_creation_input_tokens'));
  if (read === undefined || write === undefined)
    return { input_tokens: input, output_tokens: output };
  const tiers = field(native, 'cache_creation');
  const short = count(field(tiers, 'ephemeral_5m_input_tokens'));
  const long = count(field(tiers, 'ephemeral_1h_input_tokens'));
  const split =
    short !== undefined && long !== undefined && short + long === write
      ? { cache_write_tokens_details: { ttl_30m_tokens: short, ttl_12h_tokens: long } }
      : {};
  return {
    input_tokens: input + read + write,
    output_tokens: output,
    input_tokens_details: { cached_tokens: read, cache_write_tokens: write, ...split },
  };
}

function authenticated(run: ProcessOutcome, billing: Billing): boolean {
  if (!run.started || run.code !== 0) return false;
  let status: unknown;
  try {
    status = JSON.parse(run.stdout);
  } catch {
    return false;
  }
  if (field(status, 'loggedIn') !== true || field(status, 'apiProvider') !== 'firstParty')
    return false;
  return billing === 'api'
    ? field(status, 'authMethod') === 'api_key' &&
        field(status, 'apiKeySource') === 'ANTHROPIC_API_KEY'
    : field(status, 'authMethod') === 'claude.ai' &&
        !field(status, 'apiKeySource') &&
        Boolean(field(status, 'subscriptionType'));
}

// The detail of a run the client ended at its spending limit.
export const BUDGET_REACHED = 'budget reached';

export function classifyClaude(run: ProcessOutcome): AttemptReport {
  if (run.aborted) return report('interrupted', { detail: 'aborted by the caller' });
  if (run.expired) return report('limit_exceeded', { detail: 'deadline reached' });
  // A CLI that does not start is a local fault, not the provider's unavailability.
  if (!run.started) return report('invalid_response', { detail: 'the Claude CLI did not start' });
  const events = jsonLines(run.stdout);
  if (events === null) return report('invalid_response', { detail: 'malformed stream output' });
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
  const result = events.findLast((event) => event.type === 'result');
  // Every model the stream names: the session's start and each real assistant message (the CLI's
  // own synthetic error messages carry no model of the provider). One model is the evidence; two
  // or more are reported together, which no requested model id can equal, so the attempt stops.
  const named = [init, ...events.filter((event) => event.type === 'assistant')]
    .map((event) =>
      event === init ? text(field(init, 'model')) : text(field(field(event, 'message'), 'model')),
    )
    .filter((model): model is string => model !== null && model !== '<synthetic>');
  const models = [...new Set(named)];
  const evidencedModel = models.length === 0 ? null : models.join(' / ');
  const usage = claudeUsage(field(result, 'usage'));
  const known = { evidencedModel, usage };
  // A refusal comes first: whatever the exit code, it never counts as a failure to fall back on.
  if (modelRefused(events)) return report('model_refused', known);
  if (run.code === 0 && result && result.is_error !== true)
    return report('completed', { ...known, text: text(result.result) });
  if (result?.subtype === 'error_max_budget_usd')
    return report('limit_exceeded', { ...known, detail: BUDGET_REACHED });
  // The run must fail on the code of its last assistant message.
  const last = events.findLast((event) => event.type === 'assistant');
  const code = run.code !== 0 && result?.is_error === true ? text(last?.error) : null;
  if (code !== null && Object.hasOwn(ERROR_OUTCOMES, code))
    return report(ERROR_OUTCOMES[code as keyof typeof ERROR_OUTCOMES], {
      ...known,
      detail: `error code ${code}`,
    });
  return report('invalid_response', { ...known, detail: 'the run failed' });
}

// The Claude CLI under one billing: API billing on the configured key, or the subscription.
// Before any inference `auth status` must show exactly that billing; otherwise nothing runs.
export function claudeCliProvider(options: ClaudeCliOptions): ProviderAdapter {
  const invalid = (reason: string) => new TypeError(`claude-cli: ${reason}`);
  if (options.billing !== 'api' && options.billing !== 'subscription') throw invalid('billing');
  if (!isAbsolute(options.executable)) throw invalid('absolute paths');
  if (!(Number.isFinite(options.maxBudgetUsd) && options.maxBudgetUsd > 0)) throw invalid('budget');
  const operations = options.operations ?? ['review', 'qa'];
  // A role call runs only through the OpenAI API.
  if (operations.some((operation) => operation !== 'review' && operation !== 'qa'))
    throw invalid('operations');
  if (!isSupervised(options.launch)) throw invalid('supervisor launcher required');
  const binding = launcherBinding(options.launch);
  if (!binding) throw invalid('launcher binding required');
  if (binding.location === 'wsl') throw invalid('native launcher required');
  const attempt = async (request: AttemptRequest): Promise<AttemptReport> => {
    if (!MODEL_PATTERN.test(request.model) || !CLAUDE_EFFORTS.includes(request.effort))
      return report('invalid_response', { detail: 'model or effort outside the allowed form' });
    // The reviewer reads the fresh checkout of the bound view: reads are allowed there only, and the
    // permission mode refuses everything no rule allows.
    const checkout = request.release?.checkout;
    if (typeof checkout !== 'string' || !isAbsolute(checkout))
      return report('invalid_response', { detail: 'no released checkout' });
    const { profiles } = request.release;
    const settings = JSON.stringify({
      permissions: { ...claudeRules(profiles, checkout), defaultMode: 'dontAsk' },
    });
    const base = options.environment;
    const baseUrl = Object.entries(base).find(([name]) => /^ANTHROPIC_BASE_URL$/iu.test(name))?.[1];
    const headers = Object.keys(base).some((name) => /^ANTHROPIC_CUSTOM_HEADERS$/iu.test(name));
    if ((baseUrl && !FIRST_PARTY.test(baseUrl)) || headers)
      return report('authentication_failed', {
        detail: 'a custom Anthropic endpoint or header is set; this billing route refuses it',
      });
    if ((options.billing === 'api') !== (request.credential !== null))
      return report('authentication_failed', { detail: 'credential does not match the billing' });
    const env = childEnvironment(
      base,
      (name) => HOST_SESSION.test(name) || CACHE_DISABLE.test(name),
    );
    if (request.credential) env.ANTHROPIC_API_KEY = request.credential.reveal();
    const common = {
      executable: options.executable,
      cwd: checkout,
      env,
      sensitiveValues: request.credential ? [request.credential.reveal()] : [],
    };
    const status = await options.launch({
      ...common,
      args: ['--restricted', '--settings', settings, 'auth', 'status', '--json'],
      input: '',
      signal: request.signal,
      deadline: request.deadline,
    });
    if (status.aborted) return report('interrupted', { detail: 'aborted by the caller' });
    if (status.expired) return report('limit_exceeded', { detail: 'deadline reached' });
    if (!status.started)
      return report('invalid_response', { detail: 'the Claude CLI did not start' });
    if (!authenticated(status, options.billing))
      return report('authentication_failed', {
        detail: `Claude authentication is not the required ${options.billing} billing; no inference started`,
      });
    const run = await options.launch({
      ...common,
      args: [
        '--print',
        '--restricted',
        '--permission-mode',
        'dontAsk',
        '--tools',
        profiles.claude.tools.join(','),
        '--strict-mcp-config',
        '--max-budget-usd',
        // The job's remaining budget when it is lower than the adapter's own limit.
        Math.min(
          options.maxBudgetUsd,
          request.spend?.remainingUsd ?? Number.POSITIVE_INFINITY,
        ).toFixed(6),
        '--model',
        request.model,
        '--effort',
        request.effort,
        '--settings',
        settings,
        '--verbose',
        '--output-format',
        'stream-json',
      ],
      input: request.prompt,
      signal: request.signal,
      deadline: request.deadline,
    });
    const reported = classifyClaude(run);
    // A limit set by the job's remainder is the job budget: the job stops for it.
    const jobLimit =
      request.spend !== undefined && request.spend.remainingUsd <= options.maxBudgetUsd;
    return jobLimit && reported.outcome === 'limit_exceeded' && reported.detail === BUDGET_REACHED
      ? { ...reported, budgetReached: true }
      : reported;
  };
  return {
    execution: {
      read: true,
      write: isSupervised(options.launch),
      workLocation: {
        kind: binding.location,
        path: null,
      },
      providerSession: 'claude-session',
      confirmedEnd: isSupervised(options.launch),
    },
    id: 'claude-cli',
    provider: 'anthropic',
    billing: options.billing,
    operations,
    usageFormat: 'claude-stream-json',
    readsView: 'checkout',
    ...(options.billing === 'api' ? { endpoint: 'https://api.anthropic.com/' } : {}),
    // Anthropic switches on exhausted credit and on unavailability; it has no spending limit code.
    ...(options.billing === 'api'
      ? {
          switchReasons: Object.fromEntries(
            operations.map((operation) => [operation, ['credit_exhausted', 'unavailable']]),
          ),
        }
      : {}),
    attempt,
  };
}
