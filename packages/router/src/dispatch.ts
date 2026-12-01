import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { attemptCost, bundledCatalog, modelProvider, priceEntry } from '@temrax/pricing';
import type { AttemptCost, PriceCatalog, Usage } from '@temrax/pricing';
import type { EffectiveConfig } from '@temrax/schema/config';
import { billingRoute, decide, firstBilling } from './billing.ts';
import { credentialName } from './credentials.ts';
import type { CredentialSource } from './credentials.ts';
import { RouterRefusal } from './refusal.ts';
import type { ProviderRegistry } from './registry.ts';
import { Secret, redactor } from './secret.ts';
import { OPERATIONS, OUTCOMES, ROUTES, report } from './types.ts';
import type { AttemptReport, Billing, ModelProfile, Operation, Outcome, Route } from './types.ts';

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
  readonly prompt: string;
  readonly guard?: WorkspaceGuard | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
  // The most the job may spend under API billing, in US dollars. Once the API attempts have spent
  // it, no further API attempt starts and the job stops with cause `budget`.
  readonly budgetUsd?: number | undefined;
}

export interface DispatchContext {
  readonly registry: ProviderRegistry;
  readonly credentials: CredentialSource;
  readonly config: Pick<EffectiveConfig, 'credentials'>;
  readonly catalog?: PriceCatalog;
  readonly clock?: () => number;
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
  readonly cost: AttemptCost;
  readonly detail: string | null;
}

export interface Switch {
  readonly kind: 'billing' | 'model';
  readonly reason: Outcome;
  readonly from: { readonly profile: string; readonly billing: Billing };
  readonly to: { readonly profile: string; readonly billing: Billing };
}

export interface DispatchResult {
  readonly status: 'finished' | 'stopped';
  readonly route: Route;
  readonly attempts: readonly AttemptRecord[];
  readonly switches: readonly Switch[];
  // The outcome of the last attempt, or null when the job stopped between attempts.
  readonly outcome: Outcome | null;
  // Why the job stopped between attempts, including missing supervisor end evidence.
  readonly cause: 'aborted' | 'deadline' | 'budget' | 'restore_failed' | 'end_unconfirmed' | null;
  readonly text: string | null;
}

function checkRequest(request: DispatchRequest): void {
  const invalid = (reason: string) => new RouterRefusal('invalid_request', reason);
  if (!OPERATIONS.includes(request.operation)) throw invalid('unknown operation');
  if (!ROUTES.includes(request.configuredRoute)) throw invalid('unknown route');
  if (typeof request.prompt !== 'string') throw invalid('the prompt must be text');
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
  if (request.operation === 'qa' && !request.guard)
    throw invalid('a writing job needs a workspace guard');
}

// Runs one operation over the planned profiles. Every refusal happens before the first provider
// call: an unsupported route, a crossing fallback, a catalog provider that differs from the
// configured one, and a missing key on `api-first`, which stops without any switch.
export async function dispatch(
  request: DispatchRequest,
  context: DispatchContext,
): Promise<DispatchResult> {
  checkRequest(request);
  const { operation, profiles } = request;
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

  for (const profile of profiles) {
    const listed = modelProvider(catalog, profile.model);
    if (listed !== null && listed !== profile.provider)
      throw new RouterRefusal(
        'provider_mismatch',
        `profile ${profile.id} names provider ${profile.provider}, the price catalog ${listed}`,
      );
    const selected = registry.find(profile.provider, start, operation);
    if (
      operation === 'qa' &&
      selected &&
      (!selected.execution?.write || !selected.execution.confirmedEnd)
    )
      throw new RouterRefusal('route_unsupported', 'a writing adapter needs confirmed end');
    if (!selected)
      throw new RouterRefusal(
        'route_unsupported',
        `provider ${profile.provider} has no ${start} adapter for ${operation} on route ${route}`,
      );
  }

  // The key check runs for every profile before any call, so a fallback cannot reach a call
  // that a missing key forbids. The subscription-only route never reads a key.
  const keys = new Map<string, Secret>();
  if (route === 'api-first') {
    for (const profile of profiles) {
      const name = credentialName(context.config, profile);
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
  });

  let index = 0;
  let billing: Billing = start;
  let spent = false;
  let spentUsd = 0;
  for (;;) {
    if (request.signal?.aborted) return stopped('aborted');
    if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
    if (billing === 'api' && request.budgetUsd !== undefined && !(spentUsd < request.budgetUsd))
      return stopped('budget');
    const profile = profiles[index]!;
    if (route === 'subscription-only' && billing === 'api')
      throw new Error('an API attempt on the subscription-only route');
    const adapter = registry.find(profile.provider, billing, operation)!;
    if (operation === 'qa' && (!adapter.execution?.write || !adapter.execution.confirmedEnd))
      throw new RouterRefusal('route_unsupported', 'a writing adapter needs confirmed end');
    let reported: AttemptReport;
    try {
      reported = await adapter.attempt({
        operation,
        model: profile.model,
        effort: profile.effort,
        prompt: request.prompt,
        credential: billing === 'api' ? keys.get(profile.id)! : null,
        signal: request.signal,
        deadline: request.deadline,
      });
    } catch (error) {
      if (error instanceof UnconfirmedEnd) return stopped('end_unconfirmed');
      // An adapter failure is never read as unavailability.
      reported = report('invalid_response', {
        detail: `adapter error: ${error instanceof Error ? error.message : 'unknown'}`,
      });
    }
    let outcome: Outcome = OUTCOMES.includes(reported.outcome)
      ? reported.outcome
      : 'invalid_response';
    // A completed answer counts only from the requested model, evidenced by the provider; any
    // other evidenced model stops every attempt except a refusal, which stops anyway.
    if (
      (outcome === 'completed' && reported.evidencedModel !== profile.model) ||
      (outcome !== 'model_refused' &&
        reported.evidencedModel !== null &&
        reported.evidencedModel !== profile.model)
    )
      outcome = 'model_mismatch';
    const entry = priceEntry(catalog, profile.model);
    const cost = attemptCost(reported.usage, entry, billing);
    if (billing === 'api') spentUsd += cost.amountPaidUsd ?? cost.apiEquivalentUsd ?? 0;
    attempts.push({
      profile: profile.id,
      channel: adapter.id,
      billing,
      model: profile.model,
      effort: profile.effort,
      outcome,
      evidencedModel: clean(reported.evidencedModel),
      usage: reported.usage,
      cost,
      detail: clean(reported.detail),
    });

    const action = decide({
      operation,
      route,
      billing,
      outcome,
      switchReasons: adapter.switchReasons?.[operation] ?? [],
      subscriptionAvailable: registry.find(profile.provider, 'subscription', operation) !== null,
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
      };
    if (action === 'stop') return stopped(null);
    // A halt during the attempt keeps the partial state: no restore, no further attempt.
    if (request.signal?.aborted) return stopped('aborted');
    if (request.deadline !== undefined && clock() >= request.deadline) return stopped('deadline');
    const nextAdapter =
      action === 'switch_billing'
        ? registry.find(profile.provider, 'subscription', operation)
        : registry.find(profiles[index + 1]!.provider, spent ? 'subscription' : start, operation);
    if (
      operation === 'qa' &&
      (!nextAdapter?.execution?.write || !nextAdapter.execution.confirmedEnd)
    )
      throw new RouterRefusal('route_unsupported', 'a writing adapter needs confirmed end');
    // A spent budget that forbids the next API attempt is a halt as well: it stops before the
    // restore, so the partial state stays.
    // The same billing the switch or fallback below sets.
    const nextBilling: Billing = action === 'switch_billing' || spent ? 'subscription' : start;
    if (nextBilling === 'api' && request.budgetUsd !== undefined && !(spentUsd < request.budgetUsd))
      return stopped('budget');
    if (request.guard) {
      try {
        await request.guard.restore();
      } catch {
        return stopped('restore_failed');
      }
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
  }
}
