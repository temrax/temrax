import { isSupervised } from '@temrax/supervisor/execution';
import { coversSubscription } from '../host.ts';
import type { PersonalHostAllowance } from '../host.ts';
import { launcherBinding } from '../launchers/index.ts';
import { RouterRefusal } from '../refusal.ts';
import { isAbsolute } from 'node:path';
import type { Usage } from '@temrax/pricing';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type {
  AttemptReport,
  AttemptRequest,
  Billing,
  Operation,
  ProbeDiagnostic,
  ProviderAdapter,
} from '../types.ts';
import { claudeRules } from '../view/read-profile.ts';
import { field, jsonLines, reviewEnvironment, text } from './process.ts';
import type { ProcessLauncher, ProcessOutcome } from './process.ts';

export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface ClaudeCliOptions {
  readonly billing: Billing;
  readonly executable: string;
  // The launcher's base environment; account and key variables are always removed from it.
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launch: ProcessLauncher;
  // 0 is a job without a budget: no API call starts, and the subscription has no limit of its own.
  readonly maxBudgetUsd: number | 'warn';
  readonly operations?: readonly Operation[];
  // The host's allowance from `readPersonalHost`: the subscription billing needs one that covers
  // Anthropic. API billing does not read it.
  readonly personalHost?: PersonalHostAllowance | null;
}

const PROVIDER = 'anthropic';
export const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/';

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

// What one event of a run's stream shows for the early-rejection rule: an event of an allowed
// kind, work of a model, or an event of a kind the rule does not list.
type EventKind = 'allowed' | 'progress' | 'unlisted';

// The content of a message holds text items only: no tool use, no tool result, no reasoning.
function textContent(message: unknown): boolean {
  const content = field(message, 'content');
  return (
    content === undefined ||
    (Array.isArray(content) && content.every((item) => field(item, 'type') === 'text'))
  );
}

// The allow-list over the ordered stream: `system` events, the client's own synthetic assistant
// error messages (model `<synthetic>`, a structured error code, text content only) and one final
// `result`. Streamed text or reasoning, an assistant message of a real model, a `user` event and
// any tool content are work of a model; every other kind, and a result that is not the one final
// event, is unlisted.
function eventKind(event: Event, index: number, events: readonly Event[]): EventKind {
  switch (event.type) {
    case 'system':
      return 'allowed';
    case 'result':
      return index === events.length - 1 &&
        events.filter((other) => other.type === 'result').length === 1
        ? 'allowed'
        : 'unlisted';
    case 'stream_event':
    case 'user':
      return 'progress';
    case 'assistant': {
      const message = field(event, 'message');
      const model = text(field(message, 'model'));
      if ((model !== null && model !== '<synthetic>') || !textContent(message)) return 'progress';
      return model === '<synthetic>' && typeof event.error === 'string' ? 'allowed' : 'unlisted';
    }
    default:
      return 'unlisted';
  }
}

function streamProgress(events: readonly Event[]): ProbeDiagnostic['progress'] {
  const kinds = events.map((event, index) => eventKind(event, index, events));
  if (kinds.includes('progress')) return 'observed';
  return kinds.includes('unlisted') ? 'unknown' : 'none';
}

// A string made only of decimal digits is a count written as text, never a label.
const DIGITS = /^[0-9]+$/u;

// The counters `claudeUsage` reads, which it passes over when they are no count: when present, each
// must be a count, and `cache_creation` an object, or the usage cannot be read.
const KNOWN_COUNTERS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const;
const KNOWN_TIERS = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'] as const;

function knownCountersRead(native: object): boolean {
  const counted = (holder: object, name: string) =>
    !Object.hasOwn(holder, name) || count(field(holder, name)) !== undefined;
  if (!KNOWN_COUNTERS.every((name) => counted(native, name))) return false;
  if (!Object.hasOwn(native, 'cache_creation')) return true;
  const tiers = field(native, 'cache_creation');
  return (
    tiers !== null &&
    typeof tiers === 'object' &&
    !Array.isArray(tiers) &&
    KNOWN_TIERS.every((name) => counted(tiers, name))
  );
}

// Every value inside a nested object or array of a usage field; the containers themselves are none.
function leaves(value: unknown): unknown[] {
  return value !== null && typeof value === 'object'
    ? Object.values(value).flatMap(leaves)
    : [value];
}

// The usage on the result, read over every leaf of the usage field at any depth: no usage field;
// zero when every numeric leaf is a count (a whole number of zero or more) and all of them are zero,
// cache counters included; positive when any is above zero; invalid when `claudeUsage` refuses the
// field, a counter it knows is present but no count (or `cache_creation` no object), or a leaf is a
// number that is no count, a string made only of decimal digits, or anything but a number, a
// string, null or a boolean. Other strings, null and booleans are labels (the service tier, the
// region, the speed, an absent credit) and carry no evidence of work; their values are never
// copied. `unknown` without a result.
export function usageForm(result: Event | undefined): ProbeDiagnostic['usage'] {
  if (result === undefined) return 'unknown';
  if (!Object.hasOwn(result, 'usage')) return 'absent';
  const native = result.usage;
  if (
    claudeUsage(native) === null ||
    native === null ||
    typeof native !== 'object' ||
    !knownCountersRead(native)
  )
    return 'invalid';
  let positive = false;
  for (const value of leaves(native)) {
    if (typeof value === 'number') {
      const counted = count(value);
      if (counted === undefined) return 'invalid';
      positive ||= counted > 0;
    } else if (typeof value === 'string') {
      if (DIGITS.test(value)) return 'invalid';
    } else if (value !== null && typeof value !== 'boolean') return 'invalid';
  }
  return positive ? 'positive' : 'zero';
}

// The statement that the provider rejected the call before any inference. True only when all of
// these hold: the run failed on the billing code by the classifier's rule (non-zero exit, a failed
// result, the code on the last assistant event); every event is of an allowed kind; and the usage
// on the result is absent or zero. Anything else is false.
export function rejectedBeforeInference(run: ProcessOutcome): boolean {
  if (classifyClaude(run).outcome !== 'credit_exhausted') return false;
  const events = jsonLines(run.stdout);
  if (events === null) return false;
  const usage = writtenUsage(
    run.stdout,
    events.findLast((event) => event.type === 'result'),
  );
  return streamProgress(events) === 'none' && (usage === 'absent' || usage === 'zero');
}

// A count as the client wrote it: digits only, no sign, no fraction, no exponent.
const PLAIN_COUNT = /^(?:0|[1-9][0-9]*)$/u;

// Every object inside a value, itself included.
const holders = (value: unknown): object[] =>
  value !== null && typeof value === 'object'
    ? [value, ...Object.values(value).flatMap(holders)]
    : [];

// Whether every number inside the usage field of the stream's last result is written as a plain
// count. Reading JSON loses the text: `1e-400`, `-1e-400` and `-0` read as 0, `0.0` as 0. So that
// line is read again with each number's source text; a line that cannot be read again, or a
// reader without the source text, proves nothing.
function usageWrittenPlain(stdout: string): boolean {
  const last = stdout.split(/\r?\n/u).findLast((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value !== null && typeof value === 'object' && (value as Event).type === 'result';
    } catch {
      return false;
    }
  });
  if (last === undefined) return true;
  const unplain = new Set<object>();
  let sourced = true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      last,
      function (
        this: object,
        _key: string,
        value: unknown,
        context?: { readonly source?: string },
      ) {
        if (typeof value === 'number') {
          if (typeof context?.source !== 'string') sourced = false;
          else if (!PLAIN_COUNT.test(context.source)) unplain.add(this);
        }
        return value;
      },
    );
  } catch {
    return false;
  }
  if (!sourced) return false;
  return holders((parsed as Event).usage).every((holder) => !unplain.has(holder));
}

// The usage form of the stream's last result, read losslessly: a usage field holding a number that
// is not written as a plain count cannot be read, whatever value it parses to.
function writtenUsage(stdout: string, result: Event | undefined): ProbeDiagnostic['usage'] {
  const form = usageForm(result);
  return form === 'absent' || form === 'unknown' || usageWrittenPlain(stdout) ? form : 'invalid';
}

// The diagnostic of one attempt in closed values: the authentication check, then the run when it
// was started. No text, path or token of the client is copied.
export function claudeDiagnostic(
  authentication: ProbeDiagnostic['authentication'],
  run: ProcessOutcome | null,
): ProbeDiagnostic {
  if (run === null || !run.started)
    return {
      authentication,
      run: 'not_run',
      exit: 'none',
      errorCode: 'none',
      progress: 'unknown',
      usage: 'unknown',
    };
  const events = jsonLines(run.stdout);
  const last = events?.findLast((event) => event.type === 'assistant');
  const code: unknown = last !== undefined && Object.hasOwn(last, 'error') ? last.error : undefined;
  return {
    authentication,
    run: classifyClaude(run).outcome === 'completed' ? 'completed' : 'failed',
    exit: run.code === 0 ? 'zero' : typeof run.code === 'number' ? 'nonzero' : 'none',
    errorCode:
      code === undefined
        ? 'none'
        : typeof code === 'string' && Object.hasOwn(ERROR_OUTCOMES, code)
          ? (code as keyof typeof ERROR_OUTCOMES)
          : 'other',
    progress: events === null ? 'unknown' : streamProgress(events),
    usage:
      events === null
        ? 'unknown'
        : writtenUsage(
            run.stdout,
            events.findLast((event) => event.type === 'result'),
          ),
  };
}

// The Claude CLI under one billing: API billing on the configured key, or the subscription.
// Before any inference `auth status` must show exactly that billing; otherwise nothing runs.
// Every report carries the early-rejection statement and the diagnostic of the attempt.
export function claudeCliProvider(given: ClaudeCliOptions): ProviderAdapter {
  // The options as they were at construction: the checks below and every attempt read this copy,
  // so a caller that changes its own object afterwards (its billing, above all) changes nothing.
  const options: ClaudeCliOptions = Object.freeze({
    ...given,
    environment: Object.freeze({ ...given.environment }),
  });
  const invalid = (reason: string) => new TypeError(`claude-cli: ${reason}`);
  if (options.billing !== 'api' && options.billing !== 'subscription') throw invalid('billing');
  if (options.billing === 'subscription' && !coversSubscription(options.personalHost, PROVIDER))
    throw new RouterRefusal(
      'subscription_not_personal',
      `the subscription of provider ${PROVIDER} is not allowed on this host: no personal-host mark covers it, or this is a CI run`,
    );
  if (!isAbsolute(options.executable)) throw invalid('absolute paths');
  if (
    options.maxBudgetUsd !== 'warn' &&
    !(Number.isFinite(options.maxBudgetUsd) && options.maxBudgetUsd >= 0)
  )
    throw invalid('budget');
  const operations = options.operations ?? ['review', 'qa'];
  // A role call runs only through the OpenAI API.
  if (operations.some((operation) => operation !== 'review' && operation !== 'qa'))
    throw invalid('operations');
  if (!isSupervised(options.launch)) throw invalid('supervisor launcher required');
  const binding = launcherBinding(options.launch);
  if (!binding) throw invalid('launcher binding required');
  if (binding.location === 'wsl') throw invalid('native launcher required');
  // A report that names what the client showed: no statement of an early rejection unless the run
  // proves one, and the diagnostic in closed values.
  const stated = (
    reported: AttemptReport,
    authentication: ProbeDiagnostic['authentication'],
    run: ProcessOutcome | null = null,
  ): AttemptReport => ({
    ...reported,
    rejectedBeforeInference: run !== null && rejectedBeforeInference(run),
    diagnostic: claudeDiagnostic(authentication, run),
    modelCall: run !== null && run.started,
  });
  const attempt = async (request: AttemptRequest): Promise<AttemptReport> => {
    // The router starts none either. Without this a caller of its own would pay without a limit.
    if (options.billing === 'api' && options.maxBudgetUsd === 0)
      return stated(report('limit_exceeded', { detail: BUDGET_REACHED }), 'not_run');
    if (!MODEL_PATTERN.test(request.model) || !CLAUDE_EFFORTS.includes(request.effort))
      return stated(
        report('invalid_response', { detail: 'model or effort outside the allowed form' }),
        'not_run',
      );
    // The reviewer reads the fresh checkout of the bound view: reads are allowed there only, and the
    // permission mode refuses everything no rule allows.
    const checkout = request.release?.checkout;
    if (typeof checkout !== 'string' || !isAbsolute(checkout))
      return stated(report('invalid_response', { detail: 'no released checkout' }), 'not_run');
    const { profiles } = request.release;
    const settings = JSON.stringify({
      permissions: { ...claudeRules(profiles, checkout), defaultMode: 'dontAsk' },
    });
    const base = options.environment;
    const baseUrl = Object.entries(base).find(([name]) => /^ANTHROPIC_BASE_URL$/iu.test(name))?.[1];
    const headers = Object.keys(base).some((name) => /^ANTHROPIC_CUSTOM_HEADERS$/iu.test(name));
    if ((baseUrl && !FIRST_PARTY.test(baseUrl)) || headers)
      return stated(
        report('authentication_failed', {
          detail: 'a custom Anthropic endpoint or header is set; this billing route refuses it',
        }),
        'not_run',
      );
    if ((options.billing === 'api') !== (request.credential !== null))
      return stated(
        report('authentication_failed', { detail: 'credential does not match the billing' }),
        'not_run',
      );
    const env = reviewEnvironment(
      base,
      checkout,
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
    if (status.aborted)
      return stated(report('interrupted', { detail: 'aborted by the caller' }), 'not_run');
    if (status.expired)
      return stated(report('limit_exceeded', { detail: 'deadline reached' }), 'not_run');
    if (!status.started)
      return stated(
        report('invalid_response', { detail: 'the Claude CLI did not start' }),
        'not_run',
      );
    if (!authenticated(status, options.billing))
      return stated(
        report('authentication_failed', {
          detail: `Claude authentication is not the required ${options.billing} billing; no inference started`,
        }),
        'mismatch',
      );
    const ceiling = options.maxBudgetUsd === 'warn' ? Infinity : options.maxBudgetUsd || Infinity;
    const maximum = Math.min(ceiling, request.spend?.remainingUsd ?? Infinity);
    const run = await options.launch({
      ...common,
      args: [
        '--print',
        ...(request.operation === 'qa' && request.system
          ? ['--system-prompt', request.system]
          : []),
        '--restricted',
        '--permission-mode',
        'dontAsk',
        '--tools',
        profiles.claude.tools.join(','),
        '--strict-mcp-config',
        ...(Number.isFinite(maximum) ? ['--max-budget-usd', maximum.toFixed(6)] : []),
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
      request.spend !== undefined &&
      request.spend.remainingUsd <= ceiling &&
      Number.isFinite(maximum);
    return stated(
      jobLimit && reported.outcome === 'limit_exceeded' && reported.detail === BUDGET_REACHED
        ? { ...reported, budgetReached: true }
        : reported,
      'matched',
      run,
    );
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
    provider: PROVIDER,
    billing: options.billing,
    operations,
    usageFormat: 'claude-stream-json',
    readsView: 'checkout',
    ...(options.billing === 'api' ? { endpoint: ANTHROPIC_ENDPOINT } : {}),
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
