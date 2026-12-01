import type { Billing, Operation, Outcome, Route } from './types.ts';

// The billing rule. A reviewer of the caller's own provider runs on the subscription only; a
// reviewer of another provider takes the configured route, `api-first` by default. A caller
// without a provider (standalone use) takes the configured route.
export function billingRoute(input: {
  readonly configured: Route;
  readonly callerProvider: string | null;
  readonly modelProvider: string;
}): Route {
  if (input.configured !== 'api-first' && input.configured !== 'subscription-only')
    throw new TypeError('unknown route');
  return input.callerProvider !== null && input.callerProvider === input.modelProvider
    ? 'subscription-only'
    : input.configured;
}

export function firstBilling(route: Route): Billing {
  return route === 'api-first' ? 'api' : 'subscription';
}

// The only outcomes that may ever switch an API attempt to the subscription. A provider narrows
// them per operation; it can never widen them.
export const SWITCHABLE: readonly Outcome[] = ['credit_exhausted', 'spending_limit', 'unavailable'];

export type Action = 'finish' | 'switch_billing' | 'fallback_model' | 'stop';

export interface DecisionInput {
  readonly operation: Operation;
  readonly route: Route;
  readonly billing: Billing;
  readonly outcome: Outcome;
  // The outcomes the API adapter declared for this operation.
  readonly switchReasons: readonly Outcome[];
  // Whether the same provider has a subscription adapter for this operation.
  readonly subscriptionAvailable: boolean;
  // Whether a fallback profile of the same provider is still unused.
  readonly fallbackAvailable: boolean;
}

// What follows an attempt. A billing switch only goes from API to subscription, only under
// `api-first`, never for a role call and only for a declared switchable outcome. A model fallback
// follows only an unavailable provider. Everything else stops.
export function decide(input: DecisionInput): Action {
  if (input.route === 'subscription-only' && input.billing === 'api')
    throw new TypeError('an API attempt cannot exist on the subscription-only route');
  if (input.outcome === 'completed') return 'finish';
  if (
    input.operation !== 'role' &&
    input.route === 'api-first' &&
    input.billing === 'api' &&
    SWITCHABLE.includes(input.outcome) &&
    input.switchReasons.includes(input.outcome) &&
    input.subscriptionAvailable
  )
    return 'switch_billing';
  if (input.outcome === 'unavailable' && input.fallbackAvailable) return 'fallback_model';
  return 'stop';
}
