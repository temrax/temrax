// The billing switch at the profile probe (M1.A2, concept 9.3): a clean money rejection of an
// API-billed checkout-reading channel's probe switches to the same provider's subscription under
// `api-first`, when the adapter declares the reason for the operation, a subscription adapter for the
// operation exists and the host's allowance covers the provider. Everything else blocks the job
// `probe_failed`, with no model fallback. Stub adapters and a scripted probe: no process, no network.
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decide, dispatch, OUTCOMES, ProviderRegistry } from '../src/index.ts';
import type {
  AttemptReport,
  AttemptRequest,
  Billing,
  DispatchResult,
  ModelProfile,
  Operation,
  Outcome,
  ProfileProbe,
  ProviderAdapter,
} from '../src/index.ts';
import {
  ANTHROPIC_KEY,
  anthropicFallback,
  anthropicPrimary,
  catalog,
  config,
  keys,
} from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { receiver } from './support/receiver.ts';
import { bound, checkoutRoot, standardView } from './support/view.ts';

type Gate = boolean | { readonly passed: false; readonly outcome: Outcome } | 'throws';

interface StubOptions {
  readonly operations?: readonly Operation[];
  readonly reasons?: Partial<Record<Operation, readonly Outcome[]>>;
  // The outcome of each attempt in turn; completed once the list is used up.
  readonly steps?: Outcome[];
  readonly writer?: 'confirmed' | 'unconfirmed';
}

interface Calls {
  readonly attempts: string[];
  readonly probes: string[];
  readonly credentials: (string | null)[];
}

// A checkout-reading adapter of one provider and billing that answers its scripted outcomes.
function stub(
  provider: string,
  billing: Billing,
  options: StubOptions,
  calls: Calls,
): ProviderAdapter {
  const steps = [...(options.steps ?? [])];
  return {
    id: `stub-${billing}`,
    provider,
    billing,
    operations: options.operations ?? ['review', 'qa'],
    usageFormat: 'stub',
    readsView: 'checkout',
    ...(options.reasons === undefined ? {} : { switchReasons: options.reasons }),
    ...(options.writer === undefined
      ? {}
      : {
          execution: {
            read: true,
            write: true,
            workLocation: { kind: 'native' as const, path: null },
            providerSession: 'custom' as const,
            confirmedEnd: options.writer === 'confirmed',
          },
        }),
    async attempt(request: AttemptRequest): Promise<AttemptReport> {
      calls.attempts.push(`${billing}/${request.model}`);
      const outcome = steps.shift() ?? 'completed';
      return {
        outcome,
        evidencedModel: request.model,
        usage: { input_tokens: 100, output_tokens: 50 },
        text: outcome === 'completed' ? 'VERDICT: APPROVE' : null,
        detail: null,
      };
    },
  };
}

interface Job {
  readonly operation?: Operation;
  readonly route?: 'api-first' | 'subscription-only';
  readonly callerProvider?: string | null;
  readonly profiles?: readonly ModelProfile[];
  readonly api?: StubOptions | null;
  readonly subscription?: StubOptions | null;
  // The gate's answer per `billing/profile`; a pass when not named.
  readonly gate?: Readonly<Record<string, Gate>>;
  readonly covers?: readonly string[];
  readonly restore?: 'ok' | 'fails';
  readonly abortAtProbe?: boolean;
  readonly haltDuringRestore?: 'abort' | 'deadline';
  readonly deadlineAtProbe?: boolean;
}

interface Ran {
  readonly result: DispatchResult;
  readonly calls: Calls;
  readonly restores: number;
}

// Kept checkouts of unconfirmed ends get their modes back for cleanup.
function release(path: string): void {
  if (lstatSync(path).isDirectory()) {
    chmodSync(path, 0o755);
    for (const name of readdirSync(path)) release(join(path, name));
  } else chmodSync(path, 0o644);
}

async function run(job: Job): Promise<Ran> {
  const calls: Calls = { attempts: [], probes: [], credentials: [] };
  const operation = job.operation ?? 'review';
  const adapters: ProviderAdapter[] = [];
  const api: StubOptions | null =
    job.api === undefined ? { reasons: { review: ['credit_exhausted'] } } : job.api;
  if (api !== null) adapters.push(stub('anthropic', 'api', api, calls));
  if (job.subscription !== null)
    adapters.push(stub('anthropic', 'subscription', job.subscription ?? {}, calls));
  let now = 0;
  const controller = new AbortController();
  const probe: ProfileProbe = async (input) => {
    const name = `${input.billing}/${input.profile.id}`;
    calls.probes.push(name);
    calls.credentials.push(input.credential?.reveal() ?? null);
    const answer = job.gate?.[name] ?? true;
    if (input.billing === 'api' && answer !== true) {
      if (job.abortAtProbe) controller.abort();
      if (job.deadlineAtProbe) now = 2_000;
    }
    if (answer === 'throws') throw new Error('invented probe failure');
    return answer;
  };
  let restores = 0;
  const guard =
    operation === 'qa'
      ? {
          save: () => undefined,
          restore: () => {
            restores += 1;
            if (job.haltDuringRestore === 'abort') controller.abort();
            if (job.haltDuringRestore === 'deadline') now = 2_000;
            if (job.restore === 'fails') throw new Error('invented restore failure');
          },
        }
      : undefined;
  const result = await dispatch(
    {
      operation,
      configuredRoute: job.route ?? 'api-first',
      callerProvider: job.callerProvider ?? null,
      profiles: job.profiles ?? [anthropicPrimary],
      bound: bound(operation),
      ...(guard === undefined ? {} : { guard }),
      signal: controller.signal,
      deadline: 1_000,
    },
    {
      registry: new ProviderRegistry(adapters),
      credentials: { read: (name) => (keys as Record<string, string>)[name] },
      config,
      catalog,
      clock: () => now,
      cli: { checkoutRoot: checkoutRoot(), probe },
      personalHost: personalHost(job.covers ?? ['openai', 'anthropic']),
    },
  );
  for (const name of readdirSync(checkoutRoot())) release(join(checkoutRoot(), name));
  for (const name of readdirSync(checkoutRoot()))
    rmSync(join(checkoutRoot(), name), { recursive: true, force: true });
  return { result, calls, restores };
}

const CREDIT = { passed: false, outcome: 'credit_exhausted' } as const;
const API = `api/${anthropicPrimary.id}`;
const SUB = `subscription/${anthropicPrimary.id}`;
const chainOf = (result: DispatchResult) =>
  result.switches.map((step) => [step.kind, step.reason, step.from.billing, step.to.billing]);

test('A2-1: a clean credit rejection at the API probe switches; the subscription probe is next; one attempt on the subscription', async () => {
  const switched = await run({ gate: { [API]: CREDIT } });
  assert.equal(switched.result.status, 'finished');
  assert.deepEqual(switched.calls.probes, [API, SUB]);
  assert.deepEqual(switched.calls.attempts, ['subscription/example-claude-large']);
  assert.deepEqual(
    switched.result.attempts.map((attempt) => attempt.billing),
    ['subscription'],
  );
  assert.deepEqual(chainOf(switched.result), [
    ['billing', 'credit_exhausted', 'api', 'subscription'],
  ]);
  // Twin: a passing API probe, the attempt on the API.
  const twin = await run({});
  assert.equal(twin.result.status, 'finished');
  assert.deepEqual(twin.calls.probes, [API]);
  assert.deepEqual(twin.calls.attempts, ['api/example-claude-large']);
  assert.deepEqual(twin.result.switches, []);
});

test('A2-2: every other gate answer stops the job probe_failed: bare false, a thrown probe, and each other outcome class', async () => {
  // The widest declaration an adapter may make: every switchable reason.
  const everyReason = {
    review: ['credit_exhausted', 'spending_limit', 'unavailable'] as Outcome[],
  };
  const answers: Gate[] = [
    false,
    'throws',
    ...OUTCOMES.filter(
      (outcome) => outcome !== 'credit_exhausted' && outcome !== 'spending_limit',
    ).map((outcome) => ({ passed: false as const, outcome })),
  ];
  for (const answer of answers) {
    const ran = await run({ api: { reasons: everyReason }, gate: { [API]: answer } });
    const name = JSON.stringify(answer);
    assert.equal(ran.result.status, 'stopped', name);
    assert.equal(ran.result.cause, 'probe_failed', name);
    assert.deepEqual(ran.calls.probes, [API], name);
    assert.deepEqual(ran.calls.attempts, [], name);
    assert.deepEqual(ran.result.switches, [], name);
  }
});

test('A2-3: a declared unavailable at the probe blocks; after an attempt it switches', async () => {
  const declared = { reasons: { review: ['unavailable' as const] } };
  const atProbe = await run({
    api: declared,
    gate: { [API]: { passed: false, outcome: 'unavailable' } },
  });
  assert.equal(atProbe.result.cause, 'probe_failed');
  assert.deepEqual(atProbe.calls.probes, [API]);
  const afterAttempt = await run({ api: { ...declared, steps: ['unavailable'] } });
  assert.equal(afterAttempt.result.status, 'finished');
  assert.deepEqual(chainOf(afterAttempt.result), [
    ['billing', 'unavailable', 'api', 'subscription'],
  ]);
  assert.deepEqual(afterAttempt.calls.attempts, [
    'api/example-claude-large',
    'subscription/example-claude-large',
  ]);
});

test('A2-4: a switch at the API probe, then a failed subscription probe: one kept switch, no attempt, no model fallback', async () => {
  const profiles = [anthropicPrimary, anthropicFallback];
  const failed = await run({ profiles, gate: { [API]: CREDIT, [SUB]: false } });
  assert.equal(failed.result.status, 'stopped');
  assert.equal(failed.result.cause, 'probe_failed');
  assert.deepEqual(failed.calls.probes, [API, SUB]);
  assert.deepEqual(failed.calls.attempts, []);
  assert.deepEqual(chainOf(failed.result), [
    ['billing', 'credit_exhausted', 'api', 'subscription'],
  ]);
  // Twin: only the subscription probe changes to a pass.
  const passed = await run({ profiles, gate: { [API]: CREDIT } });
  assert.equal(passed.result.status, 'finished');
  assert.deepEqual(passed.calls.attempts, ['subscription/example-claude-large']);
});

test('A2-6: subscription-only, explicit and caller-derived: no API-billed probe or launch; a failed subscription probe leaves the fallback unused', async () => {
  const profiles = [anthropicPrimary, anthropicFallback];
  for (const job of [
    { route: 'subscription-only' as const },
    { route: 'api-first' as const, callerProvider: 'anthropic' },
  ]) {
    const ran = await run({ ...job, profiles, gate: { [SUB]: false } });
    assert.equal(ran.result.cause, 'probe_failed', JSON.stringify(job));
    assert.deepEqual(ran.calls.probes, [SUB], JSON.stringify(job));
    assert.deepEqual(ran.calls.attempts, []);
    assert.ok(ran.calls.credentials.every((credential) => credential === null));
  }
  // Twin: the same scripts under api-first, the provider's API first.
  const twin = await run({ route: 'api-first', profiles, gate: { [SUB]: false } });
  assert.equal(twin.result.status, 'finished');
  assert.deepEqual(twin.calls.probes, [API]);
  assert.deepEqual(twin.calls.attempts, ['api/example-claude-large']);
});

test('A2-7: the declaration decides: a spending limit declared or not; credit declared for review but not for qa', async () => {
  const limit = { [API]: { passed: false as const, outcome: 'spending_limit' as const } };
  const declared = await run({
    api: { reasons: { review: ['spending_limit'] } },
    gate: limit,
  });
  assert.deepEqual(chainOf(declared.result), [
    ['billing', 'spending_limit', 'api', 'subscription'],
  ]);
  assert.equal(declared.result.status, 'finished');
  const undeclared = await run({ api: { reasons: { review: ['credit_exhausted'] } }, gate: limit });
  assert.equal(undeclared.result.cause, 'probe_failed');
  assert.deepEqual(undeclared.calls.probes, [API]);
  // Credit declared for review only: a review switches, a QA job stops.
  const reviewOnly = {
    reasons: { review: ['credit_exhausted' as const] },
    writer: 'confirmed' as const,
  };
  const review = await run({
    api: reviewOnly,
    subscription: { writer: 'confirmed' },
    gate: { [API]: CREDIT },
  });
  assert.equal(review.result.status, 'finished');
  const qa = await run({
    operation: 'qa',
    api: reviewOnly,
    subscription: { writer: 'confirmed' },
    gate: { [API]: CREDIT },
  });
  assert.equal(qa.result.cause, 'probe_failed');
  assert.deepEqual(qa.calls.probes, [API]);
});

test('A2-8: decide never switches a role call; the same input for a review switches', () => {
  const input = {
    route: 'api-first' as const,
    billing: 'api' as const,
    outcome: 'credit_exhausted' as const,
    switchReasons: ['credit_exhausted' as const],
    subscriptionAvailable: true,
    fallbackAvailable: false,
  };
  assert.equal(decide({ ...input, operation: 'role' }), 'stop');
  assert.equal(decide({ ...input, operation: 'review' }), 'switch_billing');
});

test('A2-9: a writing job across a switch at the probe: restore, writer, abort and deadline, each with its twin', async () => {
  const qa = {
    operation: 'qa' as const,
    api: { reasons: { qa: ['credit_exhausted' as const] }, writer: 'confirmed' as const },
    gate: { [API]: CREDIT },
  };
  const restored = await run({ ...qa, subscription: { writer: 'confirmed' } });
  assert.equal(restored.result.status, 'finished');
  assert.equal(restored.restores, 1);
  const unrestored = await run({ ...qa, subscription: { writer: 'confirmed' }, restore: 'fails' });
  assert.equal(unrestored.result.cause, 'restore_failed');
  assert.deepEqual(unrestored.calls.attempts, []);
  // A subscription writer without confirmed end: stopped before the restore, nothing launched.
  const unconfirmed = await run({ ...qa, subscription: { writer: 'unconfirmed' } });
  assert.equal(unconfirmed.result.status, 'stopped');
  assert.equal(unconfirmed.result.cause, 'route_unsupported');
  assert.deepEqual(unconfirmed.calls.probes, [API]);
  assert.deepEqual(unconfirmed.calls.attempts, []);
  assert.equal(unconfirmed.restores, 0);
  // An abort or the deadline during the failed probe: the halt's cause, no restore, no switch.
  const aborted = await run({ ...qa, subscription: { writer: 'confirmed' }, abortAtProbe: true });
  assert.equal(aborted.result.cause, 'aborted');
  assert.equal(aborted.restores, 0);
  assert.deepEqual(aborted.result.switches, []);
  const late = await run({ ...qa, subscription: { writer: 'confirmed' }, deadlineAtProbe: true });
  assert.equal(late.result.cause, 'deadline');
  assert.equal(late.restores, 0);
  assert.deepEqual(late.result.switches, []);
  // A halt during the restore keeps its own cause, also when the restore then fails, and the switch
  // is not taken; its twins are the restore that succeeds and the one that fails without a halt.
  for (const halt of ['abort', 'deadline'] as const)
    for (const restore of ['ok', 'fails'] as const) {
      const ran = await run({
        ...qa,
        subscription: { writer: 'confirmed' },
        haltDuringRestore: halt,
        restore,
      });
      const name = `${halt} during a restore that ${restore === 'ok' ? 'succeeds' : 'fails'}`;
      assert.equal(ran.result.cause, halt === 'abort' ? 'aborted' : 'deadline', name);
      assert.deepEqual(ran.result.switches, [], name);
      assert.deepEqual(ran.calls.attempts, [], name);
      assert.equal(ran.restores, 1, name);
    }
});

test('A2-10: a primary attempt, then a switch at the fallback probe whose writer lacks confirmed end: the result keeps the attempt, its cost and the chain', async () => {
  const profiles = [anthropicPrimary, anthropicFallback];
  const job = {
    operation: 'qa' as const,
    profiles,
    api: {
      reasons: { qa: ['credit_exhausted' as const] },
      steps: ['unavailable' as const],
      writer: 'confirmed' as const,
    },
    gate: { [`api/${anthropicFallback.id}`]: CREDIT },
  };
  const kept = await run({ ...job, subscription: { writer: 'unconfirmed' } });
  assert.equal(kept.result.status, 'stopped');
  assert.equal(kept.result.cause, 'route_unsupported');
  assert.equal(kept.result.attempts.length, 1);
  assert.equal(kept.result.attempts[0]!.profile, anthropicPrimary.id);
  assert.ok((kept.result.attempts[0]!.cost.apiEquivalentUsd ?? 0) > 0);
  assert.deepEqual(chainOf(kept.result), [['model', 'unavailable', 'api', 'api']]);
  // Twin: the replacement writer is capable.
  const twin = await run({ ...job, subscription: { writer: 'confirmed' } });
  assert.equal(twin.result.status, 'finished');
  assert.deepEqual(chainOf(twin.result), [
    ['model', 'unavailable', 'api', 'api'],
    ['billing', 'credit_exhausted', 'api', 'subscription'],
  ]);
});

test('A2-11: a QA job whose provider has a subscription adapter for review only does not switch; its twin supports QA', async () => {
  const job = {
    operation: 'qa' as const,
    api: { reasons: { qa: ['credit_exhausted' as const] }, writer: 'confirmed' as const },
    gate: { [API]: CREDIT },
  };
  const reviewOnly = await run({
    ...job,
    subscription: { operations: ['review'], writer: 'confirmed' },
  });
  assert.equal(reviewOnly.result.cause, 'probe_failed');
  assert.deepEqual(reviewOnly.calls.probes, [API]);
  const supports = await run({ ...job, subscription: { writer: 'confirmed' } });
  assert.equal(supports.result.status, 'finished');
});

test('A2-12: after a probe switch the fallback stays on the subscription with no key; after attempt switches the fallback returns to the API with its own key', async () => {
  const profiles = [anthropicPrimary, anthropicFallback];
  const FALLBACK_SUB = `subscription/${anthropicFallback.id}`;
  const FALLBACK_API = `api/${anthropicFallback.id}`;
  // (a) A credit switch at the probe holds for the account: the fallback profile is probed on the
  // subscription, with a null credential.
  const stays = await run({
    profiles,
    api: { reasons: { review: ['credit_exhausted', 'unavailable'] } },
    subscription: { steps: ['unavailable'] },
    gate: { [API]: CREDIT },
  });
  assert.equal(stays.result.status, 'finished');
  assert.deepEqual(stays.calls.probes, [API, SUB, FALLBACK_SUB]);
  assert.deepEqual(stays.calls.credentials, [ANTHROPIC_KEY, null, null]);
  assert.deepEqual(chainOf(stays.result), [
    ['billing', 'credit_exhausted', 'api', 'subscription'],
    ['model', 'unavailable', 'subscription', 'subscription'],
  ]);
  // (b) An unavailable API attempt switches, the subscription is unavailable too, and the fallback
  // profile returns to the API: its probe asks its own model with its own key.
  const returns = await run({
    profiles,
    api: { reasons: { review: ['credit_exhausted', 'unavailable'] }, steps: ['unavailable'] },
    subscription: { steps: ['unavailable'] },
  });
  assert.equal(returns.result.status, 'finished');
  assert.deepEqual(returns.calls.probes, [API, SUB, FALLBACK_API]);
  assert.deepEqual(returns.calls.credentials, [ANTHROPIC_KEY, null, ANTHROPIC_KEY]);
  assert.deepEqual(returns.calls.attempts, [
    'api/example-claude-large',
    'subscription/example-claude-large',
    'api/example-claude-small',
  ]);
  assert.deepEqual(chainOf(returns.result), [
    ['billing', 'unavailable', 'api', 'subscription'],
    ['model', 'unavailable', 'subscription', 'api'],
  ]);
});

test('A2-13: a host allowance that does not cover the provider: no switch, no subscription call; its twin covers it', async () => {
  const uncovered = await run({ gate: { [API]: CREDIT }, covers: ['openai'] });
  assert.equal(uncovered.result.cause, 'probe_failed');
  assert.deepEqual(uncovered.calls.probes, [API]);
  assert.deepEqual(uncovered.calls.attempts, []);
  const covered = await run({ gate: { [API]: CREDIT }, covers: ['anthropic'] });
  assert.equal(covered.result.status, 'finished');
  assert.deepEqual(covered.calls.probes, [API, SUB]);
});

test('A2-14: across a switch at the probe the subscription run gets the released view and no API key, the API probe got the key', async () => {
  const asked: { billing: Billing; credential: string | null }[] = [];
  const h = receiver(standardView, {
    claudeSubscription: ['complete'],
    probe: async (input) => {
      asked.push({ billing: input.billing, credential: input.credential?.reveal() ?? null });
      return input.billing === 'api' ? CREDIT : true;
    },
  });
  const result = await h.run({
    operation: 'review',
    configuredRoute: 'api-first',
    callerProvider: null,
    profiles: [anthropicPrimary],
    bound: bound('review'),
  });
  assert.equal(result.status, 'finished');
  assert.deepEqual(asked, [
    { billing: 'api', credential: ANTHROPIC_KEY },
    { billing: 'subscription', credential: null },
  ]);
  // Only the subscription client ran; nothing of the API key reached its call or its environment.
  assert.deepEqual(
    h.cliCalls.map((call) => call.channel),
    ['claude-cli/subscription'],
  );
  assert.ok(!h.everything().includes(ANTHROPIC_KEY));
  const call = h.cliCalls[0]!;
  assert.ok(!Object.keys(call.env).some((name) => /ANTHROPIC_API_KEY|_KEY$/u.test(name)));
  // The checkout the subscription read is the released view: its allowed files, no omitted one.
  const released = Object.keys(call.files);
  assert.ok(released.length > 0);
  for (const omitted of standardView.omissions)
    assert.ok(!released.some((path) => path.endsWith(omitted.item)), omitted.item);
});
