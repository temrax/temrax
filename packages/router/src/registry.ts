import { SWITCHABLE } from './billing.ts';
import { OPERATIONS, OUTCOMES } from './types.ts';
import type { Billing, Operation, ProviderAdapter } from './types.ts';

// The form of an adapter id and of a provider id.
export const PROVIDER_ID = /^[a-z][a-z0-9-]{0,63}$/u;

// The registered adapters, at most one per provider and billing. Registration checks the
// declaration, so an adapter cannot claim a switch reason outside the switchable outcomes.
export class ProviderRegistry {
  readonly #adapters = new Map<string, ProviderAdapter>();

  constructor(adapters: readonly ProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: ProviderAdapter): void {
    const invalid = (reason: string) => new TypeError(`provider adapter: ${reason}`);
    if (!PROVIDER_ID.test(adapter.id) || !PROVIDER_ID.test(adapter.provider))
      throw invalid('id and provider');
    if (adapter.billing !== 'api' && adapter.billing !== 'subscription') throw invalid('billing');
    if (
      !Array.isArray(adapter.operations) ||
      adapter.operations.length === 0 ||
      adapter.operations.some((operation) => !OPERATIONS.includes(operation))
    )
      throw invalid('operations');
    if (adapter.billing === 'subscription' && adapter.operations.includes('role'))
      throw invalid('a role call runs on API billing only');
    if (typeof adapter.usageFormat !== 'string' || !adapter.usageFormat)
      throw invalid('usage format');
    if (typeof adapter.attempt !== 'function') throw invalid('attempt');
    if (adapter.readsView !== 'functions' && adapter.readsView !== 'checkout')
      throw invalid('how the view is read');
    for (const [operation, reasons] of Object.entries(adapter.switchReasons ?? {})) {
      if (adapter.billing !== 'api') throw invalid('only an API adapter declares switch reasons');
      if (!adapter.operations.includes(operation as Operation)) throw invalid('switch operation');
      if (
        !Array.isArray(reasons) ||
        reasons.some((reason) => !OUTCOMES.includes(reason) || !SWITCHABLE.includes(reason))
      )
        throw invalid('switch reasons');
    }
    const key = `${adapter.provider}/${adapter.billing}`;
    if (this.#adapters.has(key)) throw invalid(`duplicate ${key}`);
    this.#adapters.set(key, adapter);
  }

  find(provider: string, billing: Billing, operation: Operation): ProviderAdapter | null {
    const adapter = this.#adapters.get(`${provider}/${billing}`);
    return adapter?.operations.includes(operation) ? adapter : null;
  }

  list(): readonly ProviderAdapter[] {
    return [...this.#adapters.values()];
  }
}
