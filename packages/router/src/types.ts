import type { CostRates, Usage } from '@temrax/pricing';
import type { Operation } from '@temrax/schema';
import type { ConfigRoute, ModelConfig } from '@temrax/schema/config';
import type { ReadFunctions } from './providers/openai-responses-api.ts';
import type { Secret } from './secret.ts';
import type { ReadProfiles } from './view/read-profile.ts';

export type { Operation };
export type Route = ConfigRoute;
export type Billing = 'api' | 'subscription';
export type ModelProfile = ModelConfig;

export const OPERATIONS: readonly Operation[] = ['review', 'qa', 'role'];
export const ROUTES: readonly Route[] = ['api-first', 'subscription-only'];

// What one attempt ended with. The first eight are the attempt outcomes of the result schema;
// the last six end an attempt for a reason that is never a provider's unavailability. The last two
// void a completed answer whose reviewer read nothing (`providers/void-attempt.ts`).
export const OUTCOMES = [
  'completed',
  'unavailable',
  'credit_exhausted',
  'spending_limit',
  'model_refused',
  'limit_exceeded',
  'interrupted',
  'invalid_response',
  'authentication_failed',
  'rate_limited',
  'content_rejected',
  'model_mismatch',
  'view_unread',
  'sandbox_unavailable',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

// What one attempt may read and send, the same for every attempt of a job: the bound view's
// read functions, the fresh checkout for a CLI attempt (null for an API attempt) and the read
// profiles generated from the configuration.
export interface AttemptRelease {
  readonly viewSha256: string;
  readonly requestSha256: string;
  readonly functions: ReadFunctions;
  readonly checkout: string | null;
  readonly profiles: ReadProfiles;
}

// The input of one attempt. `credential` is set only for an attempt under API billing; `prompt`
// is the bound request's text.
export interface AttemptRequest {
  readonly operation: Operation;
  readonly model: string;
  readonly effort: string;
  readonly prompt: string;
  readonly credential: Secret | null;
  readonly release: AttemptRelease;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
  // Set only for an attempt under API billing in a job with a budget.
  readonly spend?: SpendLimit | undefined;
}

// Rates in US dollars per million tokens.
export interface SpendRates {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

// What an API attempt may still spend, in US dollars, and the rates that apply to its model: the
// highest rates of an ordinary request, `above` for a request at or above a long-context
// threshold, and `usage`, the cache-aware rates that price a reported usage at the tier it reached.
// An adapter starts no model response whose worst case, added to what it has spent, would pass
// `remainingUsd`.
export interface SpendLimit extends SpendRates {
  readonly remainingUsd: number;
  readonly above?: (SpendRates & { readonly thresholdTokens: number }) | undefined;
  readonly usage?: CostRates | undefined;
}

// What a provider reports. `evidencedModel` is the model the provider says answered, never the
// requested one copied over; `usage` uses the provider-neutral form of `@temrax/pricing`.
export interface AttemptReport {
  readonly outcome: Outcome;
  readonly evidencedModel: string | null;
  readonly usage: Usage | null;
  readonly text: string | null;
  readonly detail: string | null;
  // The tool calls of a completed attempt, as the client's own session record holds them; only from an
  // adapter that declares `toolTrace`. Read by the profile probe; never written to a result.
  readonly toolCalls?: readonly ToolCall[];
  // True when the adapter stopped the attempt because its spend limit would be passed.
  readonly budgetReached?: boolean;
  // Under a spend limit, what the attempt spent by the adapter's own account in US dollars: each
  // response priced from its reported usage, a response without usage at its worst case.
  readonly spentUsd?: number;
}

// Why a command call has no command line the profile probe can attribute: a character or token
// outside the audited forms, a malformed pragma, another statement form, another tool, an argument
// outside the allow-list, an argument that asks for a command outside the sandbox, or an argument
// value of another kind.
export const AUDIT_REASONS = [
  'token',
  'pragma',
  'statement',
  'tool',
  'key',
  'escalation',
  'value',
] as const;
export type AuditReason = (typeof AUDIT_REASONS)[number];

// One tool call of a client: `tool` is `command` for a shell command (its command line as
// `input`), `<name>:unaudited` with its `reason` for a command call in no audited form, otherwise
// the client's own item type; `exitCode` is null when none was reported.
export interface ToolCall {
  readonly tool: string;
  readonly input: string;
  readonly exitCode: number | null;
  readonly output: string;
  readonly reason?: AuditReason;
}

// One command a client ran, as its session record holds it: the exit code (null when none was
// reported), the working folder as the client names it (null when none) and the output.
export interface CommandRun {
  readonly exitCode: number | null;
  readonly cwd: string | null;
  readonly output: string;
}

// The read confinement of a CLI adapter that reads a checkout: the allow-list sandbox of the bound
// view (`strict`), or the client's own read-only mode with credential files denied as a best effort.
export type ReadConfinementSpec =
  | { readonly kind: 'strict' }
  | { readonly kind: 'non-strict'; readonly credentials: readonly string[] };

// A provider adapter: one transport for one provider and one kind of billing. `switchReasons`
// lists, per operation, the outcomes after which an API attempt may switch to the same
// provider's subscription; only API adapters may declare them.
export interface ExecutionCapabilities {
  readonly read: boolean;
  readonly write: boolean;
  readonly workLocation: {
    readonly kind: 'native' | 'wsl' | 'remote';
    readonly path: string | null;
  };
  readonly providerSession: 'codex-thread' | 'claude-session' | 'custom';
  readonly confirmedEnd: boolean;
}
export interface ProviderAdapter {
  readonly execution?: ExecutionCapabilities;
  readonly id: string;
  readonly provider: string;
  readonly billing: Billing;
  readonly operations: readonly Operation[];
  readonly usageFormat: string;
  // How the adapter reads the view: through the read functions, or in a fresh checkout.
  readonly readsView: 'functions' | 'checkout';
  // For an API adapter: the base URL it sends the key and the request to. A profile that names an
  // endpoint runs only on an API adapter with exactly that endpoint.
  readonly endpoint?: string;
  readonly switchReasons?: Readonly<Partial<Record<Operation, readonly Outcome[]>>>;
  // True when every completed attempt reports its tool calls (`AttemptReport.toolCalls`).
  readonly toolTrace?: boolean;
  // The read confinement the adapter runs its client under; absent means `strict`.
  readonly confinement?: ReadConfinementSpec;
  attempt(request: AttemptRequest): Promise<AttemptReport>;
}

export const MODEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

export function report(
  outcome: Outcome,
  fields: Partial<Omit<AttemptReport, 'outcome'>> = {},
): AttemptReport {
  return {
    outcome,
    evidencedModel: fields.evidencedModel ?? null,
    usage: fields.usage ?? null,
    text: fields.text ?? null,
    detail: fields.detail ?? null,
    ...(fields.budgetReached === true ? { budgetReached: true } : {}),
    ...(typeof fields.spentUsd === 'number' ? { spentUsd: fields.spentUsd } : {}),
  };
}

// A finite count of zero or more, or undefined.
export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
