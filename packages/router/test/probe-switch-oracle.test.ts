// Counter-test of the billing switch at the profile probe (A2-16): a hand-written table, written from
// the rule's text (concept 2, register REQ-ROUTER-006) before and apart from `decide`. The rule:
//
//   Under effective `api-first`, for `review` and `qa`, a failed probe of an API-billed
//   checkout-reading channel switches to the same provider's subscription adapter only when: the
//   probe's classified outcome is `credit_exhausted` or `spending_limit` (the probe hands these on
//   only for a rejection before inference); the adapter declares that reason for the operation; a
//   subscription adapter of the same provider exists for the operation; the host's allowance covers
//   the provider. The subscription channel then starts under its own probe. Every other failed probe
//   stops the job `probe_failed`: no switch, no model fallback. On `subscription-only` no API-billed
//   channel is ever probed, and a host whose allowance does not cover the provider is refused before
//   any call.
//
// Each row names the gate's answer at the API probe (the subscription probe passes), the route, the
// operation, the declaration, whether a subscription adapter exists for the operation, and whether
// the allowance covers the provider; then the end, the probes per billing and the stop cause.
// Checkout-reading stub adapters with a confirmed end: no process, no network.
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dispatch, ProviderRegistry, RouterRefusal } from '../src/index.ts';
import type {
  AttemptReport,
  Billing,
  Operation,
  Outcome,
  ProfileProbe,
  ProviderAdapter,
} from '../src/index.ts';
import { anthropicFallback, anthropicPrimary, catalog, config, keys } from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { bound, checkoutRoot } from './support/view.ts';

type Answer = 'pass' | 'false' | 'credit' | 'limit' | 'unavailable' | 'invalid' | 'mismatch';

interface Row {
  readonly answer: Answer;
  readonly route: 'api-first' | 'subscription-only';
  readonly operation: 'review' | 'qa';
  // The reasons the API adapter declares for the operation.
  readonly declared: readonly ('credit_exhausted' | 'spending_limit' | 'unavailable')[];
  readonly subscriptionFor: 'review' | 'both' | 'none';
  readonly covers: boolean;
  readonly expected:
    | {
        readonly end: 'api' | 'subscription' | 'probe_failed';
        readonly apiProbes: number;
        readonly subscriptionProbes: number;
      }
    | 'refused';
}

const ALL = ['credit_exhausted', 'spending_limit', 'unavailable'] as const;

const ROWS: readonly Row[] = [
  // A pass at the API probe: the attempt runs on the API.
  {
    answer: 'pass',
    route: 'api-first',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'api', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'pass',
    route: 'api-first',
    operation: 'qa',
    declared: [],
    subscriptionFor: 'none',
    covers: false,
    expected: { end: 'api', apiProbes: 1, subscriptionProbes: 0 },
  },
  // Exhausted credit, every condition met: the switch, the subscription's own probe, its attempt.
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'review',
    declared: ['credit_exhausted'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'subscription', apiProbes: 1, subscriptionProbes: 1 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'qa',
    declared: ['credit_exhausted'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'subscription', apiProbes: 1, subscriptionProbes: 1 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'review',
    declared: ['credit_exhausted'],
    subscriptionFor: 'review',
    covers: true,
    expected: { end: 'subscription', apiProbes: 1, subscriptionProbes: 1 },
  },
  // One condition missing each: no switch.
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'review',
    declared: ['spending_limit', 'unavailable'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'review',
    declared: ['credit_exhausted'],
    subscriptionFor: 'none',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'qa',
    declared: ['credit_exhausted'],
    subscriptionFor: 'review',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'review',
    declared: ['credit_exhausted'],
    subscriptionFor: 'both',
    covers: false,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'credit',
    route: 'api-first',
    operation: 'qa',
    declared: [],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  // A reached spending limit: the same conditions.
  {
    answer: 'limit',
    route: 'api-first',
    operation: 'review',
    declared: ['spending_limit'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'subscription', apiProbes: 1, subscriptionProbes: 1 },
  },
  {
    answer: 'limit',
    route: 'api-first',
    operation: 'qa',
    declared: ['spending_limit'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'subscription', apiProbes: 1, subscriptionProbes: 1 },
  },
  {
    answer: 'limit',
    route: 'api-first',
    operation: 'review',
    declared: ['credit_exhausted'],
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'limit',
    route: 'api-first',
    operation: 'review',
    declared: ['spending_limit'],
    subscriptionFor: 'both',
    covers: false,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  // Unavailability, an integrity failure, another model and no classifiable report never switch at
  // the probe, whatever is declared and available.
  {
    answer: 'unavailable',
    route: 'api-first',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'unavailable',
    route: 'api-first',
    operation: 'qa',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'invalid',
    route: 'api-first',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'mismatch',
    route: 'api-first',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'false',
    route: 'api-first',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  {
    answer: 'false',
    route: 'api-first',
    operation: 'qa',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 1, subscriptionProbes: 0 },
  },
  // subscription-only: no API-billed probe; the answer is the subscription probe's own.
  {
    answer: 'pass',
    route: 'subscription-only',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'subscription', apiProbes: 0, subscriptionProbes: 1 },
  },
  {
    answer: 'credit',
    route: 'subscription-only',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 0, subscriptionProbes: 1 },
  },
  {
    answer: 'false',
    route: 'subscription-only',
    operation: 'qa',
    declared: ALL,
    subscriptionFor: 'both',
    covers: true,
    expected: { end: 'probe_failed', apiProbes: 0, subscriptionProbes: 1 },
  },
  {
    answer: 'pass',
    route: 'subscription-only',
    operation: 'review',
    declared: ALL,
    subscriptionFor: 'both',
    covers: false,
    expected: 'refused',
  },
];

const OUTCOME_OF: Readonly<Record<Exclude<Answer, 'pass' | 'false'>, Outcome>> = {
  credit: 'credit_exhausted',
  limit: 'spending_limit',
  unavailable: 'unavailable',
  invalid: 'invalid_response',
  mismatch: 'model_mismatch',
};

function adapter(
  billing: Billing,
  operations: readonly Operation[],
  declared: Row['declared'] | null,
  operation: Operation,
): ProviderAdapter {
  return {
    id: `oracle-${billing}`,
    provider: 'anthropic',
    billing,
    operations,
    usageFormat: 'oracle',
    readsView: 'checkout',
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: null },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    ...(declared === null || declared.length === 0
      ? {}
      : { switchReasons: { [operation]: declared } }),
    async attempt(request): Promise<AttemptReport> {
      return {
        outcome: 'completed',
        evidencedModel: request.model,
        usage: null,
        text: 'VERDICT: APPROVE',
        detail: null,
      };
    },
  };
}

for (const row of ROWS) {
  const name = `${row.answer} at the probe, ${row.route}, ${row.operation}, declares [${row.declared.join(' ')}], subscription for ${row.subscriptionFor}, ${row.covers ? 'covered' : 'not covered'}`;
  test(`A2-16 oracle: ${name}`, async () => {
    const adapters = [adapter('api', ['review', 'qa'], row.declared, row.operation)];
    if (row.subscriptionFor !== 'none')
      adapters.push(
        adapter(
          'subscription',
          row.subscriptionFor === 'both' ? ['review', 'qa'] : ['review'],
          null,
          row.operation,
        ),
      );
    const probes: Billing[] = [];
    const probe: ProfileProbe = async (input) => {
      probes.push(input.billing);
      // The scripted answer belongs to the first probe of the job; every later probe passes.
      if (probes.length > 1 || row.answer === 'pass') return true;
      if (row.answer === 'false') return false;
      return { passed: false, outcome: OUTCOME_OF[row.answer] };
    };
    const running = dispatch(
      {
        operation: row.operation,
        configuredRoute: row.route,
        callerProvider: null,
        profiles: [anthropicPrimary, anthropicFallback],
        bound: bound(row.operation),
        ...(row.operation === 'qa'
          ? { guard: { save: () => undefined, restore: () => undefined } }
          : {}),
      },
      {
        registry: new ProviderRegistry(adapters),
        credentials: { read: (key) => (keys as Record<string, string>)[key] },
        config,
        catalog,
        cli: { checkoutRoot: checkoutRoot(), probe },
        personalHost: personalHost(row.covers ? ['anthropic'] : ['openai']),
      },
    );
    try {
      if (row.expected === 'refused') {
        await assert.rejects(
          running,
          (error) => error instanceof RouterRefusal && error.code === 'subscription_not_personal',
        );
        assert.deepEqual(probes, []);
        return;
      }
      const result = await running;
      const end = result.status === 'finished' ? result.attempts.at(-1)!.billing : result.cause;
      assert.deepEqual(
        {
          end,
          apiProbes: probes.filter((billing) => billing === 'api').length,
          subscriptionProbes: probes.filter((billing) => billing === 'subscription').length,
        },
        row.expected,
      );
      // No model fallback ever follows a failed probe: one profile's attempts only.
      assert.ok(result.attempts.every((attempt) => attempt.profile === anthropicPrimary.id));
    } finally {
      for (const entry of readdirSync(checkoutRoot()))
        rmSync(join(checkoutRoot(), entry), { recursive: true, force: true });
    }
  });
}
