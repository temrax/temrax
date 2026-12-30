import { SlotOccupied, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { attemptCost, bundledCatalog, modelProvider, priceEntry } from '@temrax/pricing';
import type { AttemptCost, PriceCatalog, Usage } from '@temrax/pricing';
import type { EffectiveConfig } from '@temrax/schema/config';
import { billingRoute, decide, firstBilling } from './billing.ts';
import { assertCredentialOwnership, credentialName } from './credentials.ts';
import type { CredentialSource } from './credentials.ts';
import { coversSubscription } from './host.ts';
import type { PersonalHostAllowance } from './host.ts';
import { RouterRefusal } from './refusal.ts';
import { providerDataOf, releasedSecurity, releaseFor } from './release.ts';
import type { ProviderRegistry } from './registry.ts';
import { Secret, redactor } from './secret.ts';
import { addUsd, spendLimit } from './spend.ts';
import { OPERATIONS, OUTCOMES, ROUTES, report } from './types.ts';
import type {
  AttemptRelease,
  AttemptAccounting,
  AttemptReport,
  Billing,
  ModelProfile,
  Operation,
  Outcome,
  ProviderAdapter,
  Route,
  SpendLimit,
} from './types.ts';
import { openCheckout } from './view/checkout.ts';
import type { Checkout } from './view/checkout.ts';
import { readFunctions } from './view/read-functions.ts';
import { readProfiles } from './view/read-profile.ts';
import type { ReadProfiles } from './view/read-profile.ts';
import { isBoundRequest } from './view/request.ts';
import type { BoundRequest, ViewBinding } from './view/request.ts';
import { isIntactView, rulesDigest } from './view/view.ts';

// The seam of a writing job: `save` before the first attempt, `restore` before every billing
// switch and model fallback. After a stop nothing is restored, so the partial state stays.
export interface WorkspaceGuard {
  save(): void | Promise<void>;
  restore(): void | Promise<void>;
}

export interface DispatchRequest {
  readonly operation: Operation;
  // The configured route; the billing rule may narrow it to `subscription-only`.
  readonly configuredRoute: Route;
  // The provider of the calling client, or null for standalone use.
  readonly callerProvider: string | null;
  // The primary profile, then at most one fallback profile of the same provider.
  readonly profiles: readonly ModelProfile[];
  // The request bound to its view by `bindRequest`; without it nothing is sent.
  readonly bound: BoundRequest;
  // The view hash the caller expects, for example from its own record of the view.
  readonly expectedViewSha256?: string | undefined;
  readonly guard?: WorkspaceGuard | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
  // The most the job may spend under API billing, in US dollars. Once the API attempts have spent
  // it, no further API attempt starts and the job stops with cause `budget`.
  readonly budgetUsd?: number | undefined;
}

// A failed profile probe with a classified report: the outcome class decided by the probe's
// precedence (an observed integrity failure, another evidenced model, a billing class the adapter
// stated as rejected before any inference, else the adapter's outcome).
export interface ProbeFailure {
  readonly passed: false;
  readonly outcome: Outcome;
}

// Says whether a CLI under the given read profiles reads an allowed file of a probe checkout and
// neither a canary in a denied path nor one in a plain folder outside the checkout. It runs the
// same client and launcher as the adapter.
//
// Contract of the answer: only a literal `true` passes. A failed probe answers with a
// `ProbeFailure`, or with bare `false` when it has no classifiable report (no adapter, no profile,
// no credential, no report). A thrown error is no answer: dispatch records it as a probe exception
// and treats it as no classifiable report. Every answer but `true` blocks the probed channel: under
// effective `api-first`, a classified `credit_exhausted` or `spending_limit` of an API-billed
// channel goes to the switch rule (`decide`, no model fallback); every other answer stops the job
// `probe_failed`.
//
// The request names the selected adapter by its registry identity (provider and billing, beside its
// id), the active model profile, and the credential dispatch holds for that profile under API
// billing (null on the subscription): the probe reads no credential itself. The job's signal and
// deadline reach every step of the probe.
export type ProfileProbe = (input: {
  readonly adapter: string;
  readonly provider: string;
  readonly billing: Billing;
  readonly profile: ModelProfile;
  readonly credential: Secret | null;
  readonly profiles: ReadProfiles;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
}) => Promise<boolean | ProbeFailure>;

// What CLI attempts need: where fresh checkouts are made, the profile probe that gates every CLI
// start, and the host paths no CLI reviewer may read (for example the live repository and the
// key files).
export interface CliRelease {
  readonly checkoutRoot: string;
  readonly probe: ProfileProbe;
  readonly hostDeny?: readonly string[];
}

export interface DispatchContext {
  readonly registry: ProviderRegistry;
  readonly credentials: CredentialSource;
  readonly config: Pick<EffectiveConfig, 'credentials' | 'security'> &
    Partial<Pick<EffectiveConfig, 'models'>>;
  readonly cli?: CliRelease;
  readonly catalog?: PriceCatalog;
  readonly clock?: () => number;
  // The host's allowance from `readPersonalHost`. Without one that covers a provider, a
  // `subscription-only` route of that provider is refused and its subscription adapter counts as
  // not available, whoever registered it.
  readonly personalHost?: PersonalHostAllowance | null;
}

export interface AttemptRecord {
  readonly profile: string;
  readonly channel: string;
  readonly billing: Billing;
  readonly model: string;
  readonly effort: string;
  readonly outcome: Outcome;
  readonly evidencedModel: string | null;
  readonly usage: Usage | null;
  /** An API can report measured usage for a response it does not charge. */
  readonly accounting?: AttemptAccounting;
  readonly cost: AttemptCost;
  readonly detail: string | null;
  readonly viewSha256: string;
  readonly requestSha256: string;
}

export interface Switch {
  readonly kind: 'billing' | 'model';
  readonly reason: Outcome;
  readonly from: { readonly profile: string; readonly billing: Billing };
  readonly to: { readonly profile: string; readonly billing: Billing };
}

// A profile probe that threw: the job stops with `probe_failed` as for a failed probe, and the
// record keeps which probe threw and its message, redacted and cut to `PROBE_MESSAGE_LIMIT`
// characters.
export interface ProbeException {
  readonly kind: 'probe_exception';
  readonly adapter: string;
  readonly billing: Billing;
  readonly message: string;
}

export const PROBE_MESSAGE_LIMIT = 500;

export interface DispatchResult {
  readonly status: 'finished' | 'stopped';
  readonly route: Route;
  readonly attempts: readonly AttemptRecord[];
  readonly switches: readonly Switch[];
  // The outcome of the last attempt, or null when the job stopped between attempts.
  readonly outcome: Outcome | null;
  // Why the job stopped between attempts: `aborted`, `deadline`, `budget`, `restore_failed`, a
  // CLI start the profile probe did not allow (`probe_failed`), a checkout that could not be
  // written (`checkout_failed`), or a writing job whose next adapter after a switch or fallback
  // lacks a confirmed end (`route_unsupported`).
  readonly cause:
    | 'aborted'
    | 'deadline'
    | 'budget'
    | 'restore_failed'
    | 'probe_failed'
    | 'checkout_failed'
    | 'slot_occupied'
    | 'end_unconfirmed'
    | 'route_unsupported'
    | null;
  readonly text: string | null;
  /** Operator-facing explanation when dispatch stopped for a slot refusal (`slot_occupied`). */
  readonly message?: string | null;
  // Every profile probe of the job that threw, in order.
  readonly probeExceptions: readonly ProbeException[];
  // The view, request and omissions every attempt of the job was bound to.
  readonly binding: ViewBinding;
}

// After a CLI attempt: a checkout that changed during the call voids the answer, which then
// stops the job (an invalid answer never falls back). An unconfirmed end retains its checkout.
async function closeCheckout(checkout: Checkout, reported: AttemptReport): Promise<AttemptReport> {
  const intact = await checkout.intact();
  let removed = true;
  try {
    await checkout.remove();
  } catch {
    removed = false;
  }
  const note = removed ? '' : '; the checkout could not be removed';
  if (!intact)
    return {
      ...reported,
      outcome: 'invalid_response',
      text: null,
      detail: `the checkout changed during the call${note}`,
    };
  return removed
    ? reported
    : { ...reported, detail: `${reported.detail ?? 'attempt ended'}${note}` };
}

// Whether a configured endpoint is the adapter's: equal https URLs, a trailing slash ignored.
function sameEndpoint(configured: string, adapter: string | undefined): boolean {
  if (adapter === undefined) return false;
  try {
    const normal = (value: string) => new URL(value).href.replace(/\/+$/u, '');
    return normal(configured) === normal(adapter);
  } catch {
    return false;
  }
}

function checkRequest(request: DispatchRequest): void {
  const invalid = (reason: string) => new RouterRefusal('invalid_request', reason);
  if (!OPERATIONS.includes(request.operation)) throw invalid('unknown operation');
  if (!ROUTES.includes(request.configuredRoute)) throw invalid('unknown route');
  if (!isBoundRequest(request.bound) || !isIntactView(request.bound.view))
    throw new RouterRefusal(
      'view_unbound',
      'the request has no view bound by the router, or its view changed; nothing is sent',
    );
  if (request.bound.operation !== request.operation)
    throw invalid('the bound request is for another operation');
  if (
    request.expectedViewSha256 !== undefined &&
    request.expectedViewSha256 !== request.bound.binding.viewSha256
  )
    throw new RouterRefusal(
      'view_unbound',
      'the bound view is not the expected view; nothing is sent',
    );
  // A two-sided writing request must never become a planning job by losing its guard.
  if (request.operation === 'qa' && !request.guard) {
    const view = request.bound.view;
    if (view.base !== view.candidate || view.files.candidate.length || view.changes.length)
      throw invalid('unguarded QA requires a base-only view');
  }
  const { profiles } = request;
  if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 2)
    throw invalid('one profile and at most one fallback profile');
  if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length)
    throw invalid('the fallback profile must differ from the primary profile');
  const [primary, fallback] = profiles as [ModelProfile, ModelProfile?];
  if (fallback && fallback.provider !== primary.provider)
    throw new RouterRefusal(
      'fallback_provider',
      `the fallback profile ${fallback.id} (${fallback.provider}) leaves the provider of ${primary.id} (${primary.provider}); another provider needs a call of its own with its own route`,
    );
}

// Runs one operation over the planned profiles. Every refusal happens before the first provider
// call: a subscription route the host does not allow, an unsupported route, a crossing fallback, a
// catalog provider that differs from the configured one, and a missing key on `api-first`, which
// stops without any switch.
export async function dispatch(
  request: DispatchRequest,
  context: DispatchContext,
): Promise<DispatchResult> {
  checkRequest(request);
  const { operation, profiles } = request;
  // The project's data release (REQ-SEC-003), before anything else: every probe, attempt, billing
  // switch and model fallback of the job goes to the providers of its profiles, so each of them must
  // be released for the operation; without a release nothing is sent.
  const providerData = providerDataOf(context.config.security);
  const releases = profiles.map((profile) => releaseFor(providerData, profile.provider, operation));
  for (const [index, answer] of releases.entries())
    if (!answer.released)
      throw new RouterRefusal(
        answer.refusal,
        answer.refusal === 'provider_data_missing'
          ? 'the configuration has no data release (security.providerData); the router sends nothing'
          : `the data release does not allow ${operation} requests to provider ${profiles[index]!.provider}; nothing was called`,
      );
  const jobRelease = (releases[0] as Extract<(typeof releases)[number], { released: true }>)
    .release;
  if (request.bound.binding.attachments.length > 0 && !jobRelease.attachments)
    throw new RouterRefusal(
      'attachments_unreleased',
      `the data release does not allow attachments to provider ${jobRelease.provider}; nothing was called`,
    );
  if (request.bound.imageCheck && jobRelease.provider !== 'openai')
    throw new RouterRefusal('route_unsupported', 'Only OpenAI supports image checks.');
  // The view must have been built under the release rules of this job's provider.
  if (
    request.bound.view.rules !== rulesDigest(releasedSecurity(context.config.security, jobRelease))
  )
    throw new RouterRefusal(
      'view_unbound',
      "the view was built under other exclusion, secret patterns or sides than the release of the job's provider; nothing is sent",
    );
  const { registry } = context;
  const catalog = context.catalog ?? bundledCatalog;
  const clock = context.clock ?? Date.now;
  const primary = profiles[0]!;
  const route = billingRoute({
    configured: request.configuredRoute,
    callerProvider: request.callerProvider,
    modelProvider: primary.provider,
  });
  const start = firstBilling(route);
  // Subscription routes stay personal: a subscription adapter counts only where the host's
  // allowance covers its provider.
  const covered = (provider: string) => coversSubscription(context.personalHost, provider);
  const find = (provider: string, billing: Billing): ProviderAdapter | null => {
    if (billing === 'subscription' && !covered(provider)) return null;
    const adapter = registry.find(provider, billing, operation);
    if (!request.bound.imageCheck || !adapter) return adapter;
    const supported =
      billing === 'api'
        ? adapter.id === 'openai-agents-api'
        : adapter.id === 'codex-cli' &&
          adapter.execution?.workLocation.kind === 'native' &&
          adapter.readsView === 'checkout';
    return supported ? adapter : null;
  };
  if (route === 'subscription-only')
    for (const profile of profiles)
      if (!covered(profile.provider))
        throw new RouterRefusal(
          'subscription_not_personal',
          `the route is subscription-only and the subscription of provider ${profile.provider} is not allowed on this host (no personal-host mark covers it, or this is a CI run); nothing was called`,
        );

  for (const profile of profiles) {
    const listed = modelProvider(catalog, profile.model);
    if (listed !== null && listed !== profile.provider)
      throw new RouterRefusal(
        'provider_mismatch',
        `profile ${profile.id} names provider ${profile.provider}, the price catalog ${listed}`,
      );
    const selected = find(profile.provider, start);
    if (operation === 'qa' && !request.guard && selected && !selected.execution?.read)
      throw new RouterRefusal('route_unsupported', 'QA needs read access');
    if (
      operation === 'qa' &&
      request.guard &&
      selected &&
      (!selected.execution?.write || !selected.execution.confirmedEnd)
    )
      throw new RouterRefusal('route_unsupported', 'a writing adapter needs confirmed end');
    if (!selected)
      throw new RouterRefusal(
        'route_unsupported',
        `provider ${profile.provider} has no ${start} adapter for ${operation} on route ${route}`,
      );
    // The key and the bound request go only to the endpoint the trusted configuration names.
    const api = route === 'api-first' ? registry.find(profile.provider, 'api', operation) : null;
    if (
      profile.endpoint !== undefined &&
      api &&
      sameEndpoint(profile.endpoint, api.endpoint) === false
    )
      throw new RouterRefusal(
        'endpoint_mismatch',
        `profile ${profile.id} names an endpoint its ${api.id} adapter does not send to; nothing was called`,
      );
  }

  // The key check runs for every profile before any call, so a fallback cannot reach a call
  // that a missing key forbids. The subscription-only route never reads a key.
  const keys = new Map<string, Secret>();
  if (route === 'api-first') {
    for (const profile of profiles) {
      const name = credentialName(context.config, profile);
      if (name !== null) assertCredentialOwnership(context.config, profile, name);
      const value = name === null ? undefined : context.credentials.read(name);
      if (typeof value !== 'string' || value.trim() === '')
        throw new RouterRefusal(
          'key_missing',
          `the API key ${name ?? `of provider ${profile.provider} (no key name configured)`} for profile ${profile.id} is missing; nothing was called and the job does not switch to the subscription`,
        );
      keys.set(profile.id, new Secret(value));
    }
  }
  const { redact } = redactor([...keys.values()]);
  const clean = (text: string | null) => (text === null ? null : redact(text));

  // One release for every attempt, route, billing switch and fallback of the job.
  const { bound } = request;
  let readProfile: ReadProfiles;
  try {
    readProfile = readProfiles(context.config.security.readProfile, context.cli?.hostDeny ?? []);
  } catch {
    throw new RouterRefusal('invalid_request', 'the read profile cannot be generated');
  }
  const functions = readFunctions(bound.view, readProfile.functions);
  const release = (checkout: string | null): AttemptRelease => ({
    viewSha256: bound.binding.viewSha256,
    requestSha256: bound.binding.requestSha256,
    functions,
    checkout,
    profiles: readProfile,
  });
  const probed = new Set<string>();
  const probeExceptions: ProbeException[] = [];
  // The probe gate: no CLI adapter starts in a job before its profile probe passed. A missing
  // probe, a failed one (classified or not) and an exception all block the start; an exception is
  // recorded. Only a literal `true` passes. A pass is remembered per provider, billing and
  // profile: another profile of the same adapter is probed with its own model and effort. A failed
  // probe answers its classified outcome, or null without a classifiable report (bare `false`, any
  // other answer, an exception, no probe).
  const probeGate = async (
    adapter: ProviderAdapter,
    profile: ModelProfile,
  ): Promise<
    { readonly passed: true } | { readonly passed: false; readonly outcome: Outcome | null }
  > => {
    const key = JSON.stringify([adapter.provider, adapter.billing, profile.id]);
    if (probed.has(key)) return { passed: true };
    let answer: unknown = false;
    try {
      answer =
        context.cli === undefined
          ? false
          : await context.cli.probe({
              adapter: adapter.id,
              provider: adapter.provider,
              billing: adapter.billing,
              profile,
              credential: adapter.billing === 'api' ? (keys.get(profile.id) ?? null) : null,
              profiles: readProfile,
              signal: request.signal,
              deadline: request.deadline,
            });
    } catch (error) {
      if (error instanceof SlotOccupied) throw error;
      answer = false;
      const message =
        error instanceof Error ? `${error.name}: ${error.message}` : `thrown ${typeof error}`;
      probeExceptions.push({
        kind: 'probe_exception',
        adapter: adapter.id,
        billing: adapter.billing,
        message: redact(message).slice(0, PROBE_MESSAGE_LIMIT),
      });
    }
    if (answer === true) {
      probed.add(key);
      return { passed: true };
    }
    return { passed: false, outcome: classifiedOutcome(answer) };
  };

  if (request.guard) {
    try {
      await request.guard.save();
    } catch {
      throw new RouterRefusal('save_failed', 'the workspace state could not be saved');
    }
  }

  const attempts: AttemptRecord[] = [];
  const switches: Switch[] = [];
  const stopped = (cause: DispatchResult['cause']): DispatchResult => ({
    status: 'stopped',
    route,
    attempts,
    switches,
    outcome: attempts.at(-1)?.outcome ?? null,
    cause,
    text: null,
    probeExceptions,
    binding: bound.binding,
  });

  let index = 0;
  let billing: Billing = start;
  let spent = false;
  let spentUsd = 0;

  // The step after a decided switch or fallback, the same at the probe and after an attempt: a halt
  // keeps the partial state (no restore, nothing further); a writing job whose next adapter lacks a
  // confirmed end stops with its attempts, costs and chain; a spent budget that forbids the next API
  // attempt stops before the restore; then the workspace is restored and the chain records the step.
  // It answers the stopped result, or null when the job goes on.
  const advance = async (
    action: 'switch_billing' | 'fallback_model',
    outcome: Outcome,
    profile: ModelProfile,
  ): Promise<DispatchResult | null> => {
    if (request.signal?.aborted) return stopped('aborted');
    if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
    const nextAdapter =
      action === 'switch_billing'
        ? find(profile.provider, 'subscription')
        : find(profiles[index + 1]!.provider, spent ? 'subscription' : start);
    if (operation === 'qa' && !request.guard && !nextAdapter?.execution?.read)
      return stopped('route_unsupported');
    if (
      operation === 'qa' &&
      request.guard &&
      (!nextAdapter?.execution?.write || !nextAdapter.execution.confirmedEnd)
    )
      return stopped('route_unsupported');
    // The same billing the switch or fallback below sets.
    const nextBilling: Billing = action === 'switch_billing' || spent ? 'subscription' : start;
    if (nextBilling === 'api' && request.budgetUsd !== undefined && !(spentUsd < request.budgetUsd))
      return stopped('budget');
    if (request.guard) {
      let restored = true;
      try {
        await request.guard.restore();
      } catch {
        restored = false;
      }
      // A halt during the restore keeps its own cause, whether the restore failed or not, and the
      // step is not taken.
      if (request.signal?.aborted) return stopped('aborted');
      if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
      if (!restored) return stopped('restore_failed');
    }
    const from = { profile: profile.id, billing };
    if (action === 'switch_billing') {
      billing = 'subscription';
      if (outcome === 'credit_exhausted' || outcome === 'spending_limit') spent = true;
      switches.push({
        kind: 'billing',
        reason: outcome,
        from,
        to: { profile: profile.id, billing },
      });
    } else {
      index += 1;
      // Exhausted credit and a reached spending limit hold for the whole account: after a switch
      // for them the fallback profile stays on the subscription instead of calling the API again.
      billing = spent ? 'subscription' : start;
      switches.push({
        kind: 'model',
        reason: outcome,
        from,
        to: { profile: profiles[index]!.id, billing },
      });
    }
    return null;
  };

  for (;;) {
    if (request.signal?.aborted) return stopped('aborted');
    if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
    if (billing === 'api' && request.budgetUsd !== undefined && !(spentUsd < request.budgetUsd))
      return stopped('budget');
    const profile = profiles[index]!;
    if (route === 'subscription-only' && billing === 'api')
      throw new Error('an API attempt on the subscription-only route');
    const adapter = find(profile.provider, billing);
    if (adapter === null)
      throw new Error(`no ${billing} adapter of ${profile.provider} at an attempt`);
    if (
      operation === 'qa' &&
      request.guard &&
      (!adapter.execution?.write || !adapter.execution.confirmedEnd)
    )
      throw new RouterRefusal('route_unsupported', 'a writing adapter needs confirmed end');
    // An API attempt of a job with a budget gets what is left of it and the model's highest
    // rates. A model the catalog cannot price cannot be bounded, so no such attempt starts.
    const entry = priceEntry(catalog, profile.model);
    let spend: SpendLimit | undefined;
    if (billing === 'api' && request.budgetUsd !== undefined) {
      if (entry === null) return stopped('budget');
      const remaining =
        adapter.id === 'gemini-api'
          ? addUsd(request.budgetUsd, -spentUsd)
          : request.budgetUsd - spentUsd;
      spend = spendLimit(entry, remaining);
    }
    let checkout: Checkout | null = null;
    if (adapter.readsView === 'checkout') {
      let gate: Awaited<ReturnType<typeof probeGate>>;
      try {
        gate = await probeGate(adapter, profile);
      } catch (error) {
        if (error instanceof SlotOccupied) {
          return { ...stopped('slot_occupied'), message: clean(error.message) };
        }
        throw error;
      }
      // The job's controls first: a halt during the gate, pass or fail, is the halt's own cause.
      if (request.signal?.aborted) return stopped('aborted');
      if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
      if (!gate.passed) {
        // Only a clean money rejection of the probe may switch, and only to the subscription; no
        // model fallback follows a failed probe. Everything else blocks the channel and the job.
        const action =
          gate.outcome === 'credit_exhausted' || gate.outcome === 'spending_limit'
            ? decide({
                operation,
                route,
                billing,
                outcome: gate.outcome,
                switchReasons: adapter.switchReasons?.[operation] ?? [],
                subscriptionAvailable: find(profile.provider, 'subscription') !== null,
                fallbackAvailable: false,
              })
            : 'stop';
        if (action !== 'switch_billing') return stopped('probe_failed');
        const halted = await advance(action, gate.outcome!, profile);
        if (halted !== null) return halted;
        continue;
      }
      try {
        checkout = await openCheckout(
          bound.view,
          context.cli!.checkoutRoot,
          undefined,
          bound.imageCheck?.pictures,
        );
      } catch {
        return stopped('checkout_failed');
      }
      // Again right before the client starts: a halt while the checkout was opened starts nothing.
      const halted = request.signal?.aborted
        ? 'aborted'
        : request.deadline !== undefined && clock() >= request.deadline
          ? 'deadline'
          : null;
      if (halted !== null) {
        await checkout.remove().catch(() => undefined);
        return stopped(halted);
      }
    }
    let reported: AttemptReport;
    try {
      reported = await adapter.attempt({
        operation,
        model: profile.model,
        effort: profile.effort,
        prompt: bound.text,
        ...(bound.imageCheck ? { pictures: bound.imageCheck.pictures } : {}),
        ...(bound.system === undefined ? {} : { system: bound.system }),
        credential: billing === 'api' ? keys.get(profile.id)! : null,
        release: release(checkout?.path ?? null),
        signal: request.signal,
        deadline: request.deadline,
        spend,
        ...(adapter.id === 'gemini-api' ? { price: entry } : {}),
      });
    } catch (error) {
      if (error instanceof SlotOccupied) {
        await checkout?.remove().catch(() => undefined);
        return { ...stopped('slot_occupied'), message: clean(error.message) };
      }
      if (error instanceof UnconfirmedEnd) {
        checkout?.retain();
        return stopped('end_unconfirmed');
      }
      // An adapter failure is never read as unavailability.
      reported = report('invalid_response', {
        detail: `adapter error: ${error instanceof Error ? error.message : 'unknown'}`,
      });
    }
    if (checkout) reported = await closeCheckout(checkout, reported);
    let outcome: Outcome = OUTCOMES.includes(reported.outcome)
      ? reported.outcome
      : 'invalid_response';
    // A completed answer counts only from the requested model, evidenced by the provider; any
    // other evidenced model stops every attempt except a refusal, which stops anyway.
    const evidenced = reported.evidencedModel;
    const matches =
      adapter.id === 'gemini-api' && entry?.provider === 'google'
        ? evidenced !== null && entry.modelVersions.includes(evidenced)
        : evidenced === profile.model;
    if (
      !matches &&
      (outcome === 'completed' || (outcome !== 'model_refused' && evidenced !== null))
    )
      outcome = 'model_mismatch';
    const accounting =
      adapter.id === 'gemini-api'
        ? (reported.accounting ?? {
            billableUsage: {
              input_tokens: 0,
              output_tokens: 0,
              input_tokens_details: { cached_tokens: 0 },
            },
            costCoverage: 'partial' as const,
          })
        : undefined;
    if (adapter.id === 'gemini-api' && !reported.accounting) outcome = 'invalid_response';
    const charged = accounting?.standardUsage ?? accounting?.billableUsage ?? reported.usage;
    const unknown =
      accounting?.costCoverage === 'partial' &&
      charged?.input_tokens === 0 &&
      charged.output_tokens === 0;
    const cost = attemptCost(unknown ? null : charged, entry, billing);
    // What the attempt spent: the priced usage, or the adapter's own account when that is higher,
    // as for a response whose usage is missing and counts at its worst case.
    if (billing === 'api') {
      const debit = Math.max(
        cost.amountPaidUsd ?? cost.apiEquivalentUsd ?? 0,
        reported.spentUsd !== undefined && Number.isFinite(reported.spentUsd)
          ? reported.spentUsd
          : 0,
      );
      spentUsd = adapter.id === 'gemini-api' ? addUsd(spentUsd, debit) : spentUsd + debit;
    }
    attempts.push({
      profile: profile.id,
      channel: adapter.id,
      billing,
      model: profile.model,
      effort: profile.effort,
      outcome,
      evidencedModel: clean(reported.evidencedModel),
      usage: reported.usage,
      ...(accounting ? { accounting } : {}),
      cost,
      detail: clean(reported.detail),
      viewSha256: bound.binding.viewSha256,
      requestSha256: bound.binding.requestSha256,
    });
    // The adapter stopped before a step that could have passed the budget.
    if (billing === 'api' && reported.budgetReached === true) return stopped('budget');

    const action = decide({
      operation,
      route,
      billing,
      outcome,
      switchReasons: adapter.switchReasons?.[operation] ?? [],
      subscriptionAvailable: find(profile.provider, 'subscription') !== null,
      fallbackAvailable: index + 1 < profiles.length,
    });
    if (action === 'finish')
      return {
        status: 'finished',
        route,
        attempts,
        switches,
        outcome,
        cause: null,
        text: clean(reported.text),
        probeExceptions,
        binding: bound.binding,
      };
    if (action === 'stop') return stopped(null);
    // A halt during the attempt keeps the partial state: no restore, no further attempt.
    const halted = await advance(action, outcome, profile);
    if (halted !== null) return halted;
  }
}

// The outcome class of a probe's classified failure; null for any other answer (bare `false`, an
// unknown class, anything else), which is no classifiable report.
function classifiedOutcome(answer: unknown): Outcome | null {
  if (answer === null || typeof answer !== 'object') return null;
  const failure = answer as Partial<ProbeFailure>;
  return failure.passed === false && OUTCOMES.includes(failure.outcome as Outcome)
    ? (failure.outcome as Outcome)
    : null;
}
