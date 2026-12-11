// Counter-test for the personal-host allowance (REQ-SEC-006; docs/design/personal-host.md). The
// oracle is written from the design's text alone and reads nothing of the router: whether a row is
// a CI run is stated by hand per row, and what each route does follows from three sentences:
//   "In CI no allowance is returned, mark or not."
//   "The allowance covers exactly the listed ids."
//   "A subscription-only route without a covering allowance is refused before any call; under
//    api-first an uncovered subscription adapter counts as not available."
// The table crosses the environment, the mark, the route and the provider. Each row runs through
// the router's own reader on a real record, `dispatch` with adapters the caller registered, and
// the provider's subscription factory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeCliProvider, dispatch, readPersonalHost, RouterRefusal } from '../src/index.ts';
import type { DispatchRequest, PersonalHostAllowance, Route } from '../src/index.ts';
import {
  anthropicPrimary,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  openaiPrimary,
} from './support/fixtures.ts';
import { answer, context, ended, scripted } from './support/jobs.ts';
import { freshPlace, markText, writeMark } from './support/personal-host.ts';
import { bound } from './support/view.ts';

// ---- The oracle ----

interface Environment {
  readonly name: string;
  readonly variables: Record<string, string>;
  // Stated by hand from the predicate's text: `CI` set to anything but empty, 0 or false, or one
  // of the named variables present.
  readonly ci: boolean;
}

const ENVIRONMENTS: readonly Environment[] = [
  { name: 'outside CI', variables: {}, ci: false },
  { name: 'CI switched off', variables: { CI: 'false' }, ci: false },
  { name: 'CI=true', variables: { CI: 'true' }, ci: true },
  { name: 'GITHUB_ACTIONS present', variables: { GITHUB_ACTIONS: '' }, ci: true },
  { name: 'TF_BUILD present', variables: { TF_BUILD: 'True' }, ci: true },
];

// The providers a mark lists; `null` is no record at all.
const MARKS: readonly (readonly string[] | null)[] = [
  null,
  ['openai'],
  ['anthropic'],
  ['openai', 'anthropic'],
  ['google'],
];

type RouteName =
  'explicit subscription-only' | 'caller-derived' | 'api-first, credit' | 'api-first, completed';
const ROUTE_NAMES: readonly RouteName[] = [
  'explicit subscription-only',
  'caller-derived',
  'api-first, credit',
  'api-first, completed',
];
const PROVIDERS = ['openai', 'anthropic'] as const;
type Provider = (typeof PROVIDERS)[number];

interface Expected {
  // A refusal before any call, or the end of the job.
  readonly refused: boolean;
  readonly status: 'finished' | 'stopped' | null;
  // The billing of every call, in order.
  readonly calls: readonly ('api' | 'subscription')[];
  // Whether the provider's subscription adapter can be constructed.
  readonly constructs: boolean;
}

function expected(
  environment: Environment,
  mark: readonly string[] | null,
  route: RouteName,
  provider: Provider,
): Expected {
  const allowed = !environment.ci && mark !== null && mark.includes(provider);
  switch (route) {
    case 'explicit subscription-only':
    case 'caller-derived':
      return allowed
        ? { refused: false, status: 'finished', calls: ['subscription'], constructs: true }
        : { refused: true, status: null, calls: [], constructs: false };
    case 'api-first, credit':
      return allowed
        ? { refused: false, status: 'finished', calls: ['api', 'subscription'], constructs: true }
        : { refused: false, status: 'stopped', calls: ['api'], constructs: false };
    case 'api-first, completed':
      return { refused: false, status: 'finished', calls: ['api'], constructs: allowed };
  }
}

// ---- The run ----

const places = new Map<string, PersonalHostAllowance | null>();
function allowanceOf(environment: Environment, mark: readonly string[] | null) {
  const key = JSON.stringify([environment.name, mark]);
  if (!places.has(key)) {
    const place = freshPlace(environment.variables);
    if (mark !== null) writeMark(place, markText(mark));
    places.set(key, readPersonalHost(place));
  }
  return places.get(key)!;
}

function routeFields(route: RouteName, provider: Provider) {
  const configuredRoute: Route =
    route === 'explicit subscription-only' ? 'subscription-only' : 'api-first';
  return { configuredRoute, callerProvider: route === 'caller-derived' ? provider : null };
}

function scriptFor(route: RouteName, provider: Provider) {
  const api =
    route === 'api-first, credit' ? ended('credit_exhausted') : answer('VERDICT: APPROVE');
  const subscription = answer('VERDICT: APPROVE');
  return provider === 'openai'
    ? { openaiApi: [api], openaiSubscription: [subscription] }
    : { anthropicApi: [api], anthropicSubscription: [subscription] };
}

function constructs(provider: Provider, allowance: PersonalHostAllowance | null): boolean {
  try {
    if (provider === 'openai')
      fixtureCodexProvider({
        executable: EXECUTABLE,
        environment: {},
        launch: launcher([]).launch,
        modelEvidence: async () => null,
        personalHost: allowance,
      });
    else
      claudeCliProvider({
        billing: 'subscription',
        executable: EXECUTABLE,
        environment: {},
        launch: launcher([]).launch,
        maxBudgetUsd: 1,
        personalHost: allowance,
      });
    return true;
  } catch (error) {
    if (error instanceof RouterRefusal && error.code === 'subscription_not_personal') return false;
    throw error;
  }
}

for (const environment of ENVIRONMENTS)
  for (const mark of MARKS)
    for (const route of ROUTE_NAMES)
      for (const provider of PROVIDERS)
        test(`${environment.name}, mark ${mark?.join('+') ?? 'none'}, ${route}, ${provider}`, async () => {
          const want = expected(environment, mark, route, provider);
          const allowance = allowanceOf(environment, mark);
          const { registry, calls } = scripted(scriptFor(route, provider));
          const request: DispatchRequest = {
            operation: 'review',
            profiles: [provider === 'openai' ? openaiPrimary : anthropicPrimary],
            bound: bound('review', 'Review the bound view.'),
            ...routeFields(route, provider),
          };
          let refusal: unknown = null;
          let status: string | null = null;
          try {
            status = (await dispatch(request, context(registry, { personalHost: allowance })))
              .status;
          } catch (error) {
            refusal = error;
          }
          if (want.refused) {
            assert.ok(refusal instanceof RouterRefusal, 'a refusal');
            assert.equal(refusal.code, 'subscription_not_personal');
          } else assert.equal(refusal, null);
          assert.equal(status, want.status);
          assert.deepEqual(
            calls.map((call) => call.slice(call.indexOf('/') + 1, call.indexOf(':'))),
            want.calls,
          );
          assert.ok(calls.every((call) => call.startsWith(`${provider}/`)));
          assert.equal(constructs(provider, allowance), want.constructs);
        });
